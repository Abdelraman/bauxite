import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, Entry, errorText, InstallLine, MachineReport, Status } from "./api";
import { Check, ChevronLeft, Refresh } from "./icons";
import { useRefresh } from "./useRefresh";
import PasswordField, { DEFAULT_DB_PASSWORD, validPassword } from "./PasswordField";

const ORDER: Status[] = ["suggested", "installed", "optional"];
const TITLES: Record<Status, string> = {
  suggested: "Suggested for this machine",
  installed: "Installed",
  optional: "Optional",
};

type Run = { item: string; name: string; lines: string[]; state: "running" | "done" | "failed"; error?: string };

export default function MachineDetail({
  name,
  projectsDir,
  onBack,
}: {
  name: string;
  projectsDir: string | null;
  onBack: () => void;
}) {
  const [report, setReport] = useState<MachineReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [run, setRun] = useState<Run | null>(null);
  const logRef = useRef<HTMLPreElement>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setReport(await api.probe(name));
    } catch (e) {
      setError(errorText(e));
    }
  }, [name]);

  useEffect(() => {
    load();
  }, [load]);
  const [refreshing, refresh] = useRefresh(load);

  useEffect(() => {
    const un = listen<InstallLine>("install-log", ({ payload }) => {
      if (payload.machine !== name) return;
      setRun((r) => (r && r.item === payload.item ? { ...r, lines: [...r.lines, payload.line] } : r));
    });
    return () => {
      un.then((f) => f());
    };
  }, [name]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [run?.lines.length]);

  const install = async (entry: Entry, version: string | null, password: string | null) => {
    const label = version ? `${entry.name} ${version}` : entry.name;
    setRun({ item: entry.id, name: label, lines: [], state: "running" });
    try {
      await api.install(name, entry.id, version, password);
      setRun((r) => r && { ...r, state: "done" });
    } catch (e) {
      setRun((r) => r && { ...r, state: "failed", error: errorText(e) });
    }
    await load();
  };

  const busy = run?.state === "running";
  const p = report?.probe;
  const installedCount = report?.entries.filter((e) => e.status === "installed").length ?? 0;

  return (
    <section>
      <button className="back" onClick={onBack} disabled={busy}>
        <ChevronLeft /> Machines
      </button>
      <header className="page-head">
        <div>
          <h1>{name}</h1>
          <p className="lead">
            {p
              ? `${p.os[0]?.toUpperCase() ?? ""}${p.os.slice(1)} ${p.codename}. ${installedCount} of ${report!.entries.length} tools installed${p.phpDefault ? `, PHP ${p.phpDefault} by default` : ""}.`
              : `Checking what's installed in ${name}…`}
          </p>
        </div>
        <div className="actions">
          <button
            className={`btn ${refreshing ? "spinning" : ""}`}
            aria-busy={refreshing}
            onClick={refresh}
            disabled={busy || refreshing}
          >
            <Refresh /> {refreshing ? "Checking…" : "Check again"}
          </button>
        </div>
      </header>

      {error && <div className="banner error">{error}</div>}
      {report && !report.probe.supported && (
        <div className="banner error">
          Bauxite can install tools on Ubuntu and Debian machines for now. This machine runs{" "}
          {report.probe.os || "an unknown system"}.
        </div>
      )}
      {report && !report.usedProjects && (
        <div className="banner">Choose a projects folder under Projects to get suggestions based on your code.</div>
      )}

      {run && (
        <div className={`run ${run.state}`}>
          <div className="run-head">
            <span className="run-title">
              {run.state === "running" && <span className="spinner" />}
              {run.state === "done" && <Check />}
              {run.state === "running" ? `Installing ${run.name}` : run.state === "done" ? `Installed ${run.name}` : `Couldn't install ${run.name}`}
            </span>
            {!busy && (
              <button className="btn ghost" onClick={() => setRun(null)}>
                Close
              </button>
            )}
          </div>
          {run.error && <div className="run-error">{run.error}</div>}
          <pre className="terminal" ref={logRef}>
            {run.lines.join("\n") || "Connecting to the machine…"}
          </pre>
        </div>
      )}

      <div className={refreshing ? "busy-dim" : ""}>
      {report &&
        ORDER.map((status) => {
          const items = report.entries.filter((e) => e.status === status);
          if (!items.length) return null;
          return (
            <div key={status} className={`group g-${status}`}>
              <h3 className="list-title">
                {TITLES[status]} <span className="count">{items.length}</span>
              </h3>
              <div className="list">
                {items.map((e) => (
                  <ItemRow
                    key={e.id}
                    entry={e}
                    projectsDir={projectsDir}
                    disabled={busy || !report.probe.supported}
                    onInstall={(v, pw) => install(e, v, pw)}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ItemRow({
  entry,
  disabled,
  onInstall,
}: {
  entry: Entry;
  projectsDir: string | null;
  disabled: boolean;
  onInstall: (version: string | null, password: string | null) => void;
}) {
  const [version, setVersion] = useState(entry.defaultVersion ?? "");
  const [password, setPassword] = useState(DEFAULT_DB_PASSWORD);
  useEffect(() => setVersion(entry.defaultVersion ?? ""), [entry.defaultVersion]);

  const installed = entry.status === "installed";
  // PHP versions live side by side; offer to add another.
  const canAddVersion = installed && entry.id === "php" && entry.versions.length > 0;
  const blocked = entry.missingNeeds.length > 0 && !installed;

  return (
    <div className="row item">
      <span className={`mark m-${entry.status}`}>{installed ? <Check size={14} /> : null}</span>
      <div className="row-main">
        <div className="row-title">
          {entry.name}
          {entry.version && <span className="ver">{entry.version}</span>}
        </div>
        <div className="row-sub">{entry.description}</div>
        {entry.reason && <div className="why">{entry.reason}.</div>}
        {blocked && <div className="why muted">Install {entry.missingNeeds.join(", ")} first.</div>}
      </div>
      {(!installed || canAddVersion) && (
        <div className="actions">
          {entry.versioned && entry.versions.length > 0 && (
            <select value={version} onChange={(e) => setVersion(e.target.value)} disabled={disabled}>
              {entry.versions.map((v) => (
                <option key={v} value={v}>
                  {entry.id === "node" ? `Node ${v}` : `PHP ${v}`}
                </option>
              ))}
            </select>
          )}
          {entry.asksPassword && <PasswordField value={password} onChange={setPassword} disabled={disabled} />}
          <button
            className={`btn ${entry.status === "suggested" ? "primary" : ""}`}
            disabled={disabled || blocked || (entry.versioned && !version) || (entry.asksPassword && !validPassword(password))}
            onClick={() => onInstall(entry.versioned ? version : null, entry.asksPassword ? password : null)}
          >
            {canAddVersion ? "Add version" : "Install"}
          </button>
        </div>
      )}
    </div>
  );
}
