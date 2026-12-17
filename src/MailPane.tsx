import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, errorText, InstallLine, MailAddress, MailEnv, MailList, MailMessage, MAILPIT_DOWN, Project } from "./api";
import { External, Mail, Paperclip, Play, Plus, Refresh, Search, Trash } from "./icons";
import { useRefresh } from "./useRefresh";

type Scope = "project" | "all";
type View = "html" | "text" | "headers";

const who = (a: MailAddress | null | undefined) => (a ? a.Name || a.Address : "Unknown sender");
const list = (xs: MailAddress[] | null | undefined) => (xs ?? []).map((a) => (a.Name ? `${a.Name} <${a.Address}>` : a.Address)).join(", ");

function when(iso: string) {
  const d = new Date(iso);
  if (isNaN(+d)) return "";
  const now = new Date();
  const secs = (now.getTime() - d.getTime()) / 1000;
  if (secs < 60) return "now";
  if (secs < 3600) return `${Math.floor(secs / 60)} min`;
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

const size = (b: number) => (b < 1024 ? `${b} B` : b < 1 << 20 ? `${Math.round(b / 1024)} KB` : `${(b / (1 << 20)).toFixed(1)} MB`);

/** A soft hue per sender, so the same sender always gets the same initial colour. */
const hue = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);

function Initial({ a }: { a: MailAddress | null | undefined }) {
  const name = who(a);
  return (
    <span className="mail-initial" style={{ "--h": hue(a?.Address ?? name) } as React.CSSProperties}>
      {name.trim()[0]?.toUpperCase() ?? "?"}
    </span>
  );
}

export default function MailPane({
  machine,
  project,
  active,
  onUnread,
}: {
  machine: string;
  project: Project;
  active: boolean;
  onUnread: (n: number) => void;
}) {
  const [env, setEnv] = useState<MailEnv | null>(null);
  const [scope, setScope] = useState<Scope | null>(null);
  const [box, setBox] = useState<MailList | null>(null);
  const [allCount, setAllCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [down, setDown] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    api.mailEnv(project.path).then(
      (e) => {
        setEnv(e);
        // Untagged projects see all mail until their .env sends it to Mailpit.
        setScope((s) => s ?? (e.ready ? "project" : "all"));
      },
      () => setScope((s) => s ?? "all"),
    );
  }, [project.path]);

  const tag = env?.tag ?? null;
  const load = useCallback(async () => {
    if (!scope) return;
    try {
      const [mine, all] = await Promise.all([
        tag ? api.mailList(machine, tag) : Promise.resolve(null),
        api.mailList(machine, null),
      ]);
      setBox(scope === "project" && mine ? mine : all);
      setAllCount(all.messages_count ?? all.total);
      onUnread(mine ? mine.messages.filter((m) => !m.Read).length : 0);
      setDown(false);
      setError(null);
    } catch (e) {
      const t = errorText(e);
      if (t.includes(MAILPIT_DOWN)) setDown(true);
      else setError(t);
      setBox(null);
    }
  }, [machine, scope, tag, onUnread]);

  useEffect(() => {
    load();
  }, [load]);
  // New mail shows up by itself while the tab is open.
  useEffect(() => {
    if (!active || down) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [active, down, load]);
  const [refreshing, refresh] = useRefresh(load);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = box?.messages ?? [];
    if (!q) return all;
    return all.filter((m) =>
      [m.Subject, m.Snippet, m.From?.Name, m.From?.Address, ...(m.To ?? []).map((a) => `${a.Name} ${a.Address}`)]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [box, query]);

  // Keep a message selected: the first one, until someone picks.
  useEffect(() => {
    if (!box) return;
    if (!selected || !box.messages.some((m) => m.ID === selected)) setSelected(box.messages[0]?.ID ?? null);
  }, [box, selected]);

  const useMailpit = async () => {
    setBusy("env");
    setError(null);
    try {
      const e = await api.mailUseMailpit(project.path);
      setEnv(e);
      setScope("project");
      setNotice(
        "Updated .env. If the app caches its config, run php artisan config:clear; restart running queue workers so they pick it up.",
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (ids: string[]) => {
    setBusy(ids.length ? `del:${ids[0]}` : "clear");
    try {
      await api.mailDelete(machine, ids, ids.length ? null : scope === "project" ? tag : null);
      if (ids.includes(selected ?? "")) {
        const i = shown.findIndex((m) => m.ID === selected);
        setSelected(shown[i + 1]?.ID ?? shown[i - 1]?.ID ?? null);
      }
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
      setConfirmClear(false);
    }
  };

  if (down) return <MailpitDown machine={machine} onUp={() => { setDown(false); load(); }} />;

  const total = box?.messages.length ?? 0;

  return (
    <div className="mail">
      {env && env.hasEnv && !env.ready && (
        <div className="mail-setup">
          <span className="mail-setup-icon">
            <Mail size={18} />
          </span>
          <div className="mail-setup-text">
            <b>Send {project.name}'s mail here</b>
            <p className="hint">
              Its <code>.env</code> uses <code>MAIL_MAILER={env.mailer ?? "unset"}</code>
              {env.host ? (
                <>
                  {" "}
                  with <code>MAIL_HOST={env.host}</code>
                </>
              ) : null}
              . Bauxite can point it at Mailpit and tag its mail <code>{env.tag}</code>, so this tab shows only {project.name}'s
              mail.
            </p>
          </div>
          <button className="btn primary" disabled={busy === "env"} onClick={useMailpit}>
            {busy === "env" ? "Updating .env…" : "Use Mailpit in .env"}
          </button>
        </div>
      )}
      {env && !env.hasEnv && (
        <div className="banner">
          {project.name} has no <code>.env</code>. Mail sent to <code>127.0.0.1:1025</code> with the username <code>{env.tag}</code>{" "}
          shows up under This project.
        </div>
      )}
      {notice && (
        <div className="banner mail-notice">
          {notice}
          <button className="btn ghost" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      )}
      {error && <div className="banner error">{error}</div>}

      <div className="inbox">
        <div className="inbox-list">
          <div className="inbox-tools">
            <div className="seg mini" role="tablist">
              <button role="tab" aria-selected={scope === "project"} className={scope === "project" ? "on" : ""} onClick={() => setScope("project")}>
                {project.name}
              </button>
              <button role="tab" aria-selected={scope === "all"} className={scope === "all" ? "on" : ""} onClick={() => setScope("all")}>
                All mail {allCount != null && <span className="count">{allCount}</span>}
              </button>
            </div>
            <span className="spacer" />
            <button className={`btn ghost icon ${refreshing ? "spinning" : ""}`} title="Refresh" disabled={refreshing} onClick={refresh}>
              <Refresh />
            </button>
          </div>
          <label className="inbox-search">
            <Search size={14} />
            <input placeholder="Search subject, sender or recipient" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <div className="inbox-items" role="listbox" aria-label="Messages">
            {!box ? (
              <p className="inbox-empty muted">Opening the inbox…</p>
            ) : shown.length === 0 ? (
              <div className="inbox-empty">
                <Mail size={22} />
                <b>{query ? "No mail matches" : "No mail yet"}</b>
                <p className="hint">
                  {query
                    ? "Try another word."
                    : scope === "project"
                      ? `Mail ${project.name} sends lands here as soon as it's sent.`
                      : "Mail sent to Mailpit lands here as soon as it's sent."}
                </p>
              </div>
            ) : (
              shown.map((m) => (
                <button
                  key={m.ID}
                  role="option"
                  aria-selected={selected === m.ID}
                  className={`mail-item ${selected === m.ID ? "sel" : ""} ${m.Read ? "" : "unread"}`}
                  onClick={() => setSelected(m.ID)}
                >
                  <span className="mail-item-top">
                    <span className="mail-from">{who(m.From)}</span>
                    <span className="mail-when">{when(m.Created)}</span>
                  </span>
                  <span className="mail-subject">
                    {m.Subject || "(no subject)"}
                    {m.Attachments > 0 && <Paperclip size={13} />}
                  </span>
                  <span className="mail-snippet">{m.Snippet || "No text"}</span>
                  {scope === "all" && m.Tags?.length ? (
                    <span className="mail-tags">
                      {m.Tags.map((t) => (
                        <span key={t} className={`mail-tag ${t === tag ? "mine" : ""}`}>
                          {t}
                        </span>
                      ))}
                    </span>
                  ) : null}
                </button>
              ))
            )}
          </div>
          {total > 0 && (
            <div className="inbox-foot">
              {confirmClear ? (
                <>
                  <span className="hint">Delete {total} {total === 1 ? "message" : "messages"}?</span>
                  <span className="spacer" />
                  <button className="btn ghost" onClick={() => setConfirmClear(false)}>
                    Cancel
                  </button>
                  <button className="btn danger" disabled={busy === "clear"} onClick={() => remove([])}>
                    {busy === "clear" ? "Deleting…" : "Delete"}
                  </button>
                </>
              ) : (
                <>
                  <span className="hint">
                    {total} {total === 1 ? "message" : "messages"}
                    {box && box.unread > 0 && scope === "all" ? `, ${box.unread} unread` : ""}
                  </span>
                  <span className="spacer" />
                  <button className="btn ghost del" onClick={() => setConfirmClear(true)}>
                    <Trash size={14} /> {scope === "project" ? `Delete ${project.name}'s mail` : "Delete all"}
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        <div className="inbox-reader">
          {selected ? (
            <Reader key={selected} machine={machine} id={selected} deleting={busy === `del:${selected}`} onDelete={() => remove([selected])} onRead={load} />
          ) : (
            <div className="reader-empty">
              <Mail size={30} />
              <p className="muted">{total ? "Pick a message to read it." : "Nothing to read yet."}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Reader({
  machine,
  id,
  deleting,
  onDelete,
  onRead,
}: {
  machine: string;
  id: string;
  deleting: boolean;
  onDelete: () => void;
  onRead: () => void;
}) {
  const [msg, setMsg] = useState<MailMessage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<View>("html");
  const [headers, setHeaders] = useState<Record<string, string[]> | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    api.mailMessage(machine, id).then(
      (m) => {
        setMsg(m);
        if (!m.HTML) setView("text");
        onRead();
      },
      (e) => setError(errorText(e)),
    );
    // Only when the message changes; onRead refreshes the list's unread state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machine, id]);

  useEffect(() => {
    if (view === "headers" && !headers) api.mailHeaders(machine, id).then(setHeaders, (e) => setError(errorText(e)));
  }, [view, headers, machine, id]);

  // The mail's HTML runs no scripts (sandboxed); links open in the browser and
  // the frame grows to fit, so the reader scrolls as one page.
  const onFrameLoad = () => {
    const doc = frame.current?.contentDocument;
    if (!doc) return;
    const fit = () => frame.current && (frame.current.style.height = `${doc.documentElement.scrollHeight}px`);
    fit();
    new ResizeObserver(fit).observe(doc.body);
    doc.addEventListener("click", (e) => {
      const a = (e.target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a) return;
      e.preventDefault();
      if (/^(https?|mailto):/i.test(a.href)) openUrl(a.href);
    });
  };

  if (error) return <div className="banner error reader-error">{error}</div>;
  if (!msg) return <p className="muted reader-loading">Opening…</p>;

  const html = `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>html,body{margin:0}body{padding:24px;font:14px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;color:#1b1b18;background:#fff;overflow:hidden}img{max-width:100%;height:auto}</style></head><body>${msg.HTML}</body></html>`;

  return (
    <article className="reader">
      <header className="reader-head">
        <h2>{msg.Subject || "(no subject)"}</h2>
        <div className="reader-from">
          <Initial a={msg.From} />
          <div className="reader-who">
            <div>
              <b>{who(msg.From)}</b>
              {msg.From?.Name && <span className="muted"> {msg.From.Address}</span>}
            </div>
            <div className="hint">
              To {list(msg.To) || "nobody"}
              {msg.Cc?.length ? <>, cc {list(msg.Cc)}</> : null}
            </div>
          </div>
          <div className="reader-meta">
            <span className="hint">{new Date(msg.Date).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</span>
            <button className="btn ghost icon del" title="Delete this message" disabled={deleting} onClick={onDelete}>
              <Trash />
            </button>
          </div>
        </div>
        <div className="reader-bar">
          <div className="seg mini" role="tablist">
            <button className={view === "html" ? "on" : ""} disabled={!msg.HTML} onClick={() => setView("html")}>
              HTML
            </button>
            <button className={view === "text" ? "on" : ""} onClick={() => setView("text")}>
              Text
            </button>
            <button className={view === "headers" ? "on" : ""} onClick={() => setView("headers")}>
              Headers
            </button>
          </div>
          <span className="spacer" />
          <span className="hint">{size(msg.Size)}</span>
          <button className="btn ghost" onClick={() => openUrl(`http://localhost:8025/view/${msg.ID}`)}>
            <External size={14} /> Open in Mailpit
          </button>
        </div>
      </header>

      {msg.Attachments && msg.Attachments.length > 0 && (
        <div className="reader-files">
          {msg.Attachments.map((a) => (
            <button
              key={a.PartID}
              className="file"
              title="Open in the browser"
              onClick={() => openUrl(`http://localhost:8025/api/v1/message/${msg.ID}/part/${a.PartID}`)}
            >
              <Paperclip size={14} />
              <span className="file-name">{a.FileName || "attachment"}</span>
              <span className="hint">{size(a.Size)}</span>
            </button>
          ))}
        </div>
      )}

      <div className="reader-body">
        {view === "html" && msg.HTML ? (
          <div className="sheet">
            <iframe ref={frame} title={msg.Subject} sandbox="allow-same-origin" srcDoc={html} onLoad={onFrameLoad} />
          </div>
        ) : view === "headers" ? (
          <dl className="headers">
            {!headers ? (
              <p className="muted">Loading headers…</p>
            ) : (
              Object.entries(headers).map(([k, vs]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{vs.join("\n")}</dd>
                </div>
              ))
            )}
          </dl>
        ) : (
          <pre className="mail-text">{msg.Text || "This message has no text part."}</pre>
        )}
      </div>
    </article>
  );
}

/** Mailpit isn't answering: start it, or install it first. */
function MailpitDown({ machine, onUp }: { machine: string; onUp: () => void }) {
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.services(machine).then(
      (l) => setInstalled(l.some((s) => s.id === "mailpit")),
      () => setInstalled(false),
    );
  }, [machine]);

  useEffect(() => {
    const un = listen<InstallLine>("install-log", ({ payload }) => {
      if (payload.machine === machine && payload.item === "mailpit") setLine(payload.line);
    });
    return () => {
      un.then((f) => f());
    };
  }, [machine]);

  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      if (installed) await api.serviceAction(machine, "mailpit", "start");
      else await api.install(machine, "mailpit", null);
      onUp();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="empty mail-down">
      <span className="mail-setup-icon big">
        <Mail size={26} />
      </span>
      <h2>{installed === false ? "Catch your app's mail" : "Mailpit is stopped"}</h2>
      <p className="muted">
        {installed === false
          ? `Mailpit runs in ${machine} and keeps every mail your projects send, so you can read it here instead of in a real inbox.`
          : `Start it to read the mail your projects send. It runs in ${machine}.`}
      </p>
      {busy && line && <p className="work-line">{line}</p>}
      {error && <div className="banner error">{error}</div>}
      <button className="btn primary" disabled={busy || installed === null} onClick={go}>
        {installed === false ? <Plus size={14} /> : <Play size={14} />}
        {busy ? (installed ? "Starting Mailpit…" : "Installing Mailpit…") : installed === false ? "Install Mailpit" : "Start Mailpit"}
      </button>
    </div>
  );
}
