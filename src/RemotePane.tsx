import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { errorText, Project } from "./api";
import { Check, ChevronDown, ChevronLeft, Cloud, Database, Steps, Folder, Key, Logs, Pencil, Plus, Restart, Rocket, Search, TerminalIcon } from "./icons";
import { listen } from "@tauri-apps/api/event";
import RemoteLinkForm from "./RemoteLinkForm";
import { OpenRecipes } from "./recipeApi";
import RemoteDatabase from "./RemoteDatabase";
import RemoteDeploy from "./RemoteDeploy";
import RemoteFiles from "./RemoteFiles";
import RemoteLogs from "./RemoteLogs";
import RemoteServerForm from "./RemoteServerForm";
import RemoteTerminal from "./RemoteTerminal";
import { DeployEvent, osShort, REMOTE_COLORS, RemoteColor, remoteApi, SERVERS_CHANGED, RemoteServer, risky, ServerUse } from "./remoteApi";
import DialogClose from "./DialogClose";
import { loadTab, saveTab } from "./lastTab";

type Sub = "terminal" | "files" | "database" | "deploy" | "logs";
const SUBS: { id: Sub; label: string; icon: typeof TerminalIcon }[] = [
  { id: "terminal", label: "Terminal", icon: TerminalIcon },
  { id: "deploy", label: "Deploy", icon: Rocket },
  { id: "files", label: "Files", icon: Folder },
  { id: "database", label: "Database", icon: Database },
  { id: "logs", label: "Logs", icon: Logs },
];

/** Tabs that work without a project folder on the server. */
const ANYWHERE: Sub[] = ["terminal", "files", "database"];

/** No folder on the server: a whole-server login, with no deploy or logs. */
const wholeServer = (s: RemoteServer) => s.remotePath === "~";

type HostKeyAsk = { server: RemoteServer; fingerprint: string; algorithm: string; retry: () => void };

// The sub-tab last used in each project ("" for the Servers page), so opening a server lands there again.
const SUB_KEY = "bauxite.remoteSub";
const lastSub = (path: string, allowed: Sub[]): Sub => {
  const v = loadTab(SUB_KEY, path) as Sub | undefined;
  return v && allowed.includes(v) ? v : "terminal";
};
const saveSub = (path: string, sub: Sub) => saveTab(SUB_KEY, path, sub);

/** How each server's latest deploy in a project went, shown on its row. Finished ones are kept across launches. */
type DeployInfo = { state: "running" | "ok" | "failed" | "stopped"; at: number; step: number; total: number };
const DEPLOY_KEY = "bauxite.lastDeploy";
const loadDeploys = (path: string): Record<string, DeployInfo> => {
  try {
    return JSON.parse(localStorage.getItem(DEPLOY_KEY) ?? "{}")[path] ?? {};
  } catch {
    return {};
  }
};
const saveDeploy = (path: string, id: string, info: DeployInfo) => {
  try {
    const all = JSON.parse(localStorage.getItem(DEPLOY_KEY) ?? "{}");
    all[path] = { ...all[path], [id]: info };
    localStorage.setItem(DEPLOY_KEY, JSON.stringify(all));
  } catch {}
};

const ago = (t: number) => {
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return d < 30 ? `${d}d ago` : new Date(t).toLocaleDateString();
};

const AUTH_LABEL = { agent: "SSH keys", key: "Private key", password: "Password" } as const;

const baseName = (p: string) => p.split("/").filter(Boolean).pop() ?? p;

/**
 * A project's servers (or, with no project, every server: the Servers page): pick one,
 * then work on it through SSH. On the Servers page there's no project folder, so only
 * Terminal, Files (opening in the home folder) and Database.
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
  const openRecipes = useContext(OpenRecipes);
  const subs = project ? SUBS : SUBS.filter((t) => ANYWHERE.includes(t.id));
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
  // "deploy" is the menu under a row's Deploy arrow; otherwise the server's own menu.
  const [ctx, setCtx] = useState<{ x: number; y: number; server: RemoteServer; kind?: "deploy" } | null>(null);
  const [deploys, setDeploys] = useState<Record<string, DeployInfo>>(() => loadDeploys(path));
  // A row's Deploy asks for its server's Deploy tab to start right away.
  const [autoDeploy, setAutoDeploy] = useState<{ id: string; from: number; n: number } | null>(null);
  // A production-looking server waiting for "Deploy" in the confirm dialog.
  const [confirmDeploy, setConfirmDeploy] = useState<{ server: RemoteServer; from: number } | null>(null);
  // Re-renders the rows now and then so "2m ago" stays true.
  const [, setTick] = useState(0);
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
  // Open servers that don't fit on the bar's line, and the "+N" menu that lists them.
  const [hidden, setHidden] = useState<string[]>([]);
  const [more, setMore] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);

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
    window.addEventListener(SERVERS_CHANGED, reload);
    return () => window.removeEventListener(SERVERS_CHANGED, reload);
  }, [reload]);

  // A server deleted or unlinked elsewhere (another page, a recipe) closes its tab here. Only ones that
  // were listed before: a server just linked can be open before the list has it.
  const knownRef = useRef<string[]>([]);
  useEffect(() => {
    if (!servers) return;
    const gone = knownRef.current.filter((id) => !servers.some((s) => s.id === id));
    knownRef.current = servers.map((s) => s.id);
    if (!gone.length) return;
    const without = <T,>(m: Record<string, T>) => Object.fromEntries(Object.entries(m).filter(([id]) => !gone.includes(id)));
    setSeen(without);
    setOpen(without);
    setOrder((o) => o.filter((id) => !gone.includes(id)));
    setCurrent((c) => (c && gone.includes(c) ? null : c));
  }, [servers]);

  const usage = (id: string) => all.find((u) => u.id === id);

  // On the Servers page the search is focused whenever the list shows.
  const listShown = active && !project && current === null && !form && !linking;
  useEffect(() => {
    if (listShown) searchRef.current?.focus();
  }, [listShown, servers === null]);
  const unlinked = all.filter((u) => !servers?.some((s) => s.id === u.id));

  const server = servers?.find((s) => s.id === current) ?? null;
  // A whole-server link has no deploy or logs; the remembered tab may be one it doesn't have.
  const tabs = server && wholeServer(server) ? subs.filter((t) => ANYWHERE.includes(t.id)) : subs;
  const view: Sub = tabs.some((t) => t.id === sub) ? sub : "terminal";

  // Follows every deploy in this project (whichever way it started) for the rows' status.
  const listedRef = useRef<RemoteServer[]>([]);
  listedRef.current = servers ?? [];
  useEffect(() => {
    if (!path) return;
    setDeploys(loadDeploys(path));
    const un = listen<DeployEvent>("remote-deploy", ({ payload: e }) => {
      if (e.kind === "output") return;
      const srv = listedRef.current.find((x) => x.id === e.serverId);
      if (!srv || srv.project !== e.project) return;
      const total = srv.deploySteps.length;
      if (e.kind === "step") {
        if (e.state === "running") setDeploys((d) => ({ ...d, [e.serverId]: { state: "running", at: Date.now(), step: e.index, total } }));
        return;
      }
      const info: DeployInfo = {
        state: e.ok ? "ok" : e.stopped ? "stopped" : "failed",
        at: Date.now(),
        step: e.failedAt ?? Math.max(0, total - 1),
        total,
      };
      saveDeploy(path, e.serverId, info);
      setDeploys((d) => ({ ...d, [e.serverId]: info }));
    });
    return () => {
      un.then((f) => f());
    };
  }, [path]);

  useEffect(() => {
    if (!project) return;
    const t = setInterval(() => setTick((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, [project]);

  useEffect(() => {
    if (!server) return;
    if (view === sub) saveSub(path, sub);
    setSeen((s) => (s[server.id]?.includes(view) ? s : { ...s, [server.id]: [...(s[server.id] ?? []), view] }));
  }, [server?.id, view]);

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

  /** Opens the server on its Deploy tab and starts deploying there, so the steps and output are on screen. */
  const runDeploy = (id: string, from: number) => {
    connect(id);
    setSub("deploy");
    if (deploys[id]?.state !== "running") setAutoDeploy({ id, from, n: Date.now() });
  };

  /** A row's Deploy: production-looking servers ask first; with no steps yet it opens them for editing. */
  const quickDeploy = (s: RemoteServer, from = 0) => {
    setCtx(null);
    if (s.deploySteps.length === 0) setForm({ server: s });
    else if (deploys[s.id]?.state === "running") runDeploy(s.id, from);
    else if (risky(s)) setConfirmDeploy({ server: s, from });
    else runDeploy(s.id, from);
  };

  /** Shows the Deploy tab without starting anything. */
  const showDeploy = (id: string) => {
    setCtx(null);
    connect(id);
    setSub("deploy");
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
    if (!confirmConnect && !confirmDeploy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setConfirmConnect(null);
      setConfirmDeploy(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmConnect, confirmDeploy]);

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

  // The "+N" menu closes the same way.
  useEffect(() => {
    if (!more) return;
    const onDown = (e: MouseEvent) => !moreRef.current?.contains(e.target as Node) && setMore(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMore(false);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [more]);
  useEffect(() => {
    if (!hidden.length) setMore(false);
  }, [hidden.length]);

  // Fits as many open servers on the line as there's room for, in order; the rest go under "+N".
  // The one on screen always stays on the line. Widths come from an invisible copy of every tab.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    const mirror = measureRef.current;
    if (!strip || !mirror) return;
    const GAP = 6, ADD = 34, MORE = 64;
    const fit = () => {
      const width = (id: string) => (mirror.querySelector(`[data-id="${CSS.escape(id)}"]`) as HTMLElement | null)?.offsetWidth ?? 0;
      const avail = strip.clientWidth;
      const all = order.reduce((n, id) => n + width(id) + GAP, 0) + ADD;
      let next: string[] = [];
      if (all > avail) {
        let room = avail - ADD - MORE - GAP;
        if (current && order.includes(current)) room -= width(current) + GAP;
        const shown = new Set<string>(current ? [current] : []);
        for (const id of order) {
          if (id === current) continue;
          const w = width(id) + GAP;
          if (w > room) break;
          room -= w;
          shown.add(id);
        }
        next = order.filter((id) => !shown.has(id));
      }
      setHidden((h) => (h.join() === next.join() ? h : next));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(strip);
    ro.observe(mirror);
    return () => ro.disconnect();
  }, [order, current, open, servers]);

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
    // The button that opened a row menu toggles it itself.
    const onDown = (e: MouseEvent) =>
      !ctxRef.current?.contains(e.target as Node) && !(e.target as HTMLElement).closest?.(".split-arrow, .row-more") && close();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    // Scrolling inside the menu itself (its step list) keeps it open.
    const onScroll = (e: Event) => !ctxRef.current?.contains(e.target as Node) && close();
    document.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      document.removeEventListener("scroll", onScroll, true);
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

  /** Opens a menu under a row's button (right-aligned to it), or above it near the bottom of the window. */
  const openMenuAt = (e: React.MouseEvent<HTMLElement>, s: RemoteServer, kind?: "deploy") => {
    e.stopPropagation();
    setMenu(false);
    if (ctx && ctx.server.id === s.id && ctx.kind === kind) return setCtx(null);
    const r = e.currentTarget.getBoundingClientRect();
    const w = kind ? 290 : 220;
    const h = kind ? Math.min(360, 150 + s.deploySteps.length * 34) : 190;
    const below = r.bottom + 6 + h < window.innerHeight;
    setCtx({ x: Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)), y: below ? r.bottom + 6 : Math.max(8, r.top - 6 - h), server: s, kind });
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

  const dep = ctx?.kind === "deploy" ? deploys[ctx.server.id] : undefined;
  const deployMenu = ctx?.kind === "deploy" && (
    <div ref={ctxRef} className="ctx-menu deploy-menu" role="menu" style={{ left: ctx.x, top: ctx.y }} onContextMenu={(e) => e.preventDefault()}>
      <div className={`ctx-title env-${ctx.server.color}`}>
        <Rocket size={13} />
        Deploy {ctx.server.label}
      </div>
      {dep?.state === "running" ? (
        <button role="menuitem" autoFocus onClick={() => showDeploy(ctx.server.id)}>
          <span className="spinner" /> Show deploy in progress
        </button>
      ) : (
        <>
          <button role="menuitem" autoFocus onClick={() => quickDeploy(ctx.server)}>
            <Rocket size={14} /> Deploy now
            {risky(ctx.server) && <span className="menu-tag">Confirms first</span>}
          </button>
          {(dep?.state === "failed" || dep?.state === "stopped") && dep.step < ctx.server.deploySteps.length && (
            <button role="menuitem" onClick={() => quickDeploy(ctx.server, dep.step)}>
              <Restart size={14} /> Retry from step {dep.step + 1}
            </button>
          )}
        </>
      )}
      {dep?.state !== "running" && ctx.server.deploySteps.length > 1 && (
        <>
          <div className="ctx-sep" />
          <div className="ctx-label">Start from a step</div>
          <div className="deploy-menu-steps">
            {ctx.server.deploySteps.map((cmd, i) => (
              <button key={i} role="menuitem" className="deploy-menu-step" title={cmd} onClick={() => quickDeploy(ctx.server, i)}>
                <span className="deploy-menu-n">{i + 1}</span>
                <code>{cmd}</code>
              </button>
            ))}
          </div>
        </>
      )}
      <div className="ctx-sep" />
      <button role="menuitem" onClick={() => showDeploy(ctx.server.id)}>
        <Logs size={14} /> Open Deploy tab
      </button>
      <button
        role="menuitem"
        onClick={() => {
          setForm({ server: ctx.server });
          setCtx(null);
        }}
      >
        <Pencil size={14} /> Edit deploy steps…
      </button>
    </div>
  );

  const ctxMenu = ctx && !ctx.kind && (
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
      <button
        role="menuitem"
        onClick={() => {
          setCtx(null);
          openRecipes(ctx.server.id);
        }}
      >
        <Steps size={14} /> Run recipe…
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

  const openServers = order.map((id) => servers.find((x) => x.id === id)).filter((s): s is RemoteServer => !!s);
  // One dot: the environment's colour, ringed in green while its terminal is connected.
  const pillBody = (s: RemoteServer) => (
    <>
      <span className={`env-dot ${open[s.id] ? "connected" : ""}`} title={open[s.id] ? "Terminal connected" : undefined} />
      <span className="server-label">{s.label}</span>
      <span className="server-host">{s.host}</span>
    </>
  );

  return (
    <div className="remote">
      {server ? (
      <div className="remote-bar">
        <button className="btn ghost back-servers" onClick={() => setCurrent(null)} title="All servers">
          <ChevronLeft size={15} /> Servers
        </button>
        <div className="servers" role="tablist" aria-label="Open servers" ref={stripRef}>
          {openServers
            .filter((s) => !hidden.includes(s.id))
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
                {pillBody(s)}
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
          {hidden.length > 0 && (
            <div className="server-menu-wrap" ref={moreRef}>
              <button
                className={`server-more ${more ? "on" : ""}`}
                onClick={() => setMore((m) => !m)}
                title={`${hidden.length} more open server${hidden.length === 1 ? "" : "s"}`}
                aria-haspopup="menu"
                aria-expanded={more}
              >
                <span className="server-more-dots">
                  {openServers
                    .filter((s) => hidden.includes(s.id))
                    .slice(0, 3)
                    .map((s) => (
                      <span key={s.id} className={`env-dot env-${s.color}`} />
                    ))}
                </span>
                +{hidden.length}
                <ChevronDown size={13} />
              </button>
              {more && (
                <div className="server-menu" role="menu">
                  <div className="server-menu-title">More open servers</div>
                  {openServers
                    .filter((s) => hidden.includes(s.id))
                    .map((s) => (
                      <div
                        key={s.id}
                        role="menuitem"
                        tabIndex={0}
                        className={`server-menu-item open env-${s.color}`}
                        onClick={() => {
                          setMore(false);
                          setCurrent(s.id);
                        }}
                        onKeyDown={(e) => {
                          if (e.key !== "Enter" && e.key !== " ") return;
                          e.preventDefault();
                          setMore(false);
                          setCurrent(s.id);
                        }}
                        onContextMenu={(e) => openCtx(e, s)}
                      >
                        <span className={`env-dot ${open[s.id] ? "connected" : ""}`} />
                        <span className="server-menu-text">
                          <span className="server-menu-name">{s.label}</span>
                          <span className="server-menu-sub">
                            <span>
                              {s.user}@{s.host}
                              {s.port !== 22 ? `:${s.port}` : ""}
                            </span>
                            {open[s.id] && <span className="server-menu-live">Connected</span>}
                          </span>
                        </span>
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
                </div>
              )}
            </div>
          )}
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
          {/* Invisible copies of every open tab, to measure what fits. */}
          <div className="servers-measure" aria-hidden>
            <div ref={measureRef}>
              {openServers.map((s) => (
                <div key={s.id} data-id={s.id} className={`server-pill env-${s.color} ${s.id === server.id ? "on" : ""}`}>
                  {pillBody(s)}
                  <span className="pill-x">×</span>
                </div>
              ))}
            </div>
          </div>
        </div>
        <button type="button" className="btn small run-recipe" aria-label="Run recipe" title={`Run a recipe on ${server.label}`} onClick={() => openRecipes(server.id)}>
          <Steps size={14} /> <span>Run recipe</span>
        </button>
        <div className="seg small" role="tablist">
          {tabs.map((t) => (
            <button key={t.id} role="tab" title={t.label} aria-label={t.label} aria-selected={view === t.id} className={view === t.id ? "on" : ""} onClick={() => setSub(t.id)}>
              <t.icon size={14} /> <span>{t.label}</span>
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
                      {project && deploys[s.id] && <DeployBadge info={deploys[s.id]} onClick={() => showDeploy(s.id)} />}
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
                    {project &&
                      !wholeServer(s) &&
                      (s.deploySteps.length === 0 ? (
                        <button className="btn ghost" title="Add the commands that put a new version live" onClick={() => setForm({ server: s })}>
                          <Rocket size={14} /> Set up deploy
                        </button>
                      ) : (
                        <div className={`split ${ctx?.kind === "deploy" && ctx.server.id === s.id ? "on" : ""}`}>
                          {deploys[s.id]?.state === "running" ? (
                            <button className="btn split-main" title="Show the deploy in progress" onClick={() => showDeploy(s.id)}>
                              <span className="spinner" /> Deploying…
                            </button>
                          ) : (
                            <button
                              className="btn split-main"
                              title={`Run the ${s.deploySteps.length} deploy step${s.deploySteps.length > 1 ? "s" : ""} on ${s.host}`}
                              onClick={() => quickDeploy(s)}
                            >
                              <Rocket size={14} /> Deploy
                            </button>
                          )}
                          <button
                            className="btn icon split-arrow"
                            aria-label={`More deploy actions for ${s.label}`}
                            title="More deploy actions"
                            aria-haspopup="menu"
                            aria-expanded={ctx?.kind === "deploy" && ctx.server.id === s.id}
                            onClick={(e) => openMenuAt(e, s, "deploy")}
                          >
                            <ChevronDown size={14} />
                          </button>
                        </div>
                      ))}
                    <button className={`btn ${live ? "primary" : ""}`} onClick={() => requestConnect(s.id)}>
                      {live ? "Open" : "Connect"}
                    </button>
                    <button
                      className={`btn icon ghost row-more ${ctx && !ctx.kind && ctx.server.id === s.id ? "on" : ""}`}
                      aria-label={`More for ${s.label}`}
                      title="Edit, colour, disconnect"
                      aria-haspopup="menu"
                      onClick={(e) => openMenuAt(e, s)}
                    >
                      <DotsIcon />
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
              ? "Bauxite connects only when you choose Connect, Deploy or double-click a server. Each server's terminal, files and logs stay open until you disconnect."
              : "Bauxite connects only when you choose Connect or double-click a server. Here you get a terminal, the home folder and the databases; deploys and logs are in each project."}
          </p>
        </div>
      )}

      {servers.map((s) => {
        const opened = seen[s.id] ?? [];
        const here = s.id === server?.id;
        const shown = (t: Sub) => here && view === t;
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
            {opened.includes("database") && (
              <div className="remote-panel" hidden={!shown("database")}>
                <RemoteDatabase project={{ path }} server={s} active={active && shown("database")} onHostKey={onHostKey} />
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
                  autoStart={autoDeploy?.id === s.id ? autoDeploy : null}
                  onAutoStarted={() => setAutoDeploy(null)}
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
      {confirmDeploy && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && setConfirmDeploy(null)}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="qd-title">
            <DialogClose onClose={() => setConfirmDeploy(null)} />
            <div className={`dialog-icon env-${confirmDeploy.server.color}`}>
              <Rocket size={20} />
            </div>
            <h2 id="qd-title">Deploy to {confirmDeploy.server.label}?</h2>
            <p className="muted">
              Runs{" "}
              {confirmDeploy.from === 0
                ? `all ${confirmDeploy.server.deploySteps.length} steps`
                : `steps ${confirmDeploy.from + 1}–${confirmDeploy.server.deploySteps.length}`}{" "}
              on <strong>{confirmDeploy.server.host}</strong> in {confirmDeploy.server.remotePath}. The Deploy tab opens so you can follow it.
            </p>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setConfirmDeploy(null)}>
                Cancel
              </button>
              <button
                className="btn primary"
                autoFocus
                onClick={() => {
                  const { server: s, from } = confirmDeploy;
                  setConfirmDeploy(null);
                  runDeploy(s.id, from);
                }}
              >
                Deploy
              </button>
            </div>
          </div>
        </div>
      )}
      {ctxMenu}
      {deployMenu}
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

/** A row's latest deploy: running, done, failed or stopped. Opens the Deploy tab. */
function DeployBadge({ info, onClick }: { info: DeployInfo; onClick: () => void }) {
  const at = new Date(info.at).toLocaleString();
  const [cls, body, title] =
    info.state === "running"
      ? ["running", <>Deploying · step {info.step + 1}{info.total ? `/${info.total}` : ""}</>, "Deploy in progress"]
      : info.state === "ok"
      ? ["ok", <><Check size={12} /> Deployed {ago(info.at)}</>, `Deployed ${at}`]
      : info.state === "stopped"
      ? ["stopped", <>Stopped at step {info.step + 1} · {ago(info.at)}</>, `Stopped ${at}`]
      : ["failed", <>× Failed at step {info.step + 1} · {ago(info.at)}</>, `Failed ${at}`];
  return (
    <button type="button" className={`deploy-badge ${cls}`} title={`${title}. Open the Deploy tab.`} onClick={onClick}>
      {info.state === "running" && <span className="spinner" />}
      {body}
    </button>
  );
}

function DotsIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <circle cx="5" cy="12" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="19" cy="12" r="1.7" />
    </svg>
  );
}

function SortIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M7 4v16M3 8l4-4 4 4M17 20V4M13 16l4 4 4-4" />
    </svg>
  );
}
