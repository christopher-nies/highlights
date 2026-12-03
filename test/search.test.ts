/**
 * Search and MCP (C21, C22, A7) against a real Postgres. Skipped unless TEST_DATABASE_URL points at a throwaway
 * database: every run drops and recreates the tables. parseSearch runs without a database.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { migrate, syncGems, syncSource } from "../src/store";
import { documentHighlights, findDocuments, parseSearch, searchHighlights } from "../src/search";
import { handleMcp } from "../src/mcp";
import type { DocInput, HighlightInput } from "../src/model";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const sql = url ? new SQL(url) : (null as unknown as SQL);

const doc = (source_app: string, external_id: string, kind: DocInput["kind"], title: string, author: string, language = "en"): DocInput =>
  ({ source_app, external_id, kind, title, author, url: `https://ex.com/${external_id}`, published_at: null, language });
const hl = (source_app: string, external_id: string, doc_external_id: string, text: string, extra: Partial<HighlightInput> = {}): HighlightInput => ({
  source_app, external_id, doc_external_id, text, note: null, color: "yellow", location: null,
  deep_link: `https://ex.com/${doc_external_id}#${external_id}`, highlighted_at: "2026-06-01T10:00:00Z", ...extra,
});
const ids = (hits: { text: string }[]) => hits.map((h) => h.text.slice(0, 12));
const opts = (o: Record<string, unknown>) => parseSearch(o);
afterAll(async () => sql?.close());

describe("parseSearch", () => {
  test("defaults, and q as an alias for query", () => {
    expect(parseSearch({ q: " habits " })).toEqual({ query: "habits", limit: 20, source: null, kind: null, gem: null, color: null, from: null, to: null });
  });
  test("reads loose values the way URL params and MCP arguments send them", () => {
    expect(parseSearch({ query: "x", limit: "5", gem: true, source: "BookOrbit", color: "RED", from: "2026-01-01" }))
      .toMatchObject({ limit: 5, gem: true, source: "bookorbit", color: "red", from: "2026-01-01" });
    expect(parseSearch({ gem: "false" }).gem).toBe(false);
  });
  test("bad values are errors, never guesses", () => {
    expect(() => parseSearch({ limit: 0 })).toThrow("limit");
    expect(() => parseSearch({ limit: "101" })).toThrow("limit");
    expect(() => parseSearch({ kind: "movie" })).toThrow("kind");
    expect(() => parseSearch({ gem: "yes" })).toThrow("gem");
    expect(() => parseSearch({ from: "2026/01/01" })).toThrow("from");
    expect(() => parseSearch({ query: { a: 1 } })).toThrow("query");
  });
});

d("search against Postgres (C21)", () => {
  beforeAll(async () => {
    await sql.unsafe("DROP VIEW IF EXISTS current_ratings; DROP TABLE IF EXISTS ratings, surfacings, highlights, documents CASCADE");
    await migrate(sql);
    await syncSource(sql, "readeck", new Map([
      ["habit", doc("readeck", "habit", "article", "How habit stacking works", "James Clear")],
      ["bim", doc("readeck", "bim", "article", "Digitaler Bauantrag in NRW", "Bauministerium", "de")],
    ]), [
      hl("readeck", "r1", "habit", "Small habits compound into remarkable results over time.", { note: "* the core idea", highlighted_at: "2026-05-01T08:00:00Z" }),
      hl("readeck", "r2", "bim", "Die Bauanträge werden künftig digital und modellbasiert geprüft.", { color: "red", highlighted_at: "2026-07-15T08:00:00Z" }),
      hl("readeck", "r3", "bim", "Gelöschter Bauantrag, der nie wieder auftauchen darf."),
    ]);
    // r3 vanishes upstream: kept as a row, marked deleted, never a search hit.
    await syncSource(sql, "readeck", new Map(), [
      hl("readeck", "r1", "habit", "Small habits compound into remarkable results over time.", { note: "* the core idea", highlighted_at: "2026-05-01T08:00:00Z" }),
      hl("readeck", "r2", "bim", "Die Bauanträge werden künftig digital und modellbasiert geprüft.", { color: "red", highlighted_at: "2026-07-15T08:00:00Z" }),
    ]);
    await syncSource(sql, "bookorbit", new Map([["4kw", doc("bookorbit", "4kw", "book", "Four Thousand Weeks", "Oliver Burkeman")]]), [
      hl("bookorbit", "k2", "4kw", "Productivity is a trap. Becoming more efficient just makes you more rushed.", { location: "Ch 1 · p. 20", highlighted_at: "2026-08-02T08:00:00Z" }),
      hl("bookorbit", "k1", "4kw", "The average human lifespan is absurdly, terrifyingly, insultingly short.", { location: "Introduction · p. 3", highlighted_at: "2026-08-05T08:00:00Z" }),
    ]);
    await syncSource(sql, "snipd", new Map([
      ["ep1", doc("snipd", "ep1", "podcast", "Agents in practice", "Some Podcast")],
      ["ep2", doc("snipd", "ep2", "podcast", "#265 (Droht die KI-Apokalypse?)", "Lanz + Precht", "de")],
    ]), [
      hl("snipd", "s1", "ep1", "Agents will change how engineering offices work, one boring task at a time.", { highlighted_at: "2026-09-01T08:00:00Z" }),
      // The real miss of 2026-12-03: the name lives only in Snipd's context line, the words only inside compounds.
      hl("snipd", "s2", "ep2", "Angstbasiertes Marketing ist wahrscheinlich der wirksamste Weg, das zu rechtfertigen.", {
        location: "35:07 · Markus Lanz · Warum KI-Angst Zum Geschäftsmodell Wird · Markus Lanz über Sam Altmans Einschätzung von Angstmarketing",
        highlighted_at: "2026-10-05T12:00:00Z",
      }),
      hl("snipd", "s3", "ep2", "Das einzige realistische Szenario, wo KI menschheitsbedrohend ist, ist im militärischen Bereich.", { highlighted_at: "2026-10-05T12:05:00Z" }),
    ]);
    await syncGems(sql);
  });

  test("a name found only in Snipd's context line leads, though half the query's words match nothing (the 2026-12-03 miss)", async () => {
    const [first] = await searchHighlights(sql, opts({ query: "Sam Altman fear humanity" }));
    expect(ids([first])).toEqual(["Angstbasiert"]);
    expect(ids(await searchHighlights(sql, opts({ query: "Geschäftsmodell" })))).toEqual(["Angstbasiert"]);
  });

  test("a word finds the compounds it begins, and from 5 letters the compounds it ends", async () => {
    expect(ids(await searchHighlights(sql, opts({ query: "Angst" })))).toEqual(["Angstbasiert"]);
    expect(ids(await searchHighlights(sql, opts({ query: "Menschheit" })))).toEqual(["Das einzige "]);
    expect(ids(await searchHighlights(sql, opts({ query: "bedrohend" })))).toEqual(["Das einzige "]);
  });

  test("every word matched ranks above some words matched", async () => {
    const hits = await searchHighlights(sql, opts({ query: "KI Angst Marketing" }));
    expect(ids(hits)[0]).toBe("Angstbasiert");
    expect(ids(hits)).toContain("Das einzige ");
  });

  test("a German word finds its passage in another word form, and never a deleted one", async () => {
    const hits = await searchHighlights(sql, opts({ query: "Bauantrag" }));
    expect(ids(hits)).toEqual(["Die Bauanträ"]);
  });

  test("an English plural finds the singular's passage, with the note shown without the gem mark", async () => {
    const [hit, ...rest] = await searchHighlights(sql, opts({ query: "habit" }));
    expect(rest).toEqual([]);
    expect(hit).toMatchObject({ gem: true, note: "the core idea", title: "How habit stacking works", source_app: "readeck", kind: "article" });
    expect(hit.score).toBeGreaterThan(0);
  });

  test("a half-remembered phrase with wrong words still finds the passage first", async () => {
    const hits = await searchHighlights(sql, opts({ query: "becoming more effective just makes you more hurried" }));
    expect(ids(hits)[0]).toBe("Productivity");
  });

  test("a title or author word finds every passage of that document", async () => {
    expect(ids(await searchHighlights(sql, opts({ query: "Burkeman" }))).sort()).toEqual(["Productivity", "The average "]);
  });

  test("the closest passage ranks first", async () => {
    const hits = await searchHighlights(sql, opts({ query: "engineering offices agents" }));
    expect(ids(hits)[0]).toBe("Agents will ");
  });

  test("an empty query with filters lists newest first", async () => {
    expect(ids(await searchHighlights(sql, opts({ source: "bookorbit" })))).toEqual(["The average ", "Productivity"]);
    expect(ids(await searchHighlights(sql, opts({ gem: true })))).toEqual(["Small habits"]);
    expect(ids(await searchHighlights(sql, opts({ gem: false, kind: "podcast" })))).toEqual(["Das einzige ", "Angstbasiert", "Agents will "]);
    expect(ids(await searchHighlights(sql, opts({ color: "red" })))).toEqual(["Die Bauanträ"]);
    expect(ids(await searchHighlights(sql, opts({ from: "2026-08-02", to: "2026-08-04" })))).toEqual(["Productivity"]);
    expect((await searchHighlights(sql, opts({ limit: 2 }))).length).toBe(2);
    expect((await searchHighlights(sql, opts({}))).length).toBe(7); // live only: r3 is deleted
  });

  test("a query with nothing behind it returns nothing rather than everything", async () => {
    expect(await searchHighlights(sql, opts({ query: "xylophone quasar" }))).toEqual([]);
    expect(await searchHighlights(sql, opts({ query: "the and of" }))).toEqual([]); // stopwords only
  });

  test("a document's highlights come in reading order", async () => {
    const [book] = await findDocuments(sql, "thousand", null, 10);
    expect(book).toMatchObject({ title: "Four Thousand Weeks", kind: "book", highlights: 2 });
    expect(ids(await documentHighlights(sql, book.id))).toEqual(["The average ", "Productivity"]);
  });

  test("documents are found by part of a title or a misspelled author", async () => {
    expect((await findDocuments(sql, "Burkman", null, 10)).map((d) => d.title)).toEqual(["Four Thousand Weeks"]);
    expect((await findDocuments(sql, "", "article", 10)).map((d) => d.highlights)).toEqual([1, 1]); // the deleted r3 is not counted
  });
});

d("MCP over HTTP (C22, A7)", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    handleMcp(sql, new Request("http://x/mcp", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }), "test");
  const rpc = async (method: string, params?: unknown) => (await post({ jsonrpc: "2.0", id: 7, method, params })).json();
  let before: unknown;

  beforeAll(async () => {
    before = await sql`SELECT (SELECT count(*) FROM highlights)::int AS h, (SELECT count(*) FROM documents)::int AS d,
                              (SELECT count(*) FROM ratings)::int AS r, (SELECT count(*) FROM surfacings)::int AS s`;
  });

  test("initialize names the server and agrees on a protocol version", async () => {
    const r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    expect(r).toMatchObject({ jsonrpc: "2.0", id: 7, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "highlights" } } });
    expect((await rpc("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-06-18");
  });

  test("tools/list offers the three read-only tools", async () => {
    const { result } = await rpc("tools/list");
    expect(result.tools.map((t: any) => t.name)).toEqual(["search_highlights", "get_document_highlights", "find_documents"]);
    expect(result.tools.every((t: any) => t.annotations.readOnlyHint === true)).toBe(true);
  });

  test("tools/call search_highlights returns hits as text and structured content", async () => {
    const { result } = await rpc("tools/call", { name: "search_highlights", arguments: { query: "Bauantrag", limit: 5 } });
    expect(result.isError).toBe(false);
    expect(result.structuredContent.results.map((h: any) => h.text)).toEqual(["Die Bauanträge werden künftig digital und modellbasiert geprüft."]);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  test("tools/call reaches a document through find_documents and get_document_highlights", async () => {
    const found = (await rpc("tools/call", { name: "find_documents", arguments: { query: "Four Thousand" } })).result.structuredContent;
    const docId = found.results[0].id;
    const all = (await rpc("tools/call", { name: "get_document_highlights", arguments: { document_id: docId } })).result.structuredContent;
    expect(all.results.length).toBe(2);
  });

  test("bad arguments and unknown names are reported, not thrown", async () => {
    expect((await rpc("tools/call", { name: "search_highlights", arguments: { limit: 0 } })).result).toMatchObject({ isError: true });
    expect((await rpc("tools/call", { name: "get_document_highlights", arguments: {} })).result).toMatchObject({ isError: true });
    expect((await rpc("tools/call", { name: "drop_tables", arguments: {} })).error.code).toBe(-32602);
    expect((await rpc("resources/list")).error.code).toBe(-32601);
    expect((await rpc("ping")).result).toEqual({});
  });

  test("notifications get 202; anything a browser could send cross-site is refused", async () => {
    expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "http://evil.example" })).status).toBe(403);
    expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post("{not json")).status).toBe(400);
    expect((await handleMcp(sql, new Request("http://x/mcp"), "test")).status).toBe(405);
  });

  test("A7: searching and every MCP call above wrote nothing", async () => {
    await searchHighlights(sql, opts({ query: "habit" }));
    const after = await sql`SELECT (SELECT count(*) FROM highlights)::int AS h, (SELECT count(*) FROM documents)::int AS d,
                                   (SELECT count(*) FROM ratings)::int AS r, (SELECT count(*) FROM surfacings)::int AS s`;
    expect(after).toEqual(before);
    expect((after as any)[0].s).toBe(0);
  });
});
