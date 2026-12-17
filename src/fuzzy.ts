/** Fuzzy match: every query character in order, case-insensitive. Returns a
 *  score (higher is better) and the matched indexes, or null when it doesn't match.
 *  Consecutive runs, word starts (after - _ . space) and the first letter score extra. */
export function fuzzy(query: string, text: string): { score: number; hits: number[] } | null {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return { score: 0, hits: [] };
  const t = text.toLowerCase();
  const hits: number[] = [];
  let score = 0;
  let from = 0;
  for (const ch of q) {
    // Prefer a word start at or after `from`, else the next occurrence.
    let at = -1;
    for (let i = from; i < t.length; i++) {
      if (t[i] !== ch) continue;
      if (at < 0) at = i;
      if (i === 0 || "-_. /".includes(t[i - 1])) {
        at = i;
        break;
      }
    }
    if (at < 0) return null;
    const prev = hits[hits.length - 1];
    score += 1;
    if (prev !== undefined && at === prev + 1) score += 5;
    if (at === 0) score += 8;
    else if ("-_. /".includes(t[at - 1])) score += 4;
    score -= Math.min(at - from, 6) * 0.2;
    hits.push(at);
    from = at + 1;
  }
  if (t === q) score += 20;
  else if (t.startsWith(q)) score += 10;
  return { score: score - t.length * 0.01, hits };
}

/** Splits text into marked / unmarked runs for highlighting. */
export function marks(text: string, hits: number[]): { s: string; hit: boolean }[] {
  const set = new Set(hits);
  const out: { s: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = set.has(i);
    const last = out[out.length - 1];
    if (last && last.hit === hit) last.s += text[i];
    else out.push({ s: text[i], hit });
  }
  return out;
}
