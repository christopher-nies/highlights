import { describe, expect, test } from "bun:test";
import { GEM_WEIGHT, noteGem, pickWeighted } from "../src/model";

describe("C13: the reader's gem mark", () => {
  test("`*` and `* why` are gems; `why *`, `*5 why` and `**bold**` are plain text; the mark is stripped from the note", () => {
    expect(noteGem("*")).toEqual({ gem: true, text: null });
    expect(noteGem("* why")).toEqual({ gem: true, text: "why" });
    expect(noteGem("  *\n second line ")).toEqual({ gem: true, text: "second line" });
    expect(noteGem("why *")).toEqual({ gem: false, text: "why *" });
    expect(noteGem("*5 why")).toEqual({ gem: false, text: "*5 why" });
    expect(noteGem("**bold** idea")).toEqual({ gem: false, text: "**bold** idea" });
    expect(noteGem(null)).toEqual({ gem: false, text: null });
  });
});

describe("C15: weighted daily pick", () => {
  // a small seeded generator, so the 1,000 days are the same on every run
  const seeded = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

  test("over 1,000 simulated days gems beat unmarked rows, and every row shows at least once", () => {
    const rows = [...Array(20)].map((_, i) => ({ id: i, gem: i < 3, lastDay: null as string | null }));
    const shown = new Array(20).fill(0);
    const rng = seeded(7);
    for (let k = 0; k < 1000; k++) {
      const day = new Date(Date.UTC(2027, 0, 1 + k)).toISOString().slice(0, 10);
      const id = pickWeighted(rows, day, rng)!;
      shown[id]++;
      rows[id].lastDay = day;
    }
    const avg = (a: number, b: number) => (shown.slice(a, b).reduce((x, y) => x + y, 0) / (b - a));
    expect(avg(0, 3)).toBeGreaterThan(2 * avg(3, 20));
    expect(Math.min(...shown)).toBeGreaterThan(0);
  });

  test("an even draw goes to the gem, a tie to the one shown longest ago; nothing has zero chance", () => {
    const even = () => 0.5;
    expect(pickWeighted([{ id: 1, gem: false, lastDay: null }, { id: 2, gem: true, lastDay: null }], "2027-01-01", even)).toBe(2);
    expect(pickWeighted([{ id: 1, gem: false, lastDay: "2026-12-01" }, { id: 2, gem: false, lastDay: "2026-12-01" }, { id: 3, gem: false, lastDay: "2026-06-01" }], "2027-01-01", even)).toBe(3);
    expect(pickWeighted([{ id: 9, gem: false, lastDay: "2026-12-31" }], "2027-01-01", even)).toBe(9);
    expect(pickWeighted([], "2027-01-01")).toBeNull();
    expect(GEM_WEIGHT).toBe(8);
  });
});
