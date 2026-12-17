import { useState } from "react";

export const DEFAULT_DB_PASSWORD = "password";
export const validPassword = (p: string) => p.length >= 1 && p.length <= 64 && /^[\x21-\x7e]+$/.test(p);

/** Root password for a database item, shown in clear text with a Hide toggle. */
export default function PasswordField({
  value,
  onChange,
  disabled,
  label = "Root password",
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  label?: string;
}) {
  const [shown, setShown] = useState(true);
  const bad = !validPassword(value);
  return (
    <span className={`pw ${bad ? "bad" : ""}`} title={bad ? "1–64 characters, no spaces" : label}>
      <input
        aria-label={label}
        type={shown ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
        placeholder={label}
      />
      <button type="button" className="pw-toggle" onClick={() => setShown((s) => !s)} disabled={disabled}>
        {shown ? "Hide" : "Show"}
      </button>
    </span>
  );
}
