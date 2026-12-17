import { ProjectKind } from "./api";

/** Up to two letters from a folder name: "event_demo" → "ED", "claudy" → "CL". */
export function initials(name: string) {
  const parts = name.split(/[-_\s.]+/).filter(Boolean);
  const s = parts.length > 1 ? parts[0][0] + parts[1][0] : name.slice(0, 2);
  return s.toUpperCase();
}

/** A faceted lump of ore, the Bauxite mark, tinted by project kind, with the project's initials. */
export default function Ore({ name, kind, size = 40 }: { name: string; kind: ProjectKind; size?: number }) {
  return (
    <span className={`ore o-${kind}`} style={{ width: size, height: size, fontSize: size * 0.34 }} aria-hidden>
      <svg viewBox="0 0 32 32" width={size} height={size}>
        <path d="M9 4 23 3l7 11-5 14-15 1-8-12z" fill="currentColor" />
        <path d="M9 4 16 14 23 3z" fill="#fff" opacity=".22" />
        <path d="m16 14 14 0-5 14z" fill="#000" opacity=".14" />
        <path d="M2 17 16 14 10 29z" fill="#000" opacity=".07" />
      </svg>
      <b>{initials(name)}</b>
    </span>
  );
}
