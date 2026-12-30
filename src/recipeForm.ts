import type { FileRow, Recipe, RecipeOption, RecipeValue, RecipeValues } from "./recipeApi";
import type { ServerOs } from "./remoteApi";

/** What's been filled in for one recipe on one server. */
export type Draft = {
  recipeId: string;
  serverId: string;
  /** Values touched or restored; the rest are the recipe's defaults. */
  values: RecipeValues;
  /** Computed fields that were typed over. */
  edited: string[];
  /** Secrets remembered for the server, by slot. */
  saved: string[];
};

export const asText = (v: RecipeValue | undefined): string =>
  v === true ? "1" : typeof v === "string" ? v : Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join(" ") : "";

export function whenMet(when: string | undefined, values: RecipeValues): boolean {
  if (!when) return true;
  const i = when.indexOf("=");
  return i < 0 ? asText(values[when]) !== "" : asText(values[when.slice(0, i)]) === when.slice(i + 1);
}

const FILTERS: Record<string, (v: string) => string> = {
  basename: (v) => v.replace(/[/\s]+$/, "").replace(/\.git$/, "").split(/[/:]/).pop() ?? "",
  slug: (v) => v.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, ""),
  title: (v) =>
    v
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean)
      .map((w) => w[0].toUpperCase() + w.slice(1))
      .join(" "),
};

/** `{{a}}_{{b}}` is just `a` when that already ends in `_b`: dine_test on test isn't dine_test_test. The scripts name Supervisor programs the same way. */
const joinOnce = (t: string, values: RecipeValues) =>
  t.replace(/\{\{(\w+)\}\}_\{\{(\w+)\}\}/g, (both, a: string, b: string) => {
    const end = asText(values[b]).trim();
    return end && asText(values[a]).trim().endsWith(`_${end}`) ? `{{${a}}}` : both;
  });

/** `{{key|filter}}`, filled in with the form's values. */
export const fill = (t: string, values: RecipeValues) =>
  joinOnce(t, values).replace(/\{\{(\w+)((?:\|\w+)*)\}\}/g, (_, key: string, filters: string) =>
    filters.split("|").filter(Boolean).reduce((v, f) => FILTERS[f]?.(v) ?? v, asText(values[key]).trim()),
  );

export const isComputed = (o: RecipeOption) => o.type === "text" && /\{\{\w/.test(o.default);

function defaultOf(o: RecipeOption): RecipeValue | undefined {
  switch (o.type) {
    case "secret":
      return undefined;
    case "select":
      return o.default ?? o.choices[0];
    case "files":
      return o.single ? [] : o.default.map((r) => ({ ...r, file: "" }));
    default:
      return o.default;
  }
}

/** Every setting's value as it stands: typed, computed or default. Untouched secrets are left out. */
export function effective(recipe: Recipe, d: Pick<Draft, "values" | "edited">): RecipeValues {
  const out: RecipeValues = {};
  for (const o of recipe.options) {
    const v = d.values[o.key] ?? defaultOf(o);
    if (v !== undefined) out[o.key] = v;
  }
  // computed fields can build on each other: settle them, at most one pass per field
  const computed = recipe.options.filter((o) => isComputed(o) && !(d.edited.includes(o.key) && d.values[o.key]));
  for (let i = 0; i <= computed.length; i++) {
    let changed = false;
    for (const o of computed) {
      const t = (o as { default: string }).default;
      // nothing to go on yet: "_production" would only look like an answer
      const next = [...t.matchAll(/\{\{(\w+)/g)].every(([, k]) => asText(out[k]).trim()) ? fill(t, out) : "";
      if (out[o.key] !== next) changed = true;
      out[o.key] = next;
    }
    if (!changed) break;
  }
  return out;
}

/** Each step's number among those that run; null for the ones that don't. */
export function numbers(off: boolean[]): (number | null)[] {
  let n = 0;
  return off.map((x) => (x ? null : ++n));
}

/** How a choice reads: plain words get a capital, commands and versions stay. The help text uses the same words. */
const CHOICES: Record<string, string> = { frankenphp: "FrankenPHP", migrate: "migrate" };
export const choiceLabel = (c: string) => CHOICES[c] ?? (/^[a-z]+$/.test(c) ? c[0].toUpperCase() + c.slice(1) : c);

/** The name a secret is remembered under, or null when it isn't. Matches `Opt::slot` in the backend. */
export function slotOf(o: RecipeOption, values: RecipeValues): string | null {
  if (o.type !== "secret" || !o.remember) return null;
  if (!o.rememberBy) return o.key;
  const by = asText(values[o.rememberBy]).trim().split(/\s+/).join("_");
  return by ? `${o.key}@${by}` : null;
}

/** An untouched secret that's already in the Keychain. */
export function isSaved(o: RecipeOption, values: RecipeValues, saved: string[]): boolean {
  const slot = slotOf(o, values);
  return !(o.key in values) && slot !== null && saved.includes(slot);
}

export const visible = (recipe: Recipe, values: RecipeValues) => recipe.options.filter((o) => whenMet(o.when, values));

/** Labels of what still has to be filled in. */
export function missing(recipe: Recipe, values: RecipeValues, saved: string[]): RecipeOption[] {
  return visible(recipe, values).filter((o) => {
    if (o.type === "files") {
      const picked = ((values[o.key] ?? []) as FileRow[]).filter((r) => r.file);
      return (!o.single && picked.some((r) => !r.path.trim())) || (!o.optional && picked.length === 0);
    }
    const empty = !asText(values[o.key]).trim();
    if (o.type === "secret") return !o.optional && empty && !isSaved(o, values, saved);
    return o.type === "text" && (o.required || (!!o.when && !o.optional)) && empty;
  });
}

/** Settings that will destroy data. */
export const dangers = (recipe: Recipe, values: RecipeValues) =>
  visible(recipe, values).filter((o) => o.danger !== undefined && asText(values[o.key]) === o.danger);

/** The form as the last run left it, where its values still fit. */
export function restore(recipe: Recipe, last: RecipeValues | null): Pick<Draft, "values" | "edited"> {
  const values: RecipeValues = {};
  const edited: string[] = [];
  for (const o of recipe.options) {
    const v = last?.[o.key];
    if (v === undefined || o.type === "secret") continue;
    const fits =
      o.type === "toggle"
        ? typeof v === "boolean"
        : o.type === "select"
          ? typeof v === "string" && o.choices.includes(v)
          : o.type === "multi"
            ? Array.isArray(v) && (v as unknown[]).every((x) => typeof x === "string" && o.choices.includes(x))
            : o.type === "files"
              ? Array.isArray(v)
              : typeof v === "string";
    if (!fits) continue;
    if (isComputed(o)) {
      if (!v) continue;
      edited.push(o.key);
    }
    values[o.key] = v;
  }
  return { values, edited };
}

/** Options grouped under their section headings, only the ones that apply. */
export function sections(recipe: Recipe, values: RecipeValues): { name: string; options: RecipeOption[] }[] {
  const out: { name: string; options: RecipeOption[] }[] = [];
  for (const o of recipe.options) {
    if (o.section || out.length === 0) out.push({ name: o.section ?? "Settings", options: [] });
    if (!o.hidden && whenMet(o.when, values)) out[out.length - 1].options.push(o);
  }
  return out.filter((s) => s.options.length > 0);
}

/** The name typed to confirm a recipe that deletes an app. */
export const removesName = (recipe: Recipe, values: RecipeValues) =>
  recipe.removes ? (fill(recipe.removes.path, values).split("/").filter(Boolean).pop() ?? "") : null;

/** null until the server's system is known. */
export const supports = (recipe: Recipe, os: ServerOs | null | undefined): boolean | null =>
  os ? recipe.os.some((x) => x === os.id || os.idLike.split(/\s+/).includes(x)) : null;

export function generatePassword(length = 24): string {
  // no look-alikes, and nothing a shell, SQL or .env would trip on
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const out: string[] = [];
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length))) {
      // skip the uneven end of the byte range, so every character is as likely
      if (b < 256 - (256 % abc.length) && out.length < length) out.push(abc[b % abc.length]);
    }
  }
  return out.join("");
}

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

export function ago(at: number): string {
  const m = Math.floor((Date.now() - at) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return d < 30 ? `${d}d ago` : new Date(at).toLocaleDateString();
}
