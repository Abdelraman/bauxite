import { Mark } from "./icons";

/**
 * The Bauxite name and slogan across the top of the Machines page.
 * The big ore on the right turns from raw red into brushed aluminum, the slogan's story.
 */
export default function BrandBanner() {
  return (
    <section className="brand-banner" aria-label="Bauxite">
      <div className="bb-mark">
        <Mark size={46} />
      </div>
      <div className="bb-text">
        <h2 className="bb-name">Bauxite</h2>
        <p className="bb-slogan">
          <span>Raw Linux power,</span> refined for your Mac.
        </p>
      </div>
      <svg className="bb-ore" viewBox="0 0 32 32" aria-hidden>
        <defs>
          <linearGradient id="bb-refine" x1="0" y1="0" x2="1" y2="0.35">
            <stop offset="0" stopColor="var(--red)" />
            <stop offset="0.45" stopColor="var(--red)" stopOpacity="0.75" />
            <stop offset="1" stopColor="var(--bb-alu)" />
          </linearGradient>
        </defs>
        <path d="M9 4 23 3l7 11-5 14-15 1-8-12z" fill="url(#bb-refine)" />
        <path d="M9 4 16 14 23 3z" fill="#fff" opacity=".3" />
        <path d="m16 14 14 0-5 14z" fill="#000" opacity=".14" />
        <path d="M2 17 16 14 10 29z" fill="#000" opacity=".08" />
        <path
          d="M9 4 23 3l7 11-5 14-15 1-8-12zM9 4l7 10 7-11M16 14h14M16 14l-6 15M16 14 2 17M16 14l9 14"
          fill="none" stroke="#fff" strokeOpacity=".35" strokeWidth=".18" strokeLinejoin="round"
        />
      </svg>
    </section>
  );
}
