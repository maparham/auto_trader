import { describe, it, expect } from "vitest";
import { completionAnchor, completionsFor } from "./complete";
import type { ExprInstance } from "./catalog";

describe("completionsFor", () => {
  it("suggests candle fields after 'candle.'", () => {
    const opts = completionsFor("candle.", 7).map((o) => o.label);
    expect(opts).toContain("close");
    expect(opts).toContain("wickTop");
    expect(opts).not.toContain("EMA");
  });
  it("carries a detail on each candle field, like every other entry kind", () => {
    const opts = completionsFor("candle.", 7);
    expect(opts.every((o) => o.detail)).toBe(true);
    expect(opts.find((o) => o.label === "body")?.detail).toMatch(/signed/);
  });
  it("suggests timeframes after '@'", () => {
    const opts = completionsFor("EMA(9)@", 7).map((o) => o.label);
    expect(opts).toContain("4H");
    expect(opts).toContain("D");
  });
  it("offers the built-in derived timeframes after '@'", () => {
    const opts = completionsFor("close@2", 7).map((o) => o.label);
    expect(opts).toContain("2W");
    expect(opts).toContain("2M");
    const all = completionsFor("close@", 6).map((o) => o.label);
    for (const tf of ["3m", "2W", "3W", "6W", "1M", "2M", "3M", "1Y"]) expect(all).toContain(tf);
    expect(new Set(all).size).toBe(all.length);
  });
  it("lists '@' timeframes in duration order, saved custom ones included", async () => {
    const { MemStorage } = await import("../testMemStorage");
    const g = globalThis as { localStorage?: unknown };
    const prev = g.localStorage;
    const mem = new MemStorage();
    mem.setItem("auto-trader.customResolutions", JSON.stringify(["HOUR_6"]));
    g.localStorage = mem;
    try {
      const all = completionsFor("close@", 6).map((o) => o.label);
      expect(all).toEqual([
        "3m", "5m", "15m", "30m", "1H", "4H", "6H", "D", "W", "2W", "3W", "1M", "6W", "2M", "3M", "1Y",
      ]);
      // CM6 re-sorts equal scores by label, so the order must ride on boost.
      const boosts = completionsFor("close@", 6).map((o) => o.boost ?? 0);
      expect(boosts.every((v, i) => i === 0 || v < boosts[i - 1])).toBe(true);
    } finally {
      g.localStorage = prev;
    }
  });
  it("ranks indicators by prefix on a bare word", () => {
    const opts = completionsFor("EM", 2).map((o) => o.label);
    expect(opts[0]).toBe("EMA");
  });
  it("offers conditions on a bare prefix", () => {
    const labels = completionsFor("cou", 3).map((o) => o.label);
    expect(labels).toContain("count");
  });
  it("offers barsSinceEntry", () => {
    const labels = completionsFor("bars", 4).map((o) => o.label);
    expect(labels).toContain("barsSinceEntry");
  });
  it("offers ATR% for the prefix ATR and keeps matching after the %", () => {
    expect(completionsFor("ATR", 3).map((o) => o.label)).toEqual(
      expect.arrayContaining(["ATR", "ATR%"]),
    );
    // Typing the % must keep the word anchored at 0 (replace, not append) and
    // rank the now-exact ATR% first instead of dropping to the empty prefix.
    expect(completionAnchor("ATR%", 4)).toBe(0);
    expect(completionsFor("ATR%", 4)[0].label).toBe("ATR%");
  });
});

describe("infix cross completions", () => {
  it("offers x> and x< on the x prefix, ranked first", () => {
    const opts = completionsFor("EMA(9) x", 8);
    const labels = opts.map((o) => o.label);
    // prefix rank 3 beats everything; localeCompare tie-break puts x< first
    expect(labels[0]).toBe("x<");
    expect(labels[1]).toBe("x>");
  });

  it("selects the placeholder operand of the inserted operator", () => {
    // Regression pin for the anchor: it is derived from the operator's own
    // length, so accepting "x>" always lands the selection on "EMA(50)".
    const from = completionAnchor("EMA(9) x", 8)!;
    const cand = completionsFor("EMA(9) x", 8).find((c) => c.label === "x>")!;
    let spec: {
      changes: { from: number; to: number; insert: string };
      selection: { anchor: number; head: number };
    } | undefined;
    const view = { dispatch: (s: typeof spec) => { spec = s; } };
    // `apply` is a CM6 dispatch callback; drive it with a stub view rather than
    // standing up a live EditorView just to read back the selection.
    (cand.apply as (v: unknown, c: unknown, f: number, t: number) => void)(view, cand, from, 8);
    expect(spec!.changes.insert).toBe("x> EMA(50)");
    expect(
      spec!.changes.insert.slice(
        spec!.selection.anchor - from,
        spec!.selection.head - from,
      ),
    ).toBe("EMA(50)");
  });

  it("offers the boolean keywords after a complete condition", () => {
    // Trailing space -> no word prefix -> every candidate is offered; the
    // point is that and/or/not are IN the candidate set at all.
    const labels = completionsFor("candle.close > EMA(9) ", 22).map((o) => o.label);
    expect(labels).toContain("AND");
    expect(labels).toContain("OR");
    expect(labels).toContain("NOT");
  });

  it("ranks AND first on the bare prefix 'an' (case-insensitive)", () => {
    const opts = completionsFor("an", 2);
    expect(opts[0].label).toBe("AND");
    expect(opts[0].detail).toBe("Both conditions must hold");
  });

  it("inserts a boolean keyword with a trailing space and no selection", () => {
    const cand = completionsFor("an", 2).find((c) => c.label === "AND")!;
    expect(cand.apply).toBe("AND ");
  });

  it("keeps the infix operators in the bare-word candidate set", () => {
    const labels = completionsFor("", 0).map((o) => o.label);
    expect(labels).toContain("x>");
    expect(labels).toContain("crossAbove");
  });
});

describe("chart indicator instance references", () => {
  const instances: ExprInstance[] = [
    { id: "SLOPE", outputs: ["9", "accel9"], timeframe: null, detail: "SMA · % / hour" },
  ];

  it("completes instance references from the live chart", () => {
    const opts = completionsFor("SLO", 3, { instances }).map((c) => c.label);
    expect(opts).toContain("SLOPE.9");
    expect(opts).toContain("SLOPE.accel9");
  });

  it("offers no instance references when the chart has none", () => {
    const opts = completionsFor("SLO", 3, { instances: [] }).map((c) => c.label);
    expect(opts.every((l) => !l.includes("."))).toBe(true);
  });

  it("ranks chart instances below the static catalog", () => {
    const opts = completionsFor("slo", 3, { instances });
    // `slope` (the wrapper) is a catalog prefix match and must outrank a ref.
    expect(opts[0].label).toBe("slope");
    const ref = opts.find((c) => c.label === "SLOPE.9");
    expect(ref?.section).toEqual({ name: "Chart indicators", rank: 2 });
    expect(ref!.boost!).toBeLessThan(0);
  });

  it("filters outputs after the dot, keeping the whole ref as the label", () => {
    const opts = completionsFor("SLOPE.acc", 9, { instances }).map((c) => c.label);
    expect(opts).toEqual(["SLOPE.accel9"]);
  });

  it("offers a bare RSI pane's divergence outputs after the dot", () => {
    const rsi: ExprInstance[] = [
      { id: "RSI", outputs: ["value", "bullDiv", "bearDiv", "hBullDiv", "hBearDiv"], timeframe: null, detail: "" },
    ];
    const labels = completionsFor("RSI.", 4, { instances: rsi }).map((c) => c.label);
    expect(labels).toEqual(expect.arrayContaining(["RSI.bullDiv", "RSI.hBullDiv", "RSI.value"]));
  });

  it("completes a dotted pct output prefix", () => {
    const atr: ExprInstance[] = [
      { id: "ATR1", outputs: ["14", "14.to%"], timeframe: null, detail: "RMA" },
    ];
    const labels = (doc: string) =>
      completionsFor(doc, doc.length, { instances: atr }).map((c) => c.label);
    expect(labels("ATR1.")).toEqual(expect.arrayContaining(["ATR1.14", "ATR1.14.to%"]));
    expect(labels("ATR1.14.t")).toContain("ATR1.14.to%");
    // The typed % must stay part of the match, not break it.
    expect(labels("ATR1.14.to%")).toContain("ATR1.14.to%");
    // The anchor must cover the whole typed ref so accepting REPLACES it.
    expect(completionAnchor("ATR1.14.t", 9, { instances: atr })).toBe(0);
    expect(completionAnchor("ATR1.14.to%", 11, { instances: atr })).toBe(0);
  });

  // The label already carries the LENGTH, so the detail spends itself on what
  // the label cannot show: the MA kind and the units, in the same words the
  // chart legend and the settings modal use.
  it("shows the pane's MA kind and units as the detail, not a constant string", () => {
    const opts = completionsFor("SLOPE.", 6, { instances });
    expect(opts.map((c) => c.detail)).toEqual(["SMA · % / hour", "SMA · % / hour"]);
  });

  it("keeps a pinned pane's timeframe visible alongside the settings summary", () => {
    const pinned: ExprInstance[] = [
      { id: "SLOPE", outputs: ["9"], timeframe: "4H", detail: "EMA · Price / bar" },
    ];
    const opts = completionsFor("SLOPE.", 6, { instances: pinned });
    expect(opts.map((c) => c.detail)).toEqual(["EMA · Price / bar @4H"]);
  });

  it("offers a #-bearing instance id", () => {
    const withHash: ExprInstance[] = [
      { id: "SLOPE#a1b2c3", outputs: ["9"], timeframe: "4H", detail: "EMA · % / bar" },
    ];
    const opts = completionsFor("SLOPE#a1b2c3.", 13, { instances: withHash });
    expect(opts.map((c) => c.label)).toEqual(["SLOPE#a1b2c3.9"]);
  });
});

describe("completionAnchor", () => {
  const instances: ExprInstance[] = [
    { id: "SLOPE#a1b2c3", outputs: ["9"], timeframe: null },
  ];

  it("anchors a dotted ref at the start of the instance id", () => {
    expect(completionAnchor("SLOPE#a1b2c3.slo", 16, { instances })).toBe(0);
  });

  it("anchors a partially typed #-bearing id at its start", () => {
    expect(completionAnchor("EMA(9) > SLOPE#a1", 17, { instances })).toBe(9);
  });

  it("still anchors a plain word at the word start", () => {
    expect(completionAnchor("EMA(9) > sl", 11)).toBe(9);
  });

  it("still anchors candle fields after the dot", () => {
    expect(completionAnchor("candle.cl", 9)).toBe(7);
  });

  it("still anchors a timeframe after the @", () => {
    expect(completionAnchor("EMA(9)@4", 8)).toBe(7);
  });
});

describe("instance-vs-candle precedence in the dot branch", () => {
  // The `candle.` branch matches on a bare suffix, so a pane whose id ENDS in
  // "candle" would otherwise be served candle fields instead of its outputs.
  // The instance branch runs first, and only when the base is a real pane.
  const instances: ExprInstance[] = [
    { id: "MYcandle", outputs: ["slope0"], timeframe: null },
  ];

  it("prefers the pane's outputs when the base names a real instance", () => {
    const opts = completionsFor("MYcandle.", 9, { instances }).map((c) => c.label);
    expect(opts).toEqual(["MYcandle.slope0"]);
    expect(opts).not.toContain("close");
  });

  it("anchors that ref at the start of the pane id, not after the dot", () => {
    expect(completionAnchor("MYcandle.", 9, { instances })).toBe(0);
  });

  it("still falls through to candle fields when the base is not an instance", () => {
    const opts = completionsFor("MYcandle.cl", 11, { instances: [] }).map((c) => c.label);
    expect(opts).toContain("close");
    expect(completionAnchor("MYcandle.cl", 11, { instances: [] })).toBe(9);
  });
});

describe("custom timeframe completions", () => {
  it("offers the saved custom timeframes after '@'", async () => {
    const { MemStorage } = await import("../testMemStorage");
    const g = globalThis as { localStorage?: unknown };
    const prev = g.localStorage;
    const mem = new MemStorage();
    mem.setItem("auto-trader.customResolutions", JSON.stringify(["HOUR_6"]));
    g.localStorage = mem;
    try {
      const opts = completionsFor("EMA(9)@6", 8);
      expect(opts.map((o) => o.label)).toContain("6H");
      expect(opts.find((o) => o.label === "6H")?.detail).toBe("HOUR_6");
    } finally {
      g.localStorage = prev;
    }
  });

  it("offers custom timeframes canonical, deduped and without junk", async () => {
    const { MemStorage } = await import("../testMemStorage");
    const g = globalThis as { localStorage?: unknown };
    const prev = g.localStorage;
    const mem = new MemStorage();
    mem.setItem(
      "auto-trader.customResolutions",
      JSON.stringify(["MINUTE_120", "HOUR_4", "junk"]),
    );
    g.localStorage = mem;
    try {
      const baseline = completionsFor("EMA(9)@", 7);
      mem.setItem("auto-trader.customResolutions", JSON.stringify([]));
      const without = completionsFor("EMA(9)@", 7);
      mem.setItem(
        "auto-trader.customResolutions",
        JSON.stringify(["MINUTE_120", "HOUR_4", "junk"]),
      );
      const had = new Set(without.map((o) => o.label));
      const added = baseline.filter((o) => !had.has(o.label));
      expect(added.map((o) => [o.label, o.detail])).toEqual([["2H", "HOUR_2"]]);
      expect(baseline.map((o) => o.label)).not.toContain("junk");
    } finally {
      g.localStorage = prev;
    }
  });
});

describe("completionsFor picked lines", () => {
  it("offers picked lines in their own section", () => {
    const lines = { L1: { epic: "US100", broker: "capital", timeframe: "HOUR", t1: 1, p1: 1, t2: 2, p2: 2, slope: 1, tRef: 3, pRef: 3 } };
    const out = completionsFor("candle.close > L", 16, { lines });
    const c = out.find((x) => x.label === "L1");
    // tfLabel("HOUR") is "1H", the same spelling the @ timeframe list shows.
    expect(c?.detail).toBe("line · US100 · 1H");
    expect(c?.section).toEqual({ name: "Picked lines", rank: 3 });
  });

  it("filters picked lines by prefix", () => {
    const l = { epic: "US100", broker: "capital", timeframe: "HOUR", t1: 1, p1: 1, t2: 2, p2: 2, slope: 1, tRef: 3, pRef: 3 };
    const out = completionsFor("EM", 2, { lines: { L1: l } });
    expect(out.find((x) => x.label === "L1")).toBeUndefined();
  });
});
