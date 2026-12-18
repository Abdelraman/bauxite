import { useEffect, useRef, useState } from "react";
import { Trash } from "./icons";
import DialogClose from "./DialogClose";

/** Asks the person to type the machine's name before deleting it for good. */
export default function ConfirmDelete({
  name,
  managed,
  onCancel,
  onConfirm,
}: {
  name: string;
  managed: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    input.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  const ok = typed === name;
  const confirm = async () => {
    if (!ok || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="del-title">
        <DialogClose onClose={() => onCancel()} disabled={busy} />
        <div className="dialog-icon">
          <Trash size={20} />
        </div>
        <h2 id="del-title">Delete {name}?</h2>
        <p className="muted">
          OrbStack stops the machine and deletes it with every file inside it: installed tools, databases and
          anything in its home folder. This can't be undone. Your project folders on the Mac are not touched.
        </p>
        {managed && <p className="why">Bauxite manages this machine. You'll pick another one afterwards.</p>}
        <label>
          <span>
            Type <strong className="confirm-name">{name}</strong> to confirm
          </span>
          <input
            ref={input}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && confirm()}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        {error && <div className="banner error">{error}</div>}
        <div className="dialog-actions">
          <button className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="btn danger" onClick={confirm} disabled={!ok || busy}>
            {busy ? <><span className="spinner light" /> Deleting machine…</> : "Delete machine"}
          </button>
        </div>
      </div>
    </div>
  );
}
