/**
 * Search over the live highlights (C21): words in English or German (stemmed), a half-remembered phrase (trigram word
 * similarity), or the document's title and author. Read-only: nothing here writes a row (A7).
 */
import { SQL } from "bun";
import { noteGem } from "./model";

export const KINDS = ["article", "book", "podcast", "video"] as const;

export interface SearchOptions {
  /** Free text; quotes, `or` and `-word` work as in a web search. Empty lists newest first. */
  query: string;
  limit: number;
  source: string | null;
  kind: string | null;
  gem: boolean | null;
  color: string | null;
  /** Highlight date bounds, YYYY-MM-DD, inclusive. */
  from: string | null;
  to: string | null;
}

export interface SearchHit {
  id: number;
  text: string;
  /** The note without the reader's gem mark (C13). */
  note: string | null;
  gem: boolean;
  color: string | null;
  location: string | null;
  deep_link: string | null;
  highlighted_at: string | null;
  source_app: string;
  document_id: number;
  title: string | null;
  author: string | null;
  url: string | null;
  kind: string;
  /** Closeness to the query, higher is closer; null for an empty query. */
  score: number | null;
}

export interface DocumentHit {
  id: number;
  title: string | null;
  author: string | null;
  url: string | null;
  kind: string;
  source_app: string;
  highlights: number;
  last_highlighted_at: string | null;
}

/** A phrase this close to some stretch of a passage counts as a match even when no whole word lines up. */
export const MIN_SIMILARITY = 0.55;
/** Titles and names are short, so one wrong letter costs more: "Burkman" scores 0.55 against "Burkeman". */
export const MIN_TITLE_SIMILARITY = 0.4;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Read search options from any loose source (URL params, MCP arguments, CLI flags); bad values are errors, not guesses. */
export function parseSearch(input: Record<string, unknown>): SearchOptions {
  const str = (k: string) => {
    const v = input[k];
    if (v == null || v === "") return null;
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") throw new Error(`${k} must be a string`);
    return String(v).trim() || null;
  };
  const limitRaw = str("limit");
  const limit = limitRaw == null ? 20 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be a whole number from 1 to 100");
  const kind = str("kind");
  if (kind && !(KINDS as readonly string[]).includes(kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
  const gemRaw = str("gem");
  if (gemRaw != null && gemRaw !== "true" && gemRaw !== "false") throw new Error("gem must be true or false");
  const from = str("from");
  const to = str("to");
  for (const [k, v] of [["from", from], ["to", to]] as const) if (v && !DAY.test(v)) throw new Error(`${k} must be YYYY-MM-DD`);
  return {
    query: (str("query") ?? str("q") ?? "").slice(0, 500),
    limit,
    source: str("source")?.toLowerCase() ?? null,
    kind,
    gem: gemRaw == null ? null : gemRaw === "true",
    color: str("color")?.toLowerCase() ?? null,
    from,
    to,
  };
}

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

const shapeHit = (r: any): SearchHit => ({
  id: r.id,
  text: r.text,
  note: noteGem(r.note).text,
  gem: r.gem === true,
  color: r.color,
  location: r.location,
  deep_link: r.deep_link,
  highlighted_at: iso(r.highlighted_at),
  source_app: r.source_app,
  document_id: r.document_id,
  title: r.title,
  author: r.author,
  url: r.url,
  kind: r.kind,
  score: r.score == null ? null : Math.round(Number(r.score) * 1000) / 1000,
});

/**
 * The words a reader means, for matching each one on its own: lowercased letters and digits, without excluded
 * (`-word`) words or the `or` operator, at most 12. Each later counts as matched by its stem, by a stem it begins
 * (`menschheit` finds `menschheitsbedrohend`), or, from 5 letters, inside a longer word (`marketing` finds
 * `Angstmarketing`). Only letters and digits survive, so a word is safe inside a tsquery or a regex.
 */
export function queryWords(query: string): string[] {
  const out = new Set<string>();
  for (const m of query.toLowerCase().matchAll(/(^|[\s"(])(-?)([\p{L}\p{N}]+)/gu)) {
    if (m[2] === "-" || m[3] === "or") continue;
    out.add(m[3]);
  }
  return [...out].slice(0, 12);
}

export async function searchHighlights(sql: SQL, o: SearchOptions): Promise<SearchHit[]> {
  // Each query word is matched on its own through the indexes: by stem or a stem it begins, from 5 letters inside a
  // longer word, or in the document's title or author. A passage's coverage is the share of the query's weight it
  // carries, each word weighted by how rare it is in the store (so a rare name counts more than a common verb). The
  // best-covered 150, plus the passages that hold every word, come close as a phrase, or sit in a document
  // whose title or author matches, are then scored: coverage + phrase closeness + word rank + title bonus.
  // `<%` reads its cutoff from the setting below, set for this transaction only.
  const words = queryWords(o.query).join(" ");
  return sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL pg_trgm.word_similarity_threshold = ${MIN_SIMILARITY}`);
    const rows = await tx`
      WITH q AS (
        SELECT ${o.query}::text AS raw, ${o.query}::text = '' AS empty,
               websearch_to_tsquery('english', ${o.query}::text) || websearch_to_tsquery('german', ${o.query}::text) AS tsq,
               (SELECT count(*) FROM highlights WHERE deleted_at IS NULL)::float AS n
      ), dv AS (
        -- Title and author words, computed once per query (a few hundred documents).
        SELECT d.id, (to_tsvector('english', coalesce(d.title, '') || ' ' || coalesce(d.author, ''))
                      || to_tsvector('german', coalesce(d.title, '') || ' ' || coalesce(d.author, ''))) AS v
        FROM documents d, q WHERE NOT q.empty
      ), w AS (
        -- A word counts only when neither language drops it as a stopword.
        SELECT word, length(word) >= 5 AS part_ok,
               to_tsquery('english', CASE WHEN length(word) >= 4 THEN quote_literal(word) || ':*' ELSE quote_literal(word) END)
               || to_tsquery('german', CASE WHEN length(word) >= 4 THEN quote_literal(word) || ':*' ELSE quote_literal(word) END) AS tsq
        FROM unnest(string_to_array(${words}::text, ' ')) AS word
        WHERE numnode(to_tsquery('english', quote_literal(word))) > 0 AND numnode(to_tsquery('german', quote_literal(word))) > 0
      ), wm AS (
        SELECT h.id, w.word FROM w JOIN highlights h ON highlight_search_doc(h.text, h.note, h.location) @@ w.tsq
        WHERE h.deleted_at IS NULL
        UNION
        SELECT h.id, w.word FROM w JOIN highlights h ON highlight_search_text(h.text, h.note, h.location) LIKE '%' || w.word || '%'
        WHERE w.part_ok AND h.deleted_at IS NULL
        UNION
        SELECT h.id, w.word FROM w JOIN dv ON dv.v @@ w.tsq JOIN highlights h ON h.document_id = dv.id AND h.deleted_at IS NULL
      ), idf AS (
        SELECT w.word, ln(1 + q.n / greatest(count(wm.id), 1)) AS weight
        FROM w CROSS JOIN q LEFT JOIN wm ON wm.word = w.word GROUP BY w.word, q.n
      ), cov AS (
        SELECT wm.id, sum(idf.weight) / (SELECT sum(weight) FROM idf) AS coverage
        FROM wm JOIN idf ON idf.word = wm.word GROUP BY wm.id
      ), title_docs AS (
        SELECT dv.id FROM dv, q WHERE dv.v @@ q.tsq
      ), every_word AS (
        SELECT h.id FROM highlights h, q WHERE h.deleted_at IS NULL AND highlight_search_doc(h.text, h.note, h.location) @@ q.tsq
      ), cand AS (
        SELECT h.id FROM highlights h, q WHERE h.deleted_at IS NULL AND q.empty
        UNION SELECT id FROM (SELECT id FROM cov ORDER BY coverage DESC LIMIT 150) top
        UNION SELECT id FROM every_word
        UNION SELECT h.id FROM highlights h, q WHERE h.deleted_at IS NULL AND NOT q.empty
          AND q.raw <% highlight_search_text(h.text, h.note, h.location)
        UNION SELECT h.id FROM highlights h JOIN title_docs t ON t.id = h.document_id WHERE h.deleted_at IS NULL
      ), scored AS (
        SELECT h.id, h.text, h.note, h.color, h.location, h.deep_link, h.highlighted_at, h.source_app, h.document_id,
               d.title, d.author, d.url, d.kind,
               EXISTS (SELECT 1 FROM current_ratings cr WHERE cr.highlight_id = h.id AND cr.score IS NOT NULL) AS gem,
               CASE WHEN q.empty THEN NULL ELSE
                 coalesce(cov.coverage, 0)
                 + word_similarity(q.raw, highlight_search_text(h.text, h.note, h.location))
                 + CASE WHEN h.id IN (SELECT id FROM every_word) THEN ts_rank_cd(highlight_search_doc(h.text, h.note, h.location), q.tsq, 32) ELSE 0 END
                 + CASE WHEN h.document_id IN (SELECT id FROM title_docs) THEN 0.25 ELSE 0 END
               END AS score
        FROM cand JOIN highlights h ON h.id = cand.id JOIN documents d ON d.id = h.document_id CROSS JOIN q
        LEFT JOIN cov ON cov.id = h.id
        WHERE (${o.source}::text IS NULL OR h.source_app = ${o.source}::text)
          AND (${o.kind}::text IS NULL OR d.kind = ${o.kind}::text)
          AND (${o.color}::text IS NULL OR lower(h.color) = ${o.color}::text)
          AND (${o.from}::date IS NULL OR coalesce(h.highlighted_at, h.imported_at) >= ${o.from}::date)
          AND (${o.to}::date IS NULL OR coalesce(h.highlighted_at, h.imported_at) < ${o.to}::date + 1)
      )
      SELECT * FROM scored
      WHERE ${o.gem}::boolean IS NULL OR gem = ${o.gem}::boolean
      ORDER BY score DESC NULLS LAST, highlighted_at DESC NULLS LAST, id DESC
      LIMIT ${o.limit}`;
    return rows.map(shapeHit);
  });
}

/** Every live highlight of one document, in reading order where the source gives one, else by date. */
export async function documentHighlights(sql: SQL, documentId: number): Promise<SearchHit[]> {
  const rows = await sql`
    SELECT h.id, h.text, h.note, h.color, h.location, h.deep_link, h.highlighted_at, h.source_app, h.document_id,
           d.title, d.author, d.url, d.kind, NULL AS score,
           EXISTS (SELECT 1 FROM current_ratings cr WHERE cr.highlight_id = h.id AND cr.score IS NOT NULL) AS gem
    FROM highlights h JOIN documents d ON d.id = h.document_id
    WHERE h.document_id = ${documentId} AND h.deleted_at IS NULL
    ORDER BY substring(h.location FROM 'p\\. ?(\\d+)')::int NULLS LAST, h.highlighted_at NULLS LAST, h.id`;
  return rows.map(shapeHit);
}

/** Documents by title or author (substring or stemmed words), with live highlight counts; empty lists most recent first. */
export async function findDocuments(sql: SQL, query: string, kind: string | null, limit: number): Promise<DocumentHit[]> {
  const q = query.trim().slice(0, 200);
  const rows = await sql`
    SELECT d.id, d.title, d.author, d.url, d.kind, d.source_app,
           count(h.id)::int AS highlights, max(h.highlighted_at) AS last_highlighted_at
    FROM documents d JOIN highlights h ON h.document_id = d.id AND h.deleted_at IS NULL
    WHERE (${kind}::text IS NULL OR d.kind = ${kind}::text)
      AND (${q} = ''
           OR coalesce(d.title, '') || ' ' || coalesce(d.author, '') ILIKE '%' || ${q} || '%'
           OR word_similarity(${q}, coalesce(d.title, '') || ' ' || coalesce(d.author, '')) >= ${MIN_TITLE_SIMILARITY})
    GROUP BY d.id
    ORDER BY CASE WHEN ${q} = '' THEN 0 ELSE word_similarity(${q}, coalesce(d.title, '') || ' ' || coalesce(d.author, '')) END DESC,
             max(h.highlighted_at) DESC NULLS LAST, d.id DESC
    LIMIT ${limit}`;
  return rows.map((r: any) => ({ ...r, last_highlighted_at: iso(r.last_highlighted_at) }));
}
