import { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PresetGroup } from "./commands";
import { ChevronDown, Play, Star } from "./icons";

/** Favorite commands as one-click chips, and a menu of commands that fit the project. */
export default function CommandBar({
  groups,
  favorites,
  favoritesScope,
  onFavorites,
  run,
  disabled,
  status,
  extra,
}: {
  status: ReactNode;
  extra?: ReactNode;
  groups: PresetGroup[];
  favorites: string[];
  /** Every project of this kind shares the favorites ("Laravel"). */
  favoritesScope: string;
  onFavorites: (list: string[]) => Promise<void>;
  run: (cmd: string) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    const onDown = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // The latest list, updated before the save finishes, so quick clicks build on each other.
  const latest = useRef(favorites);
  useEffect(() => {
    latest.current = favorites;
  }, [favorites]);
  const save = async (change: (list: string[]) => string[]) => {
    setError(null);
    const list = change(latest.current);
    latest.current = list;
    try {
      await onFavorites(list);
    } catch (e) {
      latest.current = favorites;
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const isFav = (c: string) => favorites.includes(c);
  const toggle = (c: string) => save((l) => (l.includes(c) ? l.filter((f) => f !== c) : [...l, c]));

  // ---- Reordering pinned commands by dragging them left and right ----
  // The order shown while dragging; saved when the chip is dropped.
  const [preview, setPreview] = useState<string[] | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const pinned = preview ?? favorites;
  const favsRef = useRef<HTMLDivElement>(null);
  const chips = useRef(new Map<string, HTMLSpanElement>());
  const drag = useRef<{
    cmd: string;
    id: number;
    x0: number;
    y0: number;
    grabX: number;
    grabY: number;
    x: number;
    y: number;
    active: boolean;
  } | null>(null);
  // A drag ends with a click on the chip; this swallows it so the command doesn't run.
  const swallowClick = useRef(false);
  // Chip positions before the last reorder, to slide the others into place.
  const lastPos = useRef(new Map<string, { x: number; y: number }>());

  // Pins the dragged chip under the pointer, wherever the layout has moved it to.
  const follow = () => {
    const d = drag.current;
    const el = d && chips.current.get(d.cmd);
    const box = favsRef.current?.getBoundingClientRect();
    if (!d || !el || !box) return;
    el.style.transform = `translate(${d.x - box.left - d.grabX - el.offsetLeft}px, ${d.y - box.top - d.grabY - el.offsetTop}px)`;
  };

  useLayoutEffect(() => {
    // Slide the chips that moved (offsets ignore transforms, so mid-animation reads stay right).
    for (const [cmd, el] of chips.current) {
      const was = lastPos.current.get(cmd);
      if (was && cmd !== dragging) {
        const dx = was.x - el.offsetLeft;
        const dy = was.y - el.offsetTop;
        if (dx || dy) {
          el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
            duration: 160,
            easing: "cubic-bezier(.2,.7,.3,1)",
          });
        }
      }
      lastPos.current.set(cmd, { x: el.offsetLeft, y: el.offsetTop });
    }
    follow();
  }, [pinned, dragging]);

  const endDrag = (commit: boolean) => {
    const d = drag.current;
    drag.current = null;
    if (!d?.active) return;
    const el = chips.current.get(d.cmd);
    if (el) el.style.transform = "";
    const next = preview;
    setDragging(null);
    setPreview(null);
    if (commit && next && next.join("\n") !== favorites.join("\n")) save(() => next);
  };

  useEffect(() => {
    if (!dragging) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && endDrag(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const onChipDown = (e: ReactPointerEvent<HTMLSpanElement>, cmd: string) => {
    swallowClick.current = false;
    if (e.button !== 0 || (e.target as HTMLElement).closest(".fav-x")) return;
    const r = e.currentTarget.getBoundingClientRect();
    drag.current = {
      cmd,
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      grabX: e.clientX - r.left,
      grabY: e.clientY - r.top,
      x: e.clientX,
      y: e.clientY,
      active: false,
    };
  };

  const onChipMove = (e: ReactPointerEvent<HTMLSpanElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    d.x = e.clientX;
    d.y = e.clientY;
    if (!d.active) {
      // A small wobble is still a click.
      if (Math.hypot(d.x - d.x0, d.y - d.y0) < 5) return;
      d.active = true;
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(d.cmd);
      setPreview(favorites);
      return;
    }
    follow();
    // Over another chip: take its place.
    const box = favsRef.current!.getBoundingClientRect();
    const px = d.x - box.left;
    const py = d.y - box.top;
    const list = preview ?? favorites;
    for (const [cmd, el] of chips.current) {
      if (cmd === d.cmd) continue;
      const inside =
        px >= el.offsetLeft && px <= el.offsetLeft + el.offsetWidth && py >= el.offsetTop && py <= el.offsetTop + el.offsetHeight;
      if (!inside) continue;
      const from = list.indexOf(d.cmd);
      const to = list.indexOf(cmd);
      // Only swap once the pointer is past the target's middle, so chips of different widths don't flicker.
      const mid = el.offsetLeft + el.offsetWidth / 2;
      if (from < to ? px < mid : px > mid) break;
      const next = list.filter((c) => c !== d.cmd);
      next.splice(to, 0, d.cmd);
      setPreview(next);
      break;
    }
  };

  const onChipUp = (e: ReactPointerEvent<HTMLSpanElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    if (d.active) {
      // The click after a drop may land on the chip or its button, or nowhere; drop the guard either way.
      swallowClick.current = true;
      setTimeout(() => (swallowClick.current = false), 0);
    }
    endDrag(true);
  };

  // Alt+← / Alt+→ moves a focused chip, for the keyboard.
  const onChipKey = (e: ReactKeyboardEvent, cmd: string) => {
    if (!e.altKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();
    const from = favorites.indexOf(cmd);
    const to = from + (e.key === "ArrowLeft" ? -1 : 1);
    if (to < 0 || to >= favorites.length) return;
    save((l) => {
      const next = l.filter((c) => c !== cmd);
      next.splice(to, 0, cmd);
      return next;
    });
  };

  const q = text.trim().toLowerCase();
  const shown = useMemo(
    () =>
      groups
        .map((g) => ({
          ...g,
          items: g.items.filter((i) => !q || i.cmd.toLowerCase().includes(q) || i.label.toLowerCase().includes(q)),
        }))
        .filter((g) => g.items.length),
    [groups, q],
  );

  const go = (c: string) => {
    run(c);
    setOpen(false);
    setText("");
  };

  return (
    <>
      <div className="console-head">
        {status}
        <span className="spacer" />
        {extra}
      <div className="cmd-menu-wrap" ref={menu}>
        <button className={`cbtn ${open ? "on" : ""}`} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          Commands <ChevronDown size={14} />
        </button>
        {open && (
          <div className="cmd-menu" role="menu">
            <div className="cmd-input">
              <input
                ref={input}
                placeholder="Search, or type any command…"
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && text.trim() && !disabled) go(text.trim());
                }}
              />
              <button
                className={`btn icon ghost star ${text.trim() && isFav(text.trim()) ? "on" : ""}`}
                title={`Pin for every ${favoritesScope} project`}
                disabled={!text.trim()}
                onClick={() => {
                  const c = text.trim();
                  if (c) save((l) => (l.includes(c) ? l : [...l, c])).then(() => setText(""));
                }}
              >
                <Star />
              </button>
            </div>
            {error && <div className="cmd-error">{error}</div>}
            <div className="cmd-list">
              {text.trim() && (
                <button className="cmd-item custom" disabled={disabled} onClick={() => go(text.trim())}>
                  <span className="cmd-text">
                    <code>{text.trim()}</code>
                    <span className="cmd-label">Run this command (Enter)</span>
                  </span>
                </button>
              )}
              {shown.map((g) => (
                <div key={g.title} className="cmd-group">
                  <div className="cmd-group-title">{g.title}</div>
                  {g.items.map((i) => (
                    <div key={i.cmd} className="cmd-item">
                      <button className="cmd-text" disabled={disabled} onClick={() => go(i.cmd)}>
                        <code>{i.cmd}</code>
                        <span className="cmd-label">{i.label}</span>
                      </button>
                      <button
                        className={`btn icon ghost star ${isFav(i.cmd) ? "on" : ""}`}
                        title={isFav(i.cmd) ? "Remove from favorites" : "Add to favorites"}
                        aria-pressed={isFav(i.cmd)}
                        onClick={() => toggle(i.cmd)}
                      >
                        <Star />
                      </button>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      </div>
      <div className={`favs ${dragging ? "sorting" : ""}`} ref={favsRef}>
        {favorites.length === 0 ? (
          <span className="favs-empty">
            <Star size={13} /> Star a command in Commands to pin it for every {favoritesScope} project
          </span>
        ) : (
          pinned.map((c) => (
            <span
              key={c}
              ref={(el) => {
                if (el) chips.current.set(c, el);
                else chips.current.delete(c);
              }}
              className={`fav ${dragging === c ? "dragging" : ""}`}
              onPointerDown={(e) => onChipDown(e, c)}
              onPointerMove={onChipMove}
              onPointerUp={onChipUp}
              onPointerCancel={() => endDrag(false)}
            >
              <button
                className="fav-run"
                title={`Run: ${c}\nDrag to reorder · Alt+←/→ to move`}
                disabled={disabled}
                onKeyDown={(e) => onChipKey(e, c)}
                onClick={() => {
                  if (swallowClick.current) {
                    swallowClick.current = false;
                    return;
                  }
                  run(c);
                }}
              >
                <Play size={10} /> {c}
              </button>
              <button className="fav-x" title="Remove from favorites" aria-label={`Remove ${c} from favorites`} onClick={() => toggle(c)}>
                ×
              </button>
            </span>
          ))
        )}
      </div>

    </>
  );
}
