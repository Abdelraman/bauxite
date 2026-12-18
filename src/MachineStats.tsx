import { useEffect, useRef, useState } from "react";
import { api, errorText, MachineStats as Stats } from "./api";

/** How many samples the charts keep (about two minutes). */
const KEEP = 60;
const EVERY_MS = 2000;

type Point = { cpu: number; rx: number; tx: number };

/** Live CPU, memory, disk and network use of a running machine, polled while shown. */
export default function MachineStats({ name }: { name: string }) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [history, setHistory] = useState<Point[]>([]);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    setStats(null);
    setHistory([]);
    let timer: number | undefined;
    const tick = async () => {
      if (!document.hidden) {
        try {
          const s = await api.machineStats(name);
          if (!alive.current) return;
          setStats(s);
          setError(null);
          setHistory((h) => [...h.slice(-(KEEP - 1)), { cpu: s.cpu, rx: s.netRx, tx: s.netTx }]);
        } catch (e) {
          if (alive.current) setError(errorText(e));
        }
      }
      if (alive.current) timer = window.setTimeout(tick, EVERY_MS);
    };
    tick();
    return () => {
      alive.current = false;
      window.clearTimeout(timer);
    };
  }, [name]);

  if (!stats) {
    return (
      <div className="mstats loading" aria-busy="true">
        {error ? <span className="hint bad">Couldn't read usage: {error}</span> : <span className="hint">Reading usage…</span>}
      </div>
    );
  }

  const memPct = pct(stats.memoryUsed, stats.memoryTotal);
  const diskPct = pct(stats.diskUsed, stats.diskTotal);
  const peak = Math.max(...history.map((p) => p.cpu), 0);

  return (
    <div className="mstats" aria-label={`Live usage of ${name}`}>
      <div className="cpu-panel">
        <div className="cpu-read">
          <span className="stat-label">CPU</span>
          <span className="cpu-num">
            {stats.cpu < 10 ? stats.cpu.toFixed(1) : Math.round(stats.cpu)}
            <small>%</small>
          </span>
          <span className="stat-sub">
            of {stats.cores} cores
            <br />
            Load {stats.load.map((l) => l.toFixed(2)).join("  ")}
          </span>
        </div>
        <div className="cpu-chart">
          <Trace values={history.map((p) => p.cpu)} max={Math.max(25, niceCeil(peak))} fill />
          <span className="chart-scale">{Math.max(25, niceCeil(peak))}%</span>
          <span className="chart-span">Last {Math.round((KEEP * EVERY_MS) / 60000)} minutes</span>
        </div>
      </div>

      <div className="meters">
        <Meter
          label="Memory"
          value={bytes(stats.memoryUsed)}
          of={bytes(stats.memoryTotal)}
          percent={memPct}
          sub={`${bytes(stats.memoryCache)} cache${stats.swapUsed > 0 ? `, ${bytes(stats.swapUsed)} swap` : ""}`}
        />
        <Meter
          label="Disk"
          value={bytes(stats.diskUsed)}
          of={bytes(stats.diskTotal)}
          percent={diskPct}
          sub={`${bytes(stats.diskTotal - stats.diskUsed)} free`}
        />
        <div className="meter">
          <span className="stat-label">Network</span>
          <div className="net-rates">
            <span title="Received">
              <i className="net-key rx" />
              {rate(stats.netRx)}
            </span>
            <span title="Sent">
              <i className="net-key tx" />
              {rate(stats.netTx)}
            </span>
          </div>
          <div className="net-chart">
            <Trace values={history.map((p) => p.rx)} max={niceCeil(Math.max(...history.map((p) => Math.max(p.rx, p.tx)), 1024))} className="rx" />
            <Trace values={history.map((p) => p.tx)} max={niceCeil(Math.max(...history.map((p) => Math.max(p.rx, p.tx)), 1024))} className="tx" />
          </div>
          <span className="stat-sub">
            {bytes(stats.netRxTotal)} in, {bytes(stats.netTxTotal)} out since boot
          </span>
        </div>
      </div>

      {stats.top.length > 0 && (
        <div className="procs">
          <div className="procs-head">
            <span>Busiest processes</span>
            <span className="hint">
              {stats.processes} running, up {duration(stats.uptime)}
            </span>
          </div>
          <div className="procs-cols" aria-hidden="true">
            <span>Name</span>
            <span>PID</span>
            <span />
            <span title="100% is one full core">CPU per core</span>
            <span>Memory</span>
          </div>
          <ol>
            {stats.top.map((p) => (
              <li key={p.pid}>
                <span className="proc-name" title={p.name}>
                  {p.name}
                </span>
                <span className="proc-pid">{p.pid}</span>
                <span className="proc-bar" title={`${p.cpu.toFixed(1)}% of one core`}>
                  <span style={{ width: `${Math.min(100, p.cpu)}%` }} />
                </span>
                <span className="proc-cpu">{p.cpu < 0.05 ? "0%" : `${p.cpu < 10 ? p.cpu.toFixed(1) : Math.round(p.cpu)}%`}</span>
                <span className="proc-mem">{bytes(p.memory)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {error && <span className="hint bad">Last update failed: {error}</span>}
    </div>
  );
}

function Meter({ label, value, of, percent, sub }: { label: string; value: string; of: string; percent: number; sub: string }) {
  const level = percent >= 90 ? "high" : percent >= 75 ? "warn" : "";
  return (
    <div className="meter">
      <span className="stat-label">{label}</span>
      <span className="meter-value">
        {value} <span className="meter-of">of {of}</span>
      </span>
      <span
        className={`mbar ${level}`}
        role="meter"
        aria-label={`${label} used`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(percent)}
      >
        <span style={{ width: `${percent}%` }} />
      </span>
      <span className="stat-sub">
        {Math.round(percent)}% used, {sub}
      </span>
    </div>
  );
}

/** A right-anchored line over the last KEEP samples, scaled to `max`. */
function Trace({ values, max, fill, className = "" }: { values: number[]; max: number; fill?: boolean; className?: string }) {
  const W = 100;
  const H = 40;
  const step = W / (KEEP - 1);
  const start = W - (values.length - 1) * step;
  const pts = values.map((v, i) => [start + i * step, H - (Math.min(v, max) / max) * (H - 2) - 1] as const);
  const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(2)},${y.toFixed(2)}`).join("");
  return (
    <svg className={`trace ${className}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      {fill && pts.length > 1 && <path className="trace-fill" d={`${line}L${W},${H}L${start},${H}Z`} />}
      {pts.length > 1 && <path className="trace-line" d={line} vectorEffect="non-scaling-stroke" />}
    </svg>
  );
}

const pct = (a: number, b: number) => (b > 0 ? Math.min(100, (a / b) * 100) : 0);

/** 1, 2, 5 × 10ⁿ at or above `v`, so the chart scale stays readable. */
function niceCeil(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 5, 10].find((m) => m * p >= v) ?? 10) * p;
}

function bytes(n: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

const rate = (n: number) => `${bytes(n)}/s`;

function duration(s: number) {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}
