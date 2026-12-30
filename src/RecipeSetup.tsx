import { useEffect, useId, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { errorText } from "./api";
import AppPicker from "./AppPicker";
import DialogClose from "./DialogClose";
import { Check, ChevronDown, ChevronLeft, Close, CodeIcon, Copy, FileIcon, Play, Plus, Restart, Trash, Wand } from "./icons";
import { FileRow, Preflight, Recipe, recipeApi, RecipeOption, RecipeRun, RecipeStep, RecipeValue, RecipeValues, sudoAsk } from "./recipeApi";
import {
  asText, choiceLabel, dangers, Draft, effective, fill, generatePassword, isComputed, isSaved, missing, numbers, removesName, restore, sections, supports, visible, whenMet,
} from "./recipeForm";
import { osShort, remoteApi, risky, ServerUse, unknownHostKey } from "./remoteApi";

/** Brings a setting into view and puts the cursor in it. */
function showOption(key: string) {
  const el = document.getElementById(`rcp-opt-${key}`);
  el?.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  el?.querySelector<HTMLElement>("input, select, textarea, button:not(.rcp-help-btn)")?.focus({ preventScroll: true });
}

/** Tints settings for a moment, to point them out. */
function flashOptions(keys: string[]) {
  const tint = "color-mix(in srgb, var(--red) 11%, var(--paper))";
  const on = { backgroundColor: tint, boxShadow: `0 0 0 8px ${tint}`, borderRadius: "4px" };
  for (const key of keys) {
    document
      .getElementById(`rcp-opt-${key}`)
      ?.animate([on, { ...on, offset: 0.55 }, { backgroundColor: "transparent", boxShadow: "0 0 0 8px transparent", borderRadius: "4px" }], { duration: 1800, easing: "ease-out" });
  }
}

/** A recipe's settings beside the steps they lead to: change one and the plan changes with it. */
export default function RecipeSetup({
  recipe,
  servers,
  serverId,
  onServer,
  draft,
  onDraft,
  resume,
  onBack,
  onStarted,
}: {
  recipe: Recipe;
  servers: ServerUse[];
  serverId: string | null;
  onServer: (id: string | null) => void;
  draft: Draft | null;
  onDraft: (d: Draft) => void;
  /** Editing the settings of a run that failed: carries on from its failed step. */
  resume: { run: RecipeRun; from: number } | null;
  onBack: () => void;
  onStarted: (runId: string) => void;
}) {
  const server = servers.find((s) => s.id === serverId) ?? null;
  const [error, setError] = useState<string | null>(null);
  const [script, setScript] = useState<RecipeStep | null>(null);
  const [review, setReview] = useState(false);
  // Shown once the user tried to go on, so an untouched form isn't full of complaints.
  const [nagging, setNagging] = useState(false);

  const mine = draft?.recipeId === recipe.id && draft.serverId === (serverId ?? "") ? draft : null;
  const latest = useRef(draft);
  latest.current = draft;

  // A server's last settings and remembered secrets fill the form; what was typed with no server picked stays.
  useEffect(() => {
    let live = true;
    const d = latest.current;
    if (d?.recipeId === recipe.id && d.serverId === (serverId ?? "")) {
      // back from a run: it may have saved secrets since
      if (serverId) recipeApi.form(serverId, recipe.id).then((f) => live && latest.current && onDraft({ ...latest.current, saved: f.saved })).catch(() => {});
      return () => void (live = false);
    }
    const typed = d?.recipeId === recipe.id && d.serverId === "" ? d : null;
    if (!serverId) {
      onDraft({ recipeId: recipe.id, serverId: "", values: {}, edited: [], saved: [] });
      return;
    }
    recipeApi
      .form(serverId, recipe.id)
      .then((f) => {
        if (!live) return;
        // the app a finished run deleted isn't there to delete again; a retry carries on with its own
        const last = restore(recipe, recipe.removes ? (resume?.run.values ?? null) : f.values);
        onDraft({
          recipeId: recipe.id,
          serverId,
          values: { ...last.values, ...typed?.values },
          edited: [...new Set([...last.edited, ...(typed?.edited ?? [])])],
          saved: f.saved,
        });
      })
      .catch((e) => live && setError(errorText(e)));
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recipe.id, serverId]);

  const values = useMemo(() => effective(recipe, mine ?? { values: {}, edited: [] }), [recipe, mine]);
  const saved = mine?.saved ?? [];
  const groups = sections(recipe, values);
  const lacking = missing(recipe, values, saved);
  // Changed settings can turn on a step the failed run had passed over: go back to it.
  const passed = resume ? recipe.steps.findIndex((s, i) => i < resume.from && resume.run.steps[i]?.state === "skipped" && whenMet(s.when, values)) : -1;
  const from = passed >= 0 ? passed : (resume?.from ?? 0);
  const isOff = recipe.steps.map((s, i) => (i < from ? resume?.run.steps[i]?.state === "skipped" : !whenMet(s.when, values)));
  const nums = numbers(isOff);
  const count = recipe.steps.filter((s, i) => i >= from && whenMet(s.when, values)).length;
  const unsupported = server ? supports(recipe, server.os) === false : false;

  const set = (o: RecipeOption, v: RecipeValue | undefined) => {
    if (!mine) return;
    const next: RecipeValues = { ...mine.values };
    if (v === undefined) delete next[o.key];
    else next[o.key] = v;
    // emptying a computed field hands it back to the recipe
    const edited = isComputed(o) ? [...mine.edited.filter((k) => k !== o.key), ...(v ? [o.key] : [])] : mine.edited;
    onDraft({ ...mine, values: next, edited });
  };

  // The picker answers after a while: what was changed since must stay.
  const pick = (picked: RecipeValues) => {
    const d = latest.current;
    if (d?.recipeId === recipe.id && d.serverId === (serverId ?? "")) onDraft({ ...d, values: { ...d.values, ...picked } });
  };

  const go = () => {
    if (lacking.length > 0) {
      setNagging(true);
      showOption(lacking[0].key);
      return;
    }
    setReview(true);
  };

  return (
    <>
      <button type="button" className="back" onClick={onBack}>
        <ChevronLeft size={16} /> {resume ? "Back to the run" : "Recipes"}
      </button>
      <header className="rcp-head">
        <h1>{recipe.name}</h1>
        <p className="lead">{recipe.description}</p>
      </header>
      {error && <div className="banner error">{error}</div>}

      <div className="rcp-cols">
        <div className="rcp-form">
          {groups.length > 3 && (
            <nav className="rcp-jump" aria-label="Sections">
              {groups.map((g) => (
                <button
                  key={g.name}
                  type="button"
                  className={nagging && g.options.some((o) => lacking.includes(o)) ? "bad" : ""}
                  onClick={() => document.getElementById(`rcp-sec-${g.name}`)?.scrollIntoView({ block: "start", behavior: "smooth" })}
                >
                  {g.name}
                </button>
              ))}
            </nav>
          )}
          {recipe.removes && (
            <AppPicker key={serverId} recipe={recipe} server={mine ? server : null} values={values} fixed={!!resume} bad={nagging && lacking.some((o) => o.hidden)} onPick={pick} />
          )}
          {groups.map((g) => (
            <section key={g.name} id={`rcp-sec-${g.name}`} className="rcp-sec">
              <h2>{g.name}</h2>
              {g.options.map((o) => (
                <Field
                  key={o.key}
                  option={o}
                  value={values[o.key]}
                  saved={isSaved(o, values, saved)}
                  auto={isComputed(o) && !mine?.edited.includes(o.key)}
                  bad={nagging && lacking.includes(o)}
                  danger={dangers(recipe, values).includes(o)}
                  onChange={(v) => set(o, v)}
                />
              ))}
            </section>
          ))}
        </div>

        <aside className="rcp-plan">
          <label className={`rcp-server ${server ? `env-${server.color}` : ""}`}>
            Server
            <span className="rcp-server-pick rcp-select">
              {server && <span className="env-dot" />}
              <select value={serverId ?? ""} onChange={(e) => onServer(e.target.value || null)} disabled={!!resume}>
                <option value="">Choose a server…</option>
                {servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label} ({s.user}@{s.host})
                  </option>
                ))}
              </select>
              <ChevronDown size={14} />
            </span>
          </label>
          {server?.os && (
            <p className={`rcp-server-sub ${unsupported ? "bad" : ""}`}>
              Runs {osShort(server.os)}
              {unsupported && ". This recipe needs Ubuntu or Debian."}
            </p>
          )}
          {servers.length === 0 && <p className="rcp-server-sub">Add a server on the Servers page first.</p>}

          <div className="rcp-plan-head">
            <h2>What will run</h2>
            <span className="muted">
              {count} step{count === 1 ? "" : "s"}
            </span>
          </div>
          <ol className="steps rcp-steps">
            {recipe.steps.map((s, i) => {
              const off = isOff[i];
              const done = i < from && !off;
              const shown = s.options.filter((k) => recipe.options.some((o) => o.key === k && whenMet(o.when, values)));
              return (
                <li key={s.id} className={`step ${done ? "ok" : off ? "off" : ""}`}>
                  <span className="step-mark">{done ? <Check size={12} /> : nums[i]}</span>
                  {shown.length > 0 ? (
                    <button
                      type="button"
                      className="rcp-step-go"
                      title={off ? "Turned off. Go to its settings" : "Go to its settings"}
                      onClick={() => {
                        showOption(shown[0]);
                        flashOptions(shown);
                      }}
                    >
                      {s.title}
                    </button>
                  ) : (
                    <span className="rcp-step-title" title="Nothing to set for this step">
                      {s.title}
                    </span>
                  )}
                  <button type="button" className="rcp-step-script" title="Read this step's script" aria-label={`Read the script of “${s.title}”`} onClick={() => setScript(s)}>
                    <CodeIcon size={14} />
                  </button>
                </li>
              );
            })}
          </ol>
          <button type="button" className={`btn ${recipe.removes ? "danger" : "primary"} rcp-go`} disabled={!server || !mine || unsupported} onClick={go}>
            {resume ? <Restart size={14} /> : recipe.removes ? <Trash size={14} /> : <Play size={14} />}
            {resume ? `Retry from step ${nums[from] ?? from + 1}` : recipe.removes ? "Review and delete" : "Review and run"}
          </button>
          {nagging && lacking.length > 0 && (
            <p className="rcp-lacking" role="alert">
              Fill in: {lacking.map((o) => o.label).join(", ")}
            </p>
          )}
        </aside>
      </div>

      {script && <ScriptDialog recipe={recipe} step={script} onClose={() => setScript(null)} />}
      {review && server && mine && (
        <ReviewDialog
          recipe={recipe}
          server={server}
          values={values}
          draft={mine}
          previous={resume?.run.id ?? null}
          from={from}
          fromNumber={nums[from] ?? from + 1}
          onClose={() => setReview(false)}
          onStarted={onStarted}
        />
      )}
    </>
  );
}

function Field({
  option: o,
  value,
  saved,
  auto,
  bad,
  danger,
  onChange,
}: {
  option: RecipeOption;
  value: RecipeValue | undefined;
  saved: boolean;
  /** Worked out from other settings. */
  auto: boolean;
  bad: boolean;
  danger: boolean;
  onChange: (v: RecipeValue | undefined) => void;
}) {
  const [help, setHelp] = useState(false);
  const id = useId();
  const text = asText(value);
  const helpBtn = o.help && (
    <button type="button" className="rcp-help-btn" aria-expanded={help} aria-label={`About ${o.label}`} title="What is this?" onClick={() => setHelp((h) => !h)}>
      ?
    </button>
  );
  const helpText = o.help && help && <p className="rcp-help">{o.help}</p>;

  if (o.type === "toggle") {
    return (
      <div id={`rcp-opt-${o.key}`} className={`rcp-toggle ${danger ? "danger" : ""}`}>
        <div className="rcp-toggle-row">
          <label htmlFor={id}>{o.label}</label>
          {helpBtn}
          <span className="spacer" />
          <span className="switch big">
            <input id={id} type="checkbox" role="switch" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
            <label htmlFor={id} className="switch-track" aria-hidden />
          </span>
        </div>
        {helpText}
        {danger && <p className="rcp-danger">Deletes everything in the database before importing.</p>}
      </div>
    );
  }

  let control;
  switch (o.type) {
    case "text":
      control = <input id={id} type="text" value={text} spellCheck={false} autoComplete="off" autoCapitalize="off" onChange={(e) => onChange(e.target.value)} />;
      break;
    case "textarea":
      control = (
        <textarea id={id} value={text} spellCheck={false} rows={Math.min(16, Math.max(4, text.split("\n").length + 1))} onChange={(e) => onChange(e.target.value)} />
      );
      break;
    case "secret":
      control = <Secret id={id} option={o} value={typeof value === "string" ? value : undefined} saved={saved} onChange={onChange} />;
      break;
    case "select":
      control =
        o.choices.length <= 4 && o.choices.every((c) => c.length <= 12) ? (
          <div className="seg rcp-seg" role="radiogroup" aria-label={o.label}>
            {o.choices.map((c) => (
              <button key={c} type="button" role="radio" aria-checked={text === c} className={text === c ? "on" : ""} onClick={() => onChange(c)}>
                {choiceLabel(c)}
              </button>
            ))}
          </div>
        ) : (
          <span className="rcp-select">
            <select id={id} value={text} onChange={(e) => onChange(e.target.value)}>
              {o.choices.map((c) => (
                <option key={c} value={c}>
                  {choiceLabel(c)}
                </option>
              ))}
            </select>
            <ChevronDown size={14} />
          </span>
        );
      break;
    case "multi": {
      const on = (value ?? []) as string[];
      control = (
        <div className="rcp-chips" role="group" aria-label={o.label}>
          {o.choices.map((c) => (
            <button key={c} type="button" aria-pressed={on.includes(c)} className={on.includes(c) ? "on" : ""} onClick={() => onChange(on.includes(c) ? on.filter((x) => x !== c) : [...on, c])}>
              {c}
            </button>
          ))}
        </div>
      );
      break;
    }
    case "files":
      control = <Files option={o} rows={(value ?? []) as FileRow[]} onChange={onChange} />;
  }
  return (
    <div id={`rcp-opt-${o.key}`} className={`rcp-field ${bad ? "bad" : ""}`}>
      <div className="rcp-label">
        <label htmlFor={id}>{o.label}</label>
        {helpBtn}
        <span className="spacer" />
        {bad ? <span className="rcp-need">Needed</span> : auto && text ? <span className="muted">Filled in for you</span> : null}
      </div>
      {control}
      {helpText}
      {danger && <p className="rcp-danger">Drops every table in the database, then starts over.</p>}
    </div>
  );
}

function Secret({
  id,
  option,
  value,
  saved,
  onChange,
}: {
  id: string;
  option: Extract<RecipeOption, { type: "secret" }>;
  value: string | undefined;
  saved: boolean;
  onChange: (v: string | undefined) => void;
}) {
  const [shown, setShown] = useState(false);
  const [changing, setChanging] = useState(false);
  const [copied, setCopied] = useState(false);
  if (saved && !changing) {
    return (
      <div className="rcp-saved">
        <Check size={14} /> Saved in your Keychain
        <span className="spacer" />
        <button type="button" className="linkish" onClick={() => setChanging(true)}>
          Change
        </button>
      </div>
    );
  }
  return (
    <div className="rcp-secret">
      <span className="pw">
        <input
          id={id}
          type={shown ? "text" : "password"}
          value={value ?? ""}
          autoFocus={changing}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => onChange(e.target.value)}
        />
        <button type="button" className="pw-toggle" onClick={() => setShown((s) => !s)}>
          {shown ? "Hide" : "Show"}
        </button>
      </span>
      {value && (
        <button
          type="button"
          className="btn icon"
          title="Copy"
          aria-label={`Copy ${option.label}`}
          onClick={() =>
            navigator.clipboard.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      )}
      {option.generate && (
        <button
          type="button"
          className="btn"
          onClick={() => {
            onChange(generatePassword());
            setShown(true);
          }}
        >
          <Wand size={14} /> Generate
        </button>
      )}
      {changing && (
        <button
          type="button"
          className="linkish"
          onClick={() => {
            setChanging(false);
            onChange(undefined);
          }}
        >
          Keep saved
        </button>
      )}
    </div>
  );
}

function Files({
  option: o,
  rows,
  onChange,
}: {
  option: Extract<RecipeOption, { type: "files" }>;
  rows: FileRow[];
  onChange: (rows: FileRow[]) => void;
}) {
  const set = (i: number, patch: Partial<FileRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const pick = async (i: number) => {
    const file = await open({ multiple: false, title: o.label });
    if (typeof file !== "string") return;
    if (i < rows.length) set(i, { file });
    else onChange([...rows, { file, path: "" }]);
  };
  const name = (f: string) => f.split("/").pop();
  if (o.single) {
    const file = rows[0]?.file;
    return (
      <div className="rcp-file">
        <button type="button" className="btn rcp-file-pick" title={file || undefined} onClick={() => pick(0)}>
          <FileIcon size={14} /> <span>{file ? name(file) : "Choose a file…"}</span>
        </button>
        {file && (
          <button type="button" className="btn icon ghost" aria-label="Clear the file" onClick={() => onChange([])}>
            <Close size={14} />
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="rcp-files">
      {rows.map((r, i) => (
        <div key={i} className="rcp-file">
          <button type="button" className="btn rcp-file-pick" title={r.file || undefined} onClick={() => pick(i)}>
            <FileIcon size={14} /> <span>{r.file ? name(r.file) : "Choose a file…"}</span>
          </button>
          <input aria-label="Path in the project" placeholder="Path in the project" value={r.path} spellCheck={false} onChange={(e) => set(i, { path: e.target.value })} />
          {o.env && (
            <input aria-label=".env key" placeholder=".env key" value={r.env ?? ""} spellCheck={false} onChange={(e) => set(i, { env: e.target.value || undefined })} />
          )}
          <button type="button" className="btn icon ghost" aria-label="Remove this file" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            <Close size={14} />
          </button>
        </div>
      ))}
      <button type="button" className="btn small" onClick={() => pick(rows.length)}>
        <Plus size={13} /> Add a file
      </button>
    </div>
  );
}

const useEscape = (close: () => void) =>
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

function ScriptDialog({ recipe, step, onClose }: { recipe: Recipe; step: RecipeStep; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null);
  useEscape(onClose);
  useEffect(() => {
    recipeApi.script(recipe.id, step.id).then(setText).catch((e) => setText(errorText(e)));
  }, [recipe.id, step.id]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog rcp-script" role="dialog" aria-modal="true" aria-labelledby="rcp-script-title">
        <DialogClose onClose={onClose} />
        <div>
          <h2 id="rcp-script-title">{step.title}</h2>
          <p className="muted">
            Bash, run as root. Your settings reach it as variables like <code>${recipe.options[0]?.key.toUpperCase()}</code>.
          </p>
        </div>
        <pre tabIndex={0}>{text ?? "Loading…"}</pre>
      </div>
    </div>
  );
}

type CheckState =
  | { at: "checking" }
  | { at: "ready"; found: Preflight }
  | { at: "sudo"; why: string }
  | { at: "hostkey"; fingerprint: string; algorithm: string }
  | { at: "failed"; why: string };

/** The last look before running: connects, checks the server, and sums up what will happen. */
function ReviewDialog({
  recipe,
  server,
  values,
  draft,
  previous,
  from,
  fromNumber,
  onClose,
  onStarted,
}: {
  recipe: Recipe;
  server: ServerUse;
  values: RecipeValues;
  draft: Draft;
  previous: string | null;
  from: number;
  /** That step's number as the plan shows it. */
  fromNumber: number;
  onClose: () => void;
  onStarted: (id: string) => void;
}) {
  const [check, setCheck] = useState<CheckState>({ at: "checking" });
  const [sudo, setSudo] = useState("");
  const [typed, setTyped] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEscape(() => !starting && onClose());

  // A closed dialog's (or an earlier) check must not answer for this one.
  const turn = useRef(0);
  const run = (password?: string) => {
    const mine = ++turn.current;
    const set = (c: CheckState) => mine === turn.current && setCheck(c);
    set({ at: "checking" });
    recipeApi
      .preflight(server.id, recipe.id, password)
      .then((found) => set({ at: "ready", found }))
      .catch((e) => {
        const msg = errorText(e);
        const key = unknownHostKey(msg);
        const why = sudoAsk(msg);
        set(key ? { at: "hostkey", ...key } : why ? { at: "sudo", why } : { at: "failed", why: msg });
      });
  };
  useEffect(() => {
    run();
    return () => void turn.current++;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const trust = async () => {
    if (check.at !== "hostkey") return;
    try {
      await remoteApi.trustHost("", server.id, check.fingerprint);
      run();
    } catch (e) {
      setCheck({ at: "failed", why: errorText(e) });
    }
  };

  const harm = dangers(recipe, values);
  // deleting an app always asks for its name; the rest for the server's
  const removes = removesName(recipe, values);
  const careful = removes !== null || harm.length > 0 || risky(server);
  const word = removes ?? server.label.trim();
  const count = recipe.steps.filter((s, i) => i >= from && whenMet(s.when, values)).length;
  const facts = visible(recipe, values).filter(
    (o) => ((o.type === "text" || o.type === "select") && asText(values[o.key])) || (o.type === "toggle" && values[o.key] === true),
  );
  const lines = facts.filter((o) => o.type !== "toggle");
  const on = facts.filter((o) => o.type === "toggle").map((o) => o.label);
  const ready = check.at === "ready" && (!careful || typed.trim() === word);

  const start = async () => {
    if (!ready || starting) return;
    setStarting(true);
    setError(null);
    try {
      // an untouched secret isn't in here: the backend takes the remembered one
      const id = await recipeApi.start({
        serverId: server.id,
        recipeId: recipe.id,
        values,
        edited: draft.edited,
        previous,
        from,
        confirm: careful ? typed : null,
      });
      onStarted(id);
    } catch (e) {
      setError(errorText(e));
      setStarting(false);
    }
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !starting && onClose()}>
      <form
        className="dialog rcp-review"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rcp-review-title"
        onSubmit={(e) => {
          e.preventDefault();
          if (check.at === "sudo") sudo && run(sudo);
          else start();
        }}
      >
        <DialogClose onClose={onClose} disabled={starting} />
        <div>
          <h2 id="rcp-review-title">
            {removes ? `Delete ${removes} from ${server.label}?` : `Run on ${server.label}?`}
          </h2>
          <p className="muted">
            {recipe.name}, {count} step{count === 1 ? "" : "s"}
            {from > 0 ? ` from step ${fromNumber}` : ""}, as root on {server.host}.
          </p>
        </div>

        <div className={`rcp-check ${check.at}`} aria-live="polite">
          {check.at === "checking" && (
            <p>
              <span className="spinner" /> Connecting and checking the server…
            </p>
          )}
          {check.at === "ready" && (
            <p>
              <Check size={15} /> {check.found.os ? osShort(check.found.os) : "Server"} is ready,{" "}
              {check.found.root === "root" ? "logged in as root" : `${server.user} can use sudo`}
            </p>
          )}
          {check.at === "sudo" && (
            <>
              <label>
                {check.why}
                <input type="password" autoFocus value={sudo} onChange={(e) => setSudo(e.target.value)} autoComplete="off" />
              </label>
              <div className="rcp-check-row">
                <span className="muted">Kept in your Keychain for this server.</span>
                <button type="submit" className="btn" disabled={!sudo}>
                  Check again
                </button>
              </div>
            </>
          )}
          {check.at === "hostkey" && (
            <>
              <p>First connection to {server.host}. Check that this is its key:</p>
              <code>{check.fingerprint}</code>
              <div className="rcp-check-row">
                <span className="muted">{check.algorithm}</span>
                <button type="button" className="btn" onClick={trust}>
                  Trust this server
                </button>
              </div>
            </>
          )}
          {check.at === "failed" && (
            <>
              <p className="bad">{check.why}</p>
              <button type="button" className="btn" onClick={() => run()}>
                <Restart size={14} /> Check again
              </button>
            </>
          )}
        </div>

        {(lines.length > 0 || on.length > 0) && (
          <dl className="rcp-facts">
            {lines.map((o) => (
              <div key={o.key}>
                <dt>{o.label}</dt>
                <dd title={asText(values[o.key])}>{o.type === "select" ? choiceLabel(asText(values[o.key])) : asText(values[o.key])}</dd>
              </div>
            ))}
            {on.length > 0 && (
              <div>
                <dt>Turned on</dt>
                <dd className="wrap">{on.join(", ")}</dd>
              </div>
            )}
          </dl>
        )}
        {recipe.host && (
          <p className="muted">
            When it's done, “{fill(recipe.host.label, values)}” is added to your servers, logging in as {fill(recipe.host.username, values)}.
          </p>
        )}
        {harm.length > 0 && (
          <div className="banner error rcp-harm">
            {harm.map((o) => (o.type === "select" ? `${o.label}: ${asText(values[o.key])}` : o.label)).join(" and ")} deletes the data that's in the database now.
          </div>
        )}
        {removes && (
          <div className="banner error rcp-harm">
            {values.backup === true
              ? "This can't be undone from here. The backup stays on the server, in /var/backups/bauxite."
              : "This can't be undone, and the backup is off: nothing is kept."}
          </div>
        )}
        {careful && (
          <label>
            <span>
              Type <span className="confirm-name">{word}</span> to confirm
            </span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} spellCheck={false} autoComplete="off" />
          </label>
        )}
        {error && <div className="banner error rcp-harm">{error}</div>}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose} disabled={starting}>
            Cancel
          </button>
          <button type="button" className={`btn ${harm.length || removes ? "danger" : "primary"}`} disabled={!ready || starting} onClick={start}>
            {starting ? (
              <>
                <span className="spinner light" /> Starting…
              </>
            ) : (
              <>
                {removes ? <Trash size={14} /> : <Play size={14} />} {removes ? `Delete ${removes}` : `Run ${count} step${count === 1 ? "" : "s"}`}
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
}
