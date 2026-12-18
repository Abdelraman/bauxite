import { useEffect, useRef, useState } from "react";
import { api, AUTOSTART_IDLE_MIN, errorText, NavLayout, Settings, Theme, TERMINAL_FONT, TERMINAL_LINE_HEIGHT, UI_FONT } from "./api";
import { Minus, Monitor, Moon, Plus, SidebarIcon, Sun, TopbarIcon } from "./icons";
import SitesCard from "./SitesCard";
import { terminalLineHeight, terminalSize, uiSize, uiZoom } from "./zoom";
import { UpdatesSettings, useAppUpdate } from "./updates";

type Range = { min: number; max: number; default: number; step?: number };

export default function SettingsPage({
  settings,
  onSettings,
}: {
  settings: Settings | null;
  onSettings: (s: Settings) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const update = useAppUpdate();
  useEffect(() => () => {
    clearTimeout(timer.current);
    clearTimeout(savedTimer.current);
  }, []);

  if (!settings) return <p className="muted">Loading settings…</p>;

  const ui = uiSize(settings);
  const term = terminalSize(settings);
  const lh = terminalLineHeight(settings);

  // Applies at once; saves once the slider settles.
  const change = (next: { ui?: number; term?: number; lh?: number }) => {
    const u = next.ui ?? ui;
    const t = next.term ?? term;
    const l = Math.round((next.lh ?? lh) * 100) / 100;
    const uiFontSize = u === UI_FONT.default ? null : u;
    const terminalFontSize = t === TERMINAL_FONT.default ? null : t;
    const terminalLineHeight = l === TERMINAL_LINE_HEIGHT.default ? null : l;
    onSettings({ ...settings, uiFontSize, terminalFontSize, terminalLineHeight });
    clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      try {
        onSettings(await api.setFonts(uiFontSize, terminalFontSize, terminalLineHeight));
        setError(null);
        setSaved(true);
        clearTimeout(savedTimer.current);
        savedTimer.current = setTimeout(() => setSaved(false), 1400);
      } catch (e) {
        setError(`Couldn't save: ${errorText(e)}`);
      }
    }, 350);
  };

  const flashSaved = () => {
    setError(null);
    setSaved(true);
    clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSaved(false), 1400);
  };
  const setAuto = async (on: boolean) => {
    onSettings({ ...settings, autoServices: on });
    try {
      onSettings(await api.setAutoServices(on));
      flashSaved();
    } catch (e) {
      onSettings({ ...settings, autoServices: !on });
      setError(`Couldn't save: ${errorText(e)}`);
    }
  };

  const setConfigCache = async (on: boolean) => {
    onSettings({ ...settings, autoConfigCache: on });
    try {
      onSettings(await api.setAutoConfigCache(on));
      flashSaved();
    } catch (e) {
      onSettings({ ...settings, autoConfigCache: !on });
      setError(`Couldn't save: ${errorText(e)}`);
    }
  };

  const setAutoUpdate = async (on: boolean) => {
    onSettings({ ...settings, autoUpdate: on });
    try {
      onSettings(await api.setAutoUpdate(on));
      flashSaved();
    } catch (e) {
      onSettings({ ...settings, autoUpdate: !on });
      setError(`Couldn't save: ${errorText(e)}`);
    }
  };

  const setNavLayout = async (layout: NavLayout) => {
    const before = settings.navLayout;
    if (layout === before) return;
    onSettings({ ...settings, navLayout: layout });
    try {
      onSettings(await api.setNavLayout(layout));
      flashSaved();
    } catch (e) {
      onSettings({ ...settings, navLayout: before });
      setError(`Couldn't save: ${errorText(e)}`);
    }
  };

  const setTheme = async (theme: Theme) => {
    const before = settings.theme;
    if (theme === before) return;
    onSettings({ ...settings, theme });
    try {
      onSettings(await api.setTheme(theme));
      flashSaved();
    } catch (e) {
      onSettings({ ...settings, theme: before });
      setError(`Couldn't save: ${errorText(e)}`);
    }
  };

  // The page is zoomed by the interface size; undo that so the terminal preview shows its real size.
  const termPx = term / uiZoom(settings);

  return (
    <section className="settings">
      <header className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="lead">How Bauxite runs your projects and how it looks. Changes apply right away.</p>
        </div>
        <span className={`saved ${saved ? "show" : ""}`} aria-live="polite">
          {saved && "Saved"}
        </span>
      </header>

      {error && <div className="banner error">{error}</div>}

      <h3 className="list-title">Local domains</h3>
      <SitesCard projectsDir={settings.projectsDir} />

      <h3 className="list-title">Projects</h3>
      <div className="setting-card">
        <div className="setting">
          <div className="setting-text">
            <div className="setting-name">Start services when a site is opened</div>
            <p className="setting-sub">
              The first request to a Laravel site starts what it uses: Reverb, Horizon or a queue worker, the scheduler, Pulse and
              Vite. What starts this way stops after {AUTOSTART_IDLE_MIN} minutes with no requests. Turn single services off in a
              project's Auto-start tab.
            </p>
          </div>
          <label className="switch big">
            <input
              type="checkbox"
              aria-label="Start services when a site is opened"
              checked={settings.autoServices}
              onChange={(e) => setAuto(e.target.checked)}
            />
            <span className="switch-track" aria-hidden />
          </label>
        </div>
        <div className="setting setting-split">
          <div className="setting-text">
            <div className="setting-name">Cache config when .env changes</div>
            <p className="setting-sub">
              Saving a Laravel project's <code>.env</code> runs <code>php artisan config:cache</code> in the machine, so the
              site picks up the new values right away.
            </p>
          </div>
          <label className="switch big">
            <input
              type="checkbox"
              aria-label="Cache config when .env changes"
              checked={settings.autoConfigCache}
              onChange={(e) => setConfigCache(e.target.checked)}
            />
            <span className="switch-track" aria-hidden />
          </label>
        </div>
      </div>

      <h3 className="list-title">Appearance</h3>
      <div className="setting-card">
        <div className="setting">
          <div className="setting-text">
            <div className="setting-name">Theme</div>
            <p className="setting-sub">Light or dark, or follow your Mac's appearance.</p>
          </div>
          <div className="seg layout-seg" role="radiogroup" aria-label="Theme">
            {(
              [
                ["system", "System", <Monitor key="m" size={15} />],
                ["light", "Light", <Sun key="s" size={15} />],
                ["dark", "Dark", <Moon key="d" size={15} />],
              ] as const
            ).map(([value, label, icon]) => (
              <button
                key={value}
                role="radio"
                aria-checked={settings.theme === value}
                className={settings.theme === value ? "on" : ""}
                onClick={() => setTheme(value)}
              >
                {icon} {label}
              </button>
            ))}
          </div>
        </div>
        <div className="setting setting-split">
          <div className="setting-text">
            <div className="setting-name">Menu</div>
            <p className="setting-sub">A sidebar on the left, or a bar across the top of the window.</p>
          </div>
          <div className="seg layout-seg" role="radiogroup" aria-label="Menu layout">
            {(
              [
                ["side", "Sidebar", <SidebarIcon key="s" size={15} />],
                ["top", "Top bar", <TopbarIcon key="t" size={15} />],
              ] as const
            ).map(([value, label, icon]) => (
              <button
                key={value}
                role="radio"
                aria-checked={settings.navLayout === value}
                className={settings.navLayout === value ? "on" : ""}
                onClick={() => setNavLayout(value)}
              >
                {icon} {label}
              </button>
            ))}
          </div>
        </div>
        <div className="setting setting-split">
          <div className="setting-text">
            <div className="setting-name">Interface text size</div>
            <p className="setting-sub">Scales everything in the window: text, buttons and spacing.</p>
          </div>
          <SizeControl label="Interface text size" value={ui} range={UI_FONT} onChange={(v) => change({ ui: v })} />
        </div>
        <div className="setting-preview ui-preview">
          <div className="ui-preview-title">The quick brown fox</div>
          <p className="muted">jumps over the lazy dog. Your sites, machines and queues, at {ui} px.</p>
        </div>
      </div>

      <h3 className="list-title">Terminal</h3>
      <div className="setting-card">
        <div className="setting">
          <div className="setting-text">
            <div className="setting-name">Terminal text size</div>
            <p className="setting-sub">Used by every project terminal, including ones already open.</p>
          </div>
          <SizeControl label="Terminal text size" value={term} range={TERMINAL_FONT} onChange={(v) => change({ term: v })} />
        </div>
        <div className="setting setting-split">
          <div className="setting-text">
            <div className="setting-name">Line height</div>
            <p className="setting-sub">Space between terminal lines, as a multiple of the text size.</p>
          </div>
          <SizeControl
            label="Terminal line height"
            value={lh}
            range={TERMINAL_LINE_HEIGHT}
            format={(v) => v.toFixed(2)}
            onChange={(v) => change({ lh: v })}
          />
        </div>
        <pre className="setting-preview term-preview" style={{ fontSize: `${termPx}px`, lineHeight: lh }} aria-hidden>
          <span className="tp-dim">~/www/bauxite</span> <span className="tp-red">❯</span> php artisan migrate{"\n"}
          <span className="tp-green">  INFO </span> Running migrations.{"\n"}
          {"  "}2026_12_17_000000_create_sites_table <span className="tp-dim">........</span> <span className="tp-green">12ms DONE</span>{"\n"}
          <span className="tp-dim">~/www/bauxite</span> <span className="tp-red">❯</span> <span className="tp-cursor" />
        </pre>
      </div>

      <UpdatesSettings status={update} settings={settings} onAutoUpdate={setAutoUpdate} />
    </section>
  );
}

function SizeControl({
  label,
  value,
  range,
  onChange,
  format = (v) => `${v} px`,
}: {
  label: string;
  value: number;
  range: Range;
  onChange: (v: number) => void;
  format?: (v: number) => string;
}) {
  const step = range.step ?? 1;
  // Rounded so 0.05 steps don't drift (1.25 + 0.05 = 1.3000000000000003).
  const clamp = (v: number) => Math.min(range.max, Math.max(range.min, Math.round(v / step) * step));
  const pct = ((value - range.min) / (range.max - range.min)) * 100;
  return (
    <div className="size-control">
      <button
        className="btn icon"
        aria-label={`Smaller ${label.toLowerCase()}`}
        disabled={value <= range.min}
        onClick={() => onChange(clamp(value - step))}
      >
        <Minus size={14} />
      </button>
      <input
        type="range"
        className="size-range"
        aria-label={label}
        min={range.min}
        max={range.max}
        step={step}
        value={value}
        style={{ "--fill": `${pct}%` } as React.CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <button
        className="btn icon"
        aria-label={`Larger ${label.toLowerCase()}`}
        disabled={value >= range.max}
        onClick={() => onChange(clamp(value + step))}
      >
        <Plus size={14} />
      </button>
      <span className="size-value">{format(value)}</span>
      <button
        className="reset"
        disabled={value === range.default}
        title={`Back to ${format(range.default)}`}
        onClick={() => onChange(range.default)}
      >
        Reset
      </button>
    </div>
  );
}
