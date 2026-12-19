import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, Project } from "./api";
import { Check, ChevronLeft, Cloud, Folder, Gear, Key, Logs, Pencil, Plus, Rocket, Search, TerminalIcon } from "./icons";
import RemoteLinkForm from "./RemoteLinkForm";
import RemoteDeploy from "./RemoteDeploy";
import RemoteFiles from "./RemoteFiles";
import RemoteLogs from "./RemoteLogs";
import RemoteServerForm from "./RemoteServerForm";
import RemoteTerminal from "./RemoteTerminal";
import { osShort, REMOTE_COLORS, RemoteColor, remoteApi, RemoteServer, ServerUse } from "./remoteApi";
import DialogClose from "./DialogClose";

type Sub = "terminal" | "files" | "deploy" | "logs";
const SUBS: { id: Sub; label: string; icon: typeof TerminalIcon }[] = [
  { id: "terminal", label: "Terminal", icon: TerminalIcon },
  { id: "deploy", label: "Deploy", icon: Rocket },
  { id: "files", label: "Files", icon: Folder },
  { id: "logs", label: "Logs", icon: Logs },
];

type HostKeyAsk = { server: RemoteServer; fingerprint: string; algorithm: string; retry: () => void };

// The sub-tab last used in each project ("" for the Servers page), so opening a server lands there again.
const SUB_KEY = "bauxite.remoteSub";
const lastSub = (path: string, allowed: Sub[]): Sub => {
  try {
    const v = JSON.parse(localStorage.getItem(SUB_KEY) ?? "{}")[path];
    if (allowed.includes(v)) return v;
  } catch {}
  return "terminal";
};
const saveSub = (path: string, sub: Sub) => {
  try {
    const all = JSON.parse(localStorage.getItem(SUB_KEY) ?? "{}");
    localStorage.setItem(SUB_KEY, JSON.stringify({ ...all, [path]: sub }));
  } catch {}
};

const AUTH_LABEL = { agent: "SSH keys", key: "Private key", password: "Password" } as const;

const baseName = (p: string) => p.split("/").filter(Boolean).pop() ?? p;

/**
 * A project's servers (or, with no project, every server: the Servers page): pick one,
 * then work on it through SSH. On the Servers page there's no project folder, so only
 * Terminal and Files, opening in the home folder.
 */
export default function RemotePane({
  project,
  active,
  fontSize,
  lineHeight,
  onConnected,
}: {
  project: Project | null;
  active: boolean;
  fontSize: number;
  lineHeight: number;
  /** Some remote terminal here is connected. */
  onConnected?: (on: boolean) => void;
}) {
  const path = project?.path ?? "";
  const subs = project ? SUBS : SUBS.filter((t) => t.id === "terminal" || t.id === "files");
  const [servers, setServers] = useState<RemoteServer[] | null>(null);
  // Every saved server: the list itself on the Servers page; in a project, what can be linked.
  const [all, setAll] = useState<ServerUse[]>([]);
  const [linking, setLinking] = useState(false);
  // Nothing connects until a server is picked from the list.
  const [current, setCurrent] = useState<string | null>(null);
  const [sub, setSub] = useState<Sub>(() => lastSub(path, subs.map((t) => t.id)));
  // Every server and sub-tab opened so far stays mounted, so shells and transfers survive switching.
  const [seen, setSeen] = useState<Record<string, Sub[]>>({});
  const [form, setForm] = useState<{ server: RemoteServer | null } | null>(null);
  const [hostKey, setHostKey] = useState<HostKeyAsk | null>(null);
  const [trustError, setTrustError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // Open servers, in the order they were opened: the tabs in the bar.
  const [order, setOrder] = useState<string[]>([]);
  // A red server waiting for "Connect" in the confirm dialog.
  const [confirmConnect, setConfirmConnect] = useState<RemoteServer | null>(null);
  const [menu, setMenu] = useState(false);
  // The right-click menu of a server tab or row.
  const [ctx, setCtx] = useState<{ x: number; y: number; server: RemoteServer } | null>(null);
  const ctxRef = useRef<HTMLDivElement>(null);
  // Dragging a server row to reorder the project's list: where it came from, where it would land.
  const [drag, setDrag] = useState<{ id: string; from: number; to: number; dy: number; h: number } | null>(null);
  const dragStart = useRef<{ y: number; mids: number[] } | null>(null);
  // Reordering is a mode: "Sort" turns the grips on, "Done" turns them off.
  const [sorting, setSorting] = useState(false);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  // Filters the list on the Servers page.
  const [query, setQuery] = useState("");
  const [color, setColor] = useState<RemoteColor | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const reload = useCallback(async () => {
    try {
      const everything = await remoteApi.allServers();
      setAll(everything);
      setServers(path ? await remoteApi.servers(path) : everything);
    } catch (e) {
      setError(errorText(e));
    }
  }, [path]);

  useEffect(() => {
    reload();
  }, [reload]);

  const usage = (id: string) => all.find((u) => u.id === id);

  // On the Servers page the search is focused whenever the list shows.
  const listShown = active && !project && current === null && !form && !linking;
  useEffect(() => {
    if (listShown) searchRef.current?.focus();
  }, [listShown, servers === null]);
  const unlinked = all.filter((u) => !servers?.some((s) => s.id === u.id));

  const server = servers?.find((s) => s.id === current) ?? null;

  useEffect(() => {
    if (!server) return;
    saveSub(path, sub);
    setSeen((s) => (s[server.id]?.includes(sub) ? s : { ...s, [server.id]: [...(s[server.id] ?? []), sub] }));
  }, [server?.id, sub]);

  const connect = (id: string) => {
    setMenu(false);
    setCurrent(id);
    setOrder((o) => (o.includes(id) ? o : [...o, id]));
    setSub((t) => (seen[id] ? t : lastSub(path, subs.map((x) => x.id))));
  };

  /** Every way of opening a server goes through here: red servers ask first (unless already open). */
  const requestConnect = (id: string, known?: RemoteServer) => {
    const s = known ?? servers?.find((x) => x.id === id);
    if (!s) return;
    if (s.color === "red" && !order.includes(id)) {
      setMenu(false);
      setConfirmConnect(s);
    } else connect(id);
  };

  /** Closes the server's terminals, file browser and log tail, and its SSH connection. */
  const disconnect = (id: string) => {
    setSeen(({ [id]: _, ...rest }) => rest);
    setOpen(({ [id]: _, ...rest }) => rest);
    const left = order.filter((x) => x !== id);
    setOrder(left);
    // Closing the tab on screen moves to its neighbour, or back to the list.
    if (current === id) {
      const i = order.indexOf(id);
      setCurrent(left[Math.min(i, left.length - 1)] ?? null);
    }
    remoteApi.disconnect(id).catch(() => {});
  };

  useEffect(() => {
    if (!confirmConnect) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setConfirmConnect(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmConnect]);

  // The + menu closes on a click outside it or Esc.
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => !menuRef.current?.contains(e.target as Node) && setMenu(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  // Esc ends sorting.
  useEffect(() => {
    if (!sorting) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setSorting(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sorting]);

  // The right-click menu closes on a click elsewhere, Esc, scrolling or leaving the window.
  useEffect(() => {
    if (!ctx) return;
    const close = () => setCtx(null);
    const onDown = (e: MouseEvent) => !ctxRef.current?.contains(e.target as Node) && close();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    document.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      document.removeEventListener("scroll", close, true);
    };
  }, [ctx]);

  useEffect(() => onConnected?.(Object.values(open).some(Boolean)), [open, onConnected]);

  // Once a server's terminal is connected, read what system it runs (once per session; kept in remotes.json).
  const osChecked = useRef(new Set<string>());
  useEffect(() => {
    for (const [id, on] of Object.entries(open)) {
      if (!on || osChecked.current.has(id)) continue;
      osChecked.current.add(id);
      remoteApi
        .detectOs(path, id)
        .then(() => reload())
        .catch(() => osChecked.current.delete(id));
    }
  }, [open, path, reload]);

  const askHostKey = useCallback(
    (srv: RemoteServer) => (fingerprint: string, algorithm: string, retry: () => void) => {
      setTrustError(null);
      setHostKey((h) => h ?? { server: srv, fingerprint, algorithm, retry });
    },
    [],
  );

  const trust = async () => {
    if (!hostKey) return;
    try {
      await remoteApi.trustHost(path, hostKey.server.id, hostKey.fingerprint);
      const retry = hostKey.retry;
      setHostKey(null);
      retry();
    } catch (e) {
      setTrustError(errorText(e));
    }
  };

  if (servers === null) {
    return error ? <div className="banner error">{error}</div> : <div className="remote-loading"><span className="spinner" /></div>;
  }

  const q = project ? "" : query.trim().toLowerCase();
  // Only the colours some server has are offered as filters.
  const colors = REMOTE_COLORS.filter((c) => servers.some((s) => s.color === c));
  const colorOn = !project && color && colors.includes(color) ? color : null;
  const byColor = colorOn ? servers.filter((s) => s.color === colorOn) : servers;
  const listed = q
    ? byColor.filter((s) => {
        const u = usage(s.id);
        return [s.label, s.host, s.user, `${s.user}@${s.host}`, s.os?.pretty ?? "", ...(u?.projects ?? []).map(baseName), ...(u?.waiting ?? [])].some(
          (t) => t.toLowerCase().includes(q),
        );
      })
    : byColor;

  // Only a project's list can be reordered (the Servers page is filtered and searched instead).
  const canSort = !!project && servers.length > 1;
  const sortable = canSort && sorting;

  const startDrag = (e: React.PointerEvent<HTMLElement>, id: string, from: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const rects = servers.map((x) => rowRefs.current[x.id]?.getBoundingClientRect());
    if (rects.some((r) => !r)) return;
    dragStart.current = { y: e.clientY, mids: rects.map((r) => r!.top + r!.height / 2) };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ id, from, to: from, dy: 0, h: rects[from]!.height });
  };

  const moveDrag = (e: React.PointerEvent<HTMLElement>) => {
    const st = dragStart.current;
    if (!st || !drag) return;
    const { mids } = st;
    // Kept within the list, so the row never leaves it.
    const dy = Math.max(mids[0] - mids[drag.from], Math.min(mids[mids.length - 1] - mids[drag.from], e.clientY - st.y));
    const center = mids[drag.from] + dy;
    const to = mids.filter((m, i) => i !== drag.from && m < center).length;
    setDrag({ ...drag, dy, to });
  };

  const endDrag = () => {
    const d = drag;
    dragStart.current = null;
    setDrag(null);
    if (!d || d.to === d.from || !project) return;
    const next = [...servers];
    const [moved] = next.splice(d.from, 1);
    next.splice(d.to, 0, moved);
    setServers(next);
    remoteApi.reorder(project.path, next.map((x) => x.id)).catch((e) => {
      setError(errorText(e));
      reload();
    });
  };

  /** How far a row is pushed aside while another is dragged past it. */
  const shift = (i: number): number => {
    if (!drag || i === drag.from) return 0;
    if (drag.from < drag.to && i > drag.from && i <= drag.to) return -drag.h;
    if (drag.to < drag.from && i >= drag.to && i < drag.from) return drag.h;
    return 0;
  };

  const openCtx = (e: React.MouseEvent, s: RemoteServer) => {
    e.preventDefault();
    setMenu(false);
    // Kept inside the window: the menu is about 220 × 180.
    setCtx({ x: Math.min(e.clientX, window.innerWidth - 230), y: Math.min(e.clientY, window.innerHeight - 190), server: s });
  };

  // From the right-click menu: recolour at once, keeping any open session.
  const recolor = (s: RemoteServer, c: RemoteColor) => {
    if (s.color === c) return;
    const paint = <T extends RemoteServer>(xs: T[]) => xs.map((x) => (x.id === s.id ? { ...x, color: c } : x));
    setServers((xs) => xs && paint(xs));
    setAll(paint);
    setCtx((m) => m && { ...m, server: { ...m.server, color: c } });
    remoteApi.setColor(path, s.id, c).catch((e) => {
      setError(errorText(e));
      reload();
    });
  };

  const ctxMenu = ctx && (
    <div ref={ctxRef} className="ctx-menu" role="menu" style={{ left: ctx.x, top: ctx.y }} onContextMenu={(e) => e.preventDefault()}>
      <div className={`ctx-title env-${ctx.server.color}`}>
        <span className="env-dot" />
        {ctx.server.label}
      </div>
      <div className="ctx-colors" role="radiogroup" aria-label="Colour">
        {REMOTE_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={ctx.server.color === c}
            aria-label={c}
            title={c[0].toUpperCase() + c.slice(1)}
            className={`swatch env-${c} ${ctx.server.color === c ? "on" : ""}`}
            onClick={() => recolor(ctx.server, c)}
          />
        ))}
      </div>
      <button
        role="menuitem"
        autoFocus
        onClick={() => {
          setForm({ server: ctx.server });
          setCtx(null);
        }}
      >
        <Pencil size={14} /> Edit…
      </button>
      {seen[ctx.server.id] ? (
        <>
          {current !== ctx.server.id && (
            <button
              role="menuitem"
              onClick={() => {
                requestConnect(ctx.server.id);
                setCtx(null);
              }}
            >
              <TerminalIcon size={14} /> Open
            </button>
          )}
          <button
            role="menuitem"
            onClick={() => {
              disconnect(ctx.server.id);
              setCtx(null);
            }}
          >
            <span className="ctx-x">×</span> Disconnect
          </button>
        </>
      ) : (
        <button
          role="menuitem"
          onClick={() => {
            requestConnect(ctx.server.id);
            setCtx(null);
          }}
        >
          <TerminalIcon size={14} /> Connect
        </button>
      )}
    </div>
  );

  const formModal = (
    <>
      {form && (
        <RemoteServerForm
          project={project}
          server={form.server}
          usage={form.server ? usage(form.server.id) : undefined}
          onClose={() => setForm(null)}
          onSaved={() => reload()}
          onDeleted={() => {
            const gone = form?.server?.id;
            reload();
            setForm(null);
            if (gone) disconnect(gone);
          }}
        />
      )}
      {linking && project && (
        <RemoteLinkForm
          project={project}
          choices={unlinked}
          onClose={() => setLinking(false)}
          onLinked={(s) => {
            reload();
            setLinking(false);
            requestConnect(s.id, s);
          }}
          onNew={() => {
            setLinking(false);
            setForm({ server: null });
          }}
        />
      )}
    </>
  );

  // In a project with saved servers to choose from, adding starts there; otherwise a new one.
  const add = () => {
    setMenu(false);
    if (project && unlinked.length > 0) setLinking(true);
    else setForm({ server: null });
  };

  if (servers.length === 0) {
    return (
      <>
        <div className="empty remote-empty">
          <Cloud size={30} />
          {project ? (
            <>
              <h2>Connect {project.name} to its server</h2>
              <p className="muted">
                Choose the server it runs on to open a terminal there, browse and upload files, deploy, and follow its logs.
                You can add more than one, like Production and Staging.
              </p>
              <div className="remote-empty-actions">
                {unlinked.length > 0 && (
                  <button className="btn primary" onClick={() => setLinking(true)}>
                    <Cloud size={15} /> Choose a saved server
                  </button>
                )}
                <button className={`btn ${unlinked.length > 0 ? "" : "primary"}`} onClick={() => setForm({ server: null })}>
                  <Plus size={15} /> New server
                </button>
              </div>
            </>
          ) : (
            <>
              <h2>No servers yet</h2>
              <p className="muted">
                Add the servers you work on once, then link projects to them. Each project keeps its own folder, deploy steps and logs.
              </p>
              <button className="btn primary" onClick={() => setForm({ server: null })}>
                <Plus size={15} /> Add a server
              </button>
            </>
          )}
        </div>
        {formModal}
      </>
    );
  }

  return (
    <div className="remote">
      {server ? (
      <div className="remote-bar">
        <button className="btn ghost back-servers" onClick={() => setCurrent(null)} title="All servers">
          <ChevronLeft size={15} /> Servers
        </button>
        <div className="servers" role="tablist" aria-label="Open servers">
          {order
            .map((id) => servers.find((x) => x.id === id))
            .filter((s): s is RemoteServer => !!s)
            .map((s) => (
              <div
                key={s.id}
                role="tab"
                tabIndex={0}
                aria-selected={s.id === server.id}
                className={`server-pill env-${s.color} ${s.id === server.id ? "on" : ""}`}
                onClick={() => setCurrent(s.id)}
                onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setCurrent(s.id)}
                onDoubleClick={(e) => !(e.target as HTMLElement).closest("button") && setForm({ server: s })}
                onContextMenu={(e) => openCtx(e, s)}
                title={`${s.user}@${s.host}:${s.port}, ${s.remotePath}. Double-click or right-click to edit.`}
              >
                <span className="env-dot" />
                <span className="server-label">{s.label}</span>
                <span className="server-host">{s.host}</span>
                {open[s.id] && <span className="pulse" title="Terminal connected" />}
                <button className="pill-x" aria-label={`Disconnect ${s.label}`} title={`Disconnect ${s.label}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    disconnect(s.id);
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          <div className="server-menu-wrap" ref={menuRef}>
            <button
              className={`server-add ${menu ? "on" : ""}`}
              onClick={() => setMenu((m) => !m)}
              title="Open another server"
              aria-haspopup="menu"
              aria-expanded={menu}
            >
              <Plus size={15} />
            </button>
            {menu && (
              <div className="server-menu" role="menu">
                {servers.filter((s) => !order.includes(s.id)).length > 0 && <div className="server-menu-title">Open another server</div>}
                {servers
                  .filter((s) => !order.includes(s.id))
                  .map((s) => (
                    <button key={s.id} role="menuitem" className={`server-menu-item env-${s.color}`} onClick={() => requestConnect(s.id)}>
                      <span className="env-dot" />
                      <span className="server-menu-text">
                        <span className="server-menu-name">
                          {s.label}
                          {s.color === "red" && <span className="server-menu-tag">Confirms first</span>}
                        </span>
                        <span className="server-menu-sub">
                          <span>
                            {s.user}@{s.host}
                            {s.port !== 22 ? `:${s.port}` : ""}
                          </span>
                          {project && <span className="server-menu-path">{s.remotePath}</span>}
                        </span>
                      </span>
                    </button>
                  ))}
                {project && unlinked.length > 0 && (
                  <button
                    role="menuitem"
                    className="server-menu-item add"
                    onClick={() => {
                      setMenu(false);
                      setLinking(true);
                    }}
                  >
                    <Cloud size={14} /> Add a saved server…
                  </button>
                )}
                <button
                  role="menuitem"
                  className="server-menu-item add"
                  onClick={() => {
                    setMenu(false);
                    setForm({ server: null });
                  }}
                >
                  <Plus size={14} /> {project ? "New server…" : "Add a server…"}
                </button>
              </div>
            )}
          </div>
        </div>
        <span className="spacer" />
        <div className="seg small" role="tablist">
          {subs.map((t) => (
            <button key={t.id} role="tab" aria-selected={sub === t.id} className={sub === t.id ? "on" : ""} onClick={() => setSub(t.id)}>
              <t.icon size={14} /> {t.label}
            </button>
          ))}
        </div>
      </div>
      ) : (
        <div className="server-list">
          <div className="server-list-head">
            <h3>{project ? "Servers" : "All servers"}</h3>
            <span className="count" title={listed.length !== servers.length ? `${listed.length} shown of ${servers.length}` : undefined}>
              {listed.length !== servers.length ? `${listed.length} of ${servers.length}` : servers.length}
            </span>
            {project ? (
              <span className="spacer" />
            ) : (
              <label className="server-search">
                <Search size={14} />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && query) {
                      e.stopPropagation();
                      setQuery("");
                    } else if (e.key === "Enter" && listed.length === 1) requestConnect(listed[0].id);
                  }}
                  placeholder="Search servers by name, address or project"
                  aria-label="Search servers"
                  spellCheck={false}
                />
              </label>
            )}
            {!project && colors.length > 1 && (
              <div className="server-colors" role="radiogroup" aria-label="Filter by colour">
                <button
                  type="button"
                  role="radio"
                  aria-checked={!colorOn}
                  className={`color-all ${!colorOn ? "on" : ""}`}
                  title="Every colour"
                  onClick={() => setColor(null)}
                >
                  All
                </button>
                {colors.map((c) => (
                  <button
                    key={c}
                    type="button"
                    role="radio"
                    aria-checked={colorOn === c}
                    aria-label={`Only ${c} servers`}
                    title={colorOn === c ? "Show every colour" : `Only ${c} servers (${servers.filter((s) => s.color === c).length})`}
                    className={`swatch env-${c} ${colorOn === c ? "on" : ""}`}
                    onClick={() => setColor((x) => (x === c ? null : c))}
                  />
                ))}
              </div>
            )}
            {canSort && (
              <button
                className={`btn ${sorting ? "primary" : ""}`}
                onClick={() => setSorting((x) => !x)}
                title={sorting ? "Stop reordering" : "Drag the servers into the order you want"}
              >
                {sorting ? (
                  <>
                    <Check size={15} /> Done
                  </>
                ) : (
                  <>
                    <SortIcon /> Sort
                  </>
                )}
              </button>
            )}
            {!sorting && (
              <button className="btn" onClick={add}>
                <Plus size={15} /> Add a server
              </button>
            )}
          </div>
          <div className={`list ${sortable ? "sortable" : ""} ${drag ? "dragging" : ""}`}>
            {listed.length === 0 && (
              <div className="server-none muted">
                No {colorOn ?? ""} server{q ? ` matches “${query.trim()}”` : "s"}.{" "}
                <button
                  type="button"
                  className="linkish"
                  onClick={() => {
                    setQuery("");
                    setColor(null);
                  }}
                >
                  Clear filters
                </button>
              </div>
            )}
            {listed.map((s, i) => {
              const live = !!seen[s.id];
              const held = drag?.id === s.id;
              return (
                <div
                  key={s.id}
                  ref={(el) => {
                    rowRefs.current[s.id] = el;
                  }}
                  style={drag ? { transform: `translateY(${held ? drag.dy : shift(i)}px)` } : undefined}
                  className={`row server-row env-${s.color} ${live ? "connected" : ""} ${held ? "held" : ""}`}
                  title={sortable ? "Drag to reorder" : "Double-click to connect, right-click for more"}
                  onDoubleClick={(e) => !sortable && !(e.target as HTMLElement).closest("button") && requestConnect(s.id)}
                  onContextMenu={(e) => (sortable ? e.preventDefault() : openCtx(e, s))}
                  onPointerDown={sortable ? (e) => startDrag(e, s.id, i) : undefined}
                  onPointerMove={sortable ? moveDrag : undefined}
                  onPointerUp={sortable ? endDrag : undefined}
                  onPointerCancel={sortable ? endDrag : undefined}
                >
                  {sortable && (
                    <span className="row-grip" aria-hidden>
                      <svg width="10" height="16" viewBox="0 0 10 16" aria-hidden>
                        {[3, 8, 13].flatMap((y) => [2.5, 7.5].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.4" fill="currentColor" />))}
                      </svg>
                    </span>
                  )}
                  <span className="server-mark">
                    <Cloud size={18} />
                  </span>
                  <div className="row-main">
                    <div className="row-title">
                      {s.label}
                      {live && (
                        <span className="server-live">
                          <span className="pulse" /> Connected
                        </span>
                      )}
                    </div>
                    <div className="row-sub server-sub">
                      {s.os && (
                        <span className="server-os" title={s.os.pretty}>
                          {osShort(s.os)}
                        </span>
                      )}
                      <span>
                        {s.user}@{s.host}
                        {s.port !== 22 ? `:${s.port}` : ""}
                      </span>
                      {project ? (
                        <span className="server-path" title={s.remotePath}>{s.remotePath}</span>
                      ) : (
                        <ServerProjects use={usage(s.id)} />
                      )}
                      <span className="server-auth">
                        <Key size={12} /> {AUTH_LABEL[s.auth]}
                      </span>
                    </div>
                  </div>
                  <div className="actions">
                    <button className="btn icon ghost" title={`Edit ${s.label}`} onClick={() => setForm({ server: s })}>
                      <Gear size={15} />
                    </button>
                    {live && (
                      <button className="btn ghost" onClick={() => disconnect(s.id)}>
                        Disconnect
                      </button>
                    )}
                    <button className={`btn ${live ? "primary" : ""}`} onClick={() => requestConnect(s.id)}>
                      {live ? "Open" : "Connect"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          <p className="hint server-list-hint">
            {sortable
              ? "Drag the servers into the order you want, then choose Done. The order is only for this project."
              : project
              ? "Bauxite connects only when you choose Connect or double-click a server. Each server's terminal, files and logs stay open until you disconnect."
              : "Bauxite connects only when you choose Connect or double-click a server. Here you get a terminal and files in the home folder; deploys and logs are in each project."}
          </p>
        </div>
      )}

      {servers.map((s) => {
        const opened = seen[s.id] ?? [];
        const here = s.id === server?.id;
        const shown = (t: Sub) => here && sub === t;
        const onHostKey = askHostKey(s);
        return (
          <div key={s.id} className="remote-body" hidden={!here}>
            {opened.includes("terminal") && (
              <div className="remote-panel panel-terminal" hidden={!shown("terminal")}>
                <RemoteTerminal
                  project={{ path }}
                  server={s}
                  active={active && shown("terminal")}
                  fontSize={fontSize}
                  lineHeight={lineHeight}
                  onHostKey={onHostKey}
                  onState={(on) => setOpen((o) => (o[s.id] === on ? o : { ...o, [s.id]: on }))}
                />
              </div>
            )}
            {opened.includes("files") && (
              <div className="remote-panel" hidden={!shown("files")}>
                <RemoteFiles project={{ path }} server={s} active={active && shown("files")} onHostKey={onHostKey} />
              </div>
            )}
            {project && opened.includes("deploy") && (
              <div className="remote-panel" hidden={!shown("deploy")}>
                <RemoteDeploy
                  project={project}
                  server={s}
                  active={active && shown("deploy")}
                  fontSize={fontSize}
                  lineHeight={lineHeight}
                  onEdit={() => setForm({ server: s })}
                  onHostKey={onHostKey}
                />
              </div>
            )}
            {project && opened.includes("logs") && (
              <div className="remote-panel panel-terminal" hidden={!shown("logs")}>
                <RemoteLogs
                  project={project}
                  server={s}
                  active={active && shown("logs")}
                  fontSize={fontSize}
                  lineHeight={lineHeight}
                  onEdit={() => setForm({ server: s })}
                  onHostKey={onHostKey}
                />
              </div>
            )}
          </div>
        );
      })}

      {hostKey && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setHostKey(null)}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="hk-title">
            <DialogClose onClose={() => setHostKey(null)} />
            <div className={`dialog-icon env-${hostKey.server.color}`}>
              <Cloud size={20} />
            </div>
            <h2 id="hk-title">Trust {hostKey.server.host}?</h2>
            <p className="muted">
              This is the first connection to this server. Check that its {hostKey.algorithm} fingerprint matches before
              trusting it. Bauxite saves it to ~/.ssh/known_hosts and warns you if it ever changes.
            </p>
            <code className="fingerprint">{hostKey.fingerprint}</code>
            {trustError && <div className="banner error">{trustError}</div>}
            <div className="dialog-actions">
              <button className="btn" onClick={() => setHostKey(null)}>
                Cancel
              </button>
              <button className="btn primary" autoFocus onClick={trust}>
                Trust and connect
              </button>
            </div>
          </div>
        </div>
      )}
      {confirmConnect && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setConfirmConnect(null)}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="cc-title">
            <DialogClose onClose={() => setConfirmConnect(null)} />
            <div className={`dialog-icon env-${confirmConnect.color}`}>
              <Cloud size={20} />
            </div>
            <h2 id="cc-title">Connect to {confirmConnect.label}?</h2>
            <p className="muted">
              Commands you run there act on <strong>{confirmConnect.user}@{confirmConnect.host}
              {confirmConnect.port !== 22 ? `:${confirmConnect.port}` : ""}</strong> in {confirmConnect.remotePath}.
            </p>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setConfirmConnect(null)}>
                Cancel
              </button>
              <button
                className="btn primary"
                autoFocus
                onClick={() => {
                  const id = confirmConnect.id;
                  setConfirmConnect(null);
                  connect(id);
                }}
              >
                Connect
              </button>
            </div>
          </div>
        </div>
      )}
      {ctxMenu}
      {formModal}
    </div>
  );
}

/** On the Servers page: which projects use the server. */
function ServerProjects({ use }: { use?: ServerUse }) {
  if (!use || (use.projects.length === 0 && use.waiting.length === 0)) {
    return <span className="server-projects none">No projects yet</span>;
  }
  return (
    <span className="server-projects" title={[...use.projects, ...use.waiting.map((n) => `${n} (not on this Mac yet)`)].join("\n")}>
      {use.projects.map((p) => (
        <span key={p} className="server-project">
          {baseName(p)}
        </span>
      ))}
      {use.waiting.map((n) => (
        <span key={n} className="server-project waiting">
          {n}
        </span>
      ))}
    </span>
  );
}

function SortIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M7 4v16M3 8l4-4 4 4M17 20V4M13 16l4 4 4-4" />
    </svg>
  );
}
