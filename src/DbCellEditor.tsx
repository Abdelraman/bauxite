import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { errorText } from "./api";
import { DbCell } from "./dbApi";
import { Check, ChevronLeft, ChevronRight, Close } from "./icons";

/** `text` is long or has lines, so it opens in a dialog; the rest are edited in their cell. */
export function editorFor(type: string, cell: DbCell): "text" | "line" | "date" | "datetime" | "choice" {
  if (cell !== null && typeof cell !== "string") return "text";
  if (/^enum\(/.test(type)) return "choice";
  if (type === "date") return "date";
  if (/^(datetime|timestamp)/.test(type)) return "datetime";
  if (/text|json/.test(type) || (cell && (cell.length > 200 || cell.includes("\n")))) return "text";
  return "line";
}

/** The values in `enum('a','it''s')`. */
export const choices = (type: string) => [...type.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));

type Props = {
  column: string;
  type: string;
  value: string | null;
  nullable: boolean;
  onSave: (value: string | null) => Promise<void>;
  onClose: () => void;
};

/** Changes a value in its cell: Return saves, Escape leaves it as it was. */
export default function DbCellEditor({ column, type, value, nullable, onSave, onClose }: Props) {
  const kind = editorFor(type, value);
  const [draft, setDraft] = useState(value ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement & HTMLSelectElement>(null);

  useEffect(() => {
    field.current?.focus();
    if (kind === "line") field.current?.select();
    box.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [kind]);

  const save = async (v: string | null) => {
    if (busy) return;
    if (v === value) return onClose();
    setBusy(true);
    setError(null);
    try {
      await onSave(v);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
      field.current?.focus();
    }
  };
  const common = { ref: field, "aria-label": column, disabled: busy };

  return (
    <form
      ref={box}
      className="db-edit"
      onClick={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        save(draft);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        if (!busy) onClose();
      }}
    >
      {kind === "choice" ? (
        <select {...common} value={draft} onChange={(e) => setDraft(e.target.value)}>
          {!choices(type).includes(draft) && <option value={draft}>{value === null ? "NULL" : draft || "(empty)"}</option>}
          {choices(type).map((c) => (
            <option key={c} value={c}>{c || "(empty)"}</option>
          ))}
        </select>
      ) : (
        <input
          {...common}
          dir="auto"
          size={Math.min(44, Math.max(kind === "line" ? 14 : 19, draft.length + 1))}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={value === null ? "NULL" : kind === "date" ? "YYYY-MM-DD" : kind === "datetime" ? "YYYY-MM-DD HH:MM:SS" : ""}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
        />
      )}
      {nullable && value !== null && <button type="button" className="null" disabled={busy} title="Set to NULL and save" onClick={() => save(null)}>NULL</button>}
      <button className="ok" disabled={busy || (value === null && draft === "")} title="Save (Return)" aria-label="Save">{busy ? <span className="spinner" /> : <Check size={13} />}</button>
      <button type="button" disabled={busy} title="Cancel (Esc)" aria-label="Cancel" onClick={onClose}><Close size={11} /></button>
      {(error || kind === "date" || kind === "datetime") && (
        <Under anchor={box}>
          {error && <div className="db-edit-error" role="alert">{error}</div>}
          {(kind === "date" || kind === "datetime") && !busy && <Calendar value={draft} time={kind === "datetime"} onChange={setDraft} />}
        </Under>
      )}
    </form>
  );
}

/** Floats under the editor (or over it, near the bottom), outside the grid so it isn't clipped. */
function Under({ anchor, children }: { anchor: React.RefObject<HTMLElement | null>; children: React.ReactNode }) {
  const me = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      const m = me.current;
      if (!a || !m) return;
      const below = a.bottom + 6;
      const top = below + m.offsetHeight > window.innerHeight - 8 ? Math.max(8, a.top - 6 - m.offsetHeight) : below;
      const left = Math.max(8, Math.min(a.left, window.innerWidth - m.offsetWidth - 8));
      setAt((x) => (x && x.left === left && x.top === top ? x : { left, top }));
    };
    place();
    const size = new ResizeObserver(place);
    if (me.current) size.observe(me.current);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      size.disconnect();
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [anchor]);
  return createPortal(
    // keeps the typing in the field while the calendar is clicked
    <div ref={me} className="db-under" style={at ?? { left: 0, top: 0, visibility: "hidden" }} onMouseDown={(e) => !(e.target as HTMLElement).closest("select") && e.preventDefault()}>
      {children}
    </div>,
    document.body,
  );
}

const two = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) => `${String(d.getFullYear()).padStart(4, "0")}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

/** A month to pick the day from, and the time under it. Edits the same text as the field. */
function Calendar({ value, time, onChange }: { value: string; time: boolean; onChange: (v: string) => void }) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?/.exec(value);
  const real = m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1;
  const date = real ? `${m[1]}-${m[2]}-${m[3]}` : null;
  const clock = [m?.[4] ?? "00", m?.[5] ?? "00", m?.[6] ?? "00"];
  const [month, setMonth] = useState(() => (real ? new Date(+m[1], +m[2] - 1, 1) : new Date(new Date().getFullYear(), new Date().getMonth(), 1)));
  const shown = date?.slice(0, 7);
  // typing another month in the field turns to it
  useEffect(() => {
    if (shown) setMonth(new Date(+shown.slice(0, 4), +shown.slice(5) - 1, 1));
  }, [shown]);

  const put = (d: string, c = clock, rest = m?.[7] ?? "") => onChange(time ? `${d} ${c.join(":")}${rest}` : d);
  const now = new Date();
  const today = day(now);
  // weeks start on Saturday or Sunday or Monday, as this Mac has it
  const locale = new Intl.Locale(navigator.language) as Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } };
  const first = (locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay ?? 7;
  const lead = (month.getDay() - (first % 7) + 7) % 7;
  const days = Array.from({ length: 42 }, (_, i) => new Date(month.getFullYear(), month.getMonth(), 1 - lead + i));
  const turn = (by: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + by, 1));

  return (
    <div className="db-cal" role="group" aria-label="Pick a date">
      <div className="db-cal-head">
        <button type="button" aria-label="Previous month" onClick={() => turn(-1)}><ChevronLeft size={14} /></button>
        <strong>{month.toLocaleDateString("en", { month: "long", year: "numeric" })}</strong>
        <button type="button" aria-label="Next month" onClick={() => turn(1)}><ChevronRight size={14} /></button>
      </div>
      <div className="db-cal-days">
        {days.slice(0, 7).map((d) => <span key={d.getDay()}>{d.toLocaleDateString("en", { weekday: "short" }).slice(0, 2)}</span>)}
        {days.map((d) => {
          const v = day(d);
          return (
            <button
              key={v}
              type="button"
              className={`${d.getMonth() !== month.getMonth() ? "out" : ""} ${v === today ? "today" : ""} ${v === date ? "on" : ""}`}
              aria-pressed={v === date}
              aria-label={d.toLocaleDateString("en", { dateStyle: "long" })}
              onClick={() => put(v)}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>
      <div className="db-cal-foot">
        {time &&
          [24, 60, 60].map((n, i) => (
            <select key={i} value={clock[i]} aria-label={["Hour", "Minute", "Second"][i]} onChange={(e) => put(date ?? today, clock.map((c, x) => (x === i ? e.target.value : c)))}>
              {Array.from({ length: n }, (_, v) => <option key={v}>{two(v)}</option>)}
            </select>
          ))}
        <button type="button" onClick={() => put(today, [now.getHours(), now.getMinutes(), now.getSeconds()].map(two), "")}>{time ? "Now" : "Today"}</button>
      </div>
    </div>
  );
}
