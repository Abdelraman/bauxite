/** The × in a dialog's top-right corner. */
export default function DialogClose({ onClose, disabled }: { onClose: () => void; disabled?: boolean }) {
  return (
    <button type="button" className="dialog-close" aria-label="Close" title="Close (Esc)" onClick={onClose} disabled={disabled}>
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
        <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    </button>
  );
}
