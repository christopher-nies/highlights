/** Shapes shared by every source. A source maps its own records into these; the store never sees source formats. */

export interface DocInput {
  source_app: string;
  external_id: string;
  kind: "article" | "book" | "podcast" | "video";
  title: string | null;
  author: string | null;
  url: string | null;
  published_at: string | null;
  language: string | null;
}

export interface HighlightInput {
  source_app: string;
  external_id: string;
  doc_external_id: string;
  text: string;
  note: string | null;
  color: string | null;
  location: string | null;
  deep_link: string | null;
  highlighted_at: string | null;
  tags?: string[];
}

/** Same passage from two sources should hash the same: collapse whitespace, unify quotes, lowercase. */
export function textHash(text: string): string {
  const norm = text
    .normalize("NFKC")
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return new Bun.CryptoHasher("sha256").update(norm).digest("hex");
}

/** Calendar date (YYYY-MM-DD) in the given time zone. */
export function localDay(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/**
 * The reader's gem mark, written at the start of a note (C13): `*` alone or `* why`. Anything else (`why *`,
 * `*5 why`, `**bold**`) is plain note text. `text` is the note without the mark, null when nothing is left.
 */
export function noteGem(note: string | null | undefined): { gem: boolean; text: string | null } {
  const trimmed = (note ?? "").trim();
  const m = /^\*(?=\s|$)\s*([\s\S]*)$/.exec(trimmed);
  if (!m) return { gem: false, text: trimmed || null };
  return { gem: true, text: m[1].trim() || null };
}

/** How much likelier a gem is to be the day's pick than an unmarked passage (C15). */
export const GEM_WEIGHT = 8;

/**
 * The day's pick among live highlights (C15). Each candidate's chance is its weight (a gem 8, anything else 1) times how long it has been
 * since it was last shown (a year or never counts in full, yesterday counts 1/365), so gems come back more often,
 * nothing ever drops to zero, and a passage just shown rests. Weighted draw by exponential race; ties go to the one
 * shown least recently. `rng` is injectable so the rotation can be simulated.
 */
export function pickWeighted(
  cands: { id: number; gem: boolean; lastDay: string | null }[],
  day: string,
  rng: () => number = Math.random,
): number | null {
  const t = Date.parse(`${day}T00:00:00Z`);
  let best: { id: number; key: number; last: number } | null = null;
  for (const c of cands) {
    const last = c.lastDay ? Date.parse(`${c.lastDay}T00:00:00Z`) : -Infinity;
    const days = c.lastDay ? Math.max(0, (t - last) / 86_400_000) : 365;
    const weight = (c.gem ? GEM_WEIGHT : 1) * Math.max(1, Math.min(days, 365)) / 365;
    const key = -Math.log(1 - rng()) / weight;
    if (!best || key < best.key || (key === best.key && last < best.last)) best = { id: c.id, key, last };
  }
  return best?.id ?? null;
}
