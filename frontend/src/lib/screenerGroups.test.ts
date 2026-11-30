import { describe, expect, it } from "vitest";
import { colorClamp, divergingColor, groupStats, squarify } from "./screenerGroups";

const m = (epic: string, v: number | null) => ({ epic, bar_time: 1, columns: { Chg: v } });

describe("groupStats", () => {
  it("averages each group, puts the rest under Other, and sorts by average", () => {
    const out = groupStats(
      [m("A", 4), m("B", 2), m("C", -3), m("D", null), m("E", 1)],
      { column: "Chg", groups: [{ name: "Down", epics: ["C", "D", "ZZ"] }, { name: "Up", epics: ["A", "B", "A"] }, { name: "Gone", epics: ["ZZ"] }] },
    );
    expect(out.map((g) => [g.name, g.avg, g.up, g.members.length])).toEqual([
      ["Up", 3, 2, 2], ["Other", 1, 1, 1], ["Down", -3, 0, 2],
    ]);
  });

  it("leftovers join an Other group the assistant named itself", () => {
    const out = groupStats([m("A", 1), m("B", 2), m("C", 3)], { column: "Chg", groups: [{ name: "Other", epics: ["A"] }, { name: "X", epics: ["C"] }] });
    expect(out.map((g) => [g.name, g.members.map((x) => x.epic)])).toEqual([["X", ["C"]], ["Other", ["A", "B"]]]);
  });

  it("an epic in two groups stays in the first", () => {
    const out = groupStats([m("A", 1)], { column: "Chg", groups: [{ name: "X", epics: ["A"] }, { name: "Y", epics: ["A"] }] });
    expect(out.map((g) => g.name)).toEqual(["X"]);
  });
});

describe("squarify", () => {
  it("fills the box with areas in proportion to the weights", () => {
    const rs = squarify([6, 6, 4, 3, 2, 2, 1], { x: 0, y: 0, w: 600, h: 400 });
    const area = rs.reduce((a, r) => a + r.w * r.h, 0);
    expect(area).toBeCloseTo(240000, 3);
    expect(rs[0].w * rs[0].h).toBeCloseTo(240000 * 6 / 24, 3);
    for (const r of rs) {
      expect(r.x).toBeGreaterThanOrEqual(-1e-9);
      expect(r.y + r.h).toBeLessThanOrEqual(400 + 1e-9);
      expect(r.x + r.w).toBeLessThanOrEqual(600 + 1e-9);
    }
  });
});

describe("colors", () => {
  it("clamps at the 95th percentile and is gray at zero", () => {
    expect(colorClamp([1, -2, 3, 100])).toBe(100);
    expect(colorClamp(Array.from({ length: 40 }, (_, i) => i + 1))).toBe(39);
    expect(divergingColor(0, 5)).toBe("rgb(228,227,223)");
    expect(divergingColor(5, 5)).toBe("rgb(0,105,92)");
    expect(divergingColor(-50, 5)).toBe("rgb(183,28,28)");
  });
});
