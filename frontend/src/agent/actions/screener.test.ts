// @vitest-environment jsdom
// jsdom: ./chart pulls in klinecharts, which reads `window` on load.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { installMemStorage } from "../../lib/testMemStorage";

installMemStorage();

const screens = vi.hoisted(() => ({
  listScreens: vi.fn(),
  startScreen: vi.fn(),
  pollScreen: vi.fn(),
  cancelScreen: vi.fn(),
  saveScreen: vi.fn(),
}));
const impersonating = vi.hoisted(() => ({ on: false }));
vi.mock("../../lib/impersonation", () => ({ isImpersonating: () => impersonating.on }));
vi.mock("../../lib/screens", async (orig) => ({ ...(await orig<typeof import("../../lib/screens")>()), ...screens }));
vi.mock("../../lib/indicators", async (orig) => ({
  ...(await orig<typeof import("../../lib/indicators")>()),
  liveExprInstances: () => [],
}));

import { clearRegistryForTest, invokeAction } from "../registry";
import { registerScreenerActions, setScreenerEnvProvider } from "./screener";
import { setFocusedChartProvider, type FocusedChart } from "./chart";
import { getScreenerDraft, resetScreenerDrafts } from "../../lib/screenerDraft";

const CTX = () => ({ progress: vi.fn(), signal: new AbortController().signal });
const RESULT = {
  matches: [{ epic: "GOLD", bar_time: 1, columns: { rsi: 25 } }],
  skipped: [{ epic: "OIL", reason: "no data" }],
  stats: { symbols: 3, matched: 1, skipped: 1, ms: 10 },
};
const SAVED = {
  id: "s1", name: "Oversold", broker: "capital", resolution: "HOUR_4", symbols: ["US500"],
  expression: "RSI(14) < 30", columns: [], indicators: {}, source: "list" as const,
  includeOpenBar: false, created_at: 0, updated_at: 0,
};

beforeEach(() => {
  clearRegistryForTest();
  resetScreenerDrafts();
  vi.clearAllMocks();
  setFocusedChartProvider(() => ({ chart: {}, broker: "capital", epic: "GOLD", cellId: "c1" }) as unknown as FocusedChart);
  impersonating.on = false;
  setScreenerEnvProvider(() => ({
    tabs: [{ id: "t1", epics: ["GOLD", "OIL"] }, { id: "t2", epics: ["GOLD", "EURUSD"] }],
    priceSide: "bid", hasPanel: true,
  }));
  screens.saveScreen.mockImplementation(async (name: string, d: object, id?: string) =>
    ({ ...d, id: id ?? "new1", name, created_at: 0, updated_at: 0 }));
  screens.listScreens.mockResolvedValue([SAVED, { ...SAVED, id: "s2", broker: "other" }]);
  screens.startScreen.mockResolvedValue({ jobId: "j1", total: 3 });
  screens.pollScreen.mockResolvedValue({ status: "done", done: 3, total: 3, result: RESULT });
  screens.cancelScreen.mockResolvedValue(undefined);
  registerScreenerActions();
});

describe("screen actions", () => {
  it("list returns only the focused broker's screens", async () => {
    const out = (await invokeAction("screen.list", {}, CTX())) as Array<{ id: string }>;
    expect(out.map((s) => s.id)).toEqual(["s1"]);
  });

  it("run with no symbols screens every open tab and fills the draft", async () => {
    const out = (await invokeAction("screen.run", { resolution: "4H", expression: "RSI(14) < 30" }, CTX())) as any;
    const [draft, side] = screens.startScreen.mock.calls[0];
    expect(draft.symbols).toEqual(["GOLD", "OIL", "EURUSD"]);
    expect(draft.resolution).toBe("HOUR_4");
    expect(draft.source).toBe("allTabs");
    expect(draft.includeOpenBar).toBe(true);
    expect(side).toBe("bid");
    expect(out.stats.matched).toBe(1);
    expect(out.inPanel).toBe(true);
    const d = getScreenerDraft("capital");
    expect(d.source).toBe("allTabs");
    expect(d.expression).toBe("RSI(14) < 30");
    expect(d.result).toEqual(RESULT);
    expect(d.ranSpec).toEqual({ columns: [], resolution: "HOUR_4" });
    expect(d.currentId).toBeNull();
  });

  it("run with a symbol list stores it as the draft's list", async () => {
    await invokeAction("screen.run", { resolution: "1D", expression: "close > 1", symbols: ["A", "B", "A"] }, CTX());
    expect(screens.startScreen.mock.calls[0][0].symbols).toEqual(["A", "B"]);
    const d = getScreenerDraft("capital");
    expect(d.source).toBe("list");
    expect(d.symbolsText).toBe("A, B");
  });

  it("runs a saved screen as saved and loads it into the draft", async () => {
    await invokeAction("screen.run", { screenId: "s1", expression: "ignored" }, CTX());
    const draft = screens.startScreen.mock.calls[0][0];
    expect(draft.symbols).toEqual(["US500"]);
    expect(draft.expression).toBe("RSI(14) < 30");
    expect(draft.includeOpenBar).toBe(false);
    const d = getScreenerDraft("capital");
    expect(d.currentId).toBe("s1");
    expect(d.name).toBe("Oversold");
  });

  it("refuses another broker's screen, bad timeframes and a missing condition", async () => {
    await expect(invokeAction("screen.run", { screenId: "s2" }, CTX())).rejects.toThrow(/no saved screen/);
    await expect(invokeAction("screen.run", { resolution: "1m", expression: "x" }, CTX())).rejects.toThrow(/resolution/);
    await expect(invokeAction("screen.run", { resolution: "1D" }, CTX())).rejects.toThrow(/expression/);
    expect(screens.startScreen).not.toHaveBeenCalled();
  });

  it("a done job with no result fails instead of polling forever", async () => {
    screens.pollScreen.mockResolvedValue({ status: "done", done: 3, total: 3, result: null });
    await expect(invokeAction("screen.run", { resolution: "1D", expression: "close > 1" }, CTX())).rejects.toThrow(/no result/);
  });

  it("a failed job cancels it and leaves the draft alone", async () => {
    screens.pollScreen.mockResolvedValue({ status: "error", done: 0, total: 3, result: null, error: "boom" });
    await expect(invokeAction("screen.run", { resolution: "1D", expression: "close > 1" }, CTX())).rejects.toThrow(/boom/);
    expect(screens.cancelScreen).toHaveBeenCalledWith("j1");
    expect(getScreenerDraft("capital").expression).toBe("");
  });

  it("with no panel (phone) and no symbols, asks for a list", async () => {
    setScreenerEnvProvider(() => ({ tabs: [], priceSide: "mid", hasPanel: false }));
    await expect(invokeAction("screen.run", { resolution: "1D", expression: "close > 1" }, CTX())).rejects.toThrow(/list of epics/);
    const out = (await invokeAction("screen.run", { resolution: "1D", expression: "close > 1", symbols: ["A"] }, CTX())) as any;
    expect(out.inPanel).toBe(false);
  });

  it("group puts the assistant's groups on the last result, dropping epics not in it", async () => {
    await invokeAction("screen.run", { resolution: "1D", expression: "close > 1", columns: [{ name: "rsi", expression: "RSI(14)" }] }, CTX());
    const out = (await invokeAction("screen.group", {
      column: "rsi", groups: [{ name: "Metals", epics: ["GOLD", "SILVER"] }],
    }, CTX())) as any;
    expect(out).toEqual({ groups: [{ name: "Metals", matches: 1 }], other: 0, notInResult: ["SILVER"] });
    expect(getScreenerDraft("capital").groups).toEqual({ column: "rsi", groups: [{ name: "Metals", epics: ["GOLD"] }] });
    // A new run drops them.
    await invokeAction("screen.run", { resolution: "1D", expression: "close > 1" }, CTX());
    expect(getScreenerDraft("capital").groups).toBeNull();
  });

  it("group refuses with no run, an unknown column, or no matching epic", async () => {
    await expect(invokeAction("screen.group", { column: "rsi", groups: [{ name: "A", epics: ["GOLD"] }] }, CTX()))
      .rejects.toThrow(/run a screen first/);
    await invokeAction("screen.run", { resolution: "1D", expression: "close > 1", columns: [{ name: "rsi", expression: "RSI(14)" }] }, CTX());
    await expect(invokeAction("screen.group", { column: "chg", groups: [{ name: "A", epics: ["GOLD"] }] }, CTX()))
      .rejects.toThrow(/one of rsi/);
    await expect(invokeAction("screen.group", { column: "rsi", groups: [{ name: "A", epics: ["OIL"] }] }, CTX()))
      .rejects.toThrow(/none of these epics/);
    await expect(invokeAction("screen.group", { column: "rsi", groups: [{ name: " ", epics: ["GOLD"] }] }, CTX()))
      .rejects.toThrow(/needs a name/);
  });

  it("save stores the last run as a new screen and points the draft at it", async () => {
    await invokeAction("screen.run", { resolution: "4H", expression: "RSI(14) < 30" }, CTX());
    const out = (await invokeAction("screen.save", { name: "Oversold 4H" }, CTX())) as any;
    expect(out).toEqual({ id: "new1", name: "Oversold 4H", overwritten: false });
    const [name, draft, id] = screens.saveScreen.mock.calls[0];
    expect(name).toBe("Oversold 4H");
    expect(id).toBeUndefined();
    expect(draft).toMatchObject({ source: "allTabs", symbols: ["GOLD", "OIL", "EURUSD"], resolution: "HOUR_4", includeOpenBar: true });
    expect(getScreenerDraft("capital")).toMatchObject({ currentId: "new1", name: "Oversold 4H" });
  });

  it("save over a screen keeps its name unless given one", async () => {
    await invokeAction("screen.run", { resolution: "1D", expression: "close > 1", symbols: ["A", "B"] }, CTX());
    const out = (await invokeAction("screen.save", { screenId: "s1" }, CTX())) as any;
    expect(out).toEqual({ id: "s1", name: "Oversold", overwritten: true });
    expect(screens.saveScreen.mock.calls[0][1]).toMatchObject({ source: "list", symbols: ["A", "B"] });
  });

  it("save refuses with nothing run, without a name, another broker's screen, or while impersonating", async () => {
    await expect(invokeAction("screen.save", { name: "x" }, CTX())).rejects.toThrow(/run a screen first/);
    await invokeAction("screen.run", { resolution: "1D", expression: "close > 1" }, CTX());
    await expect(invokeAction("screen.save", {}, CTX())).rejects.toThrow(/name/);
    await expect(invokeAction("screen.save", { screenId: "s2" }, CTX())).rejects.toThrow(/no saved screen/);
    impersonating.on = true;
    await expect(invokeAction("screen.save", { name: "x" }, CTX())).rejects.toThrow(/another user/);
    expect(screens.saveScreen).not.toHaveBeenCalled();
  });

  it("save and group are left out on the phone (no saving, no panel)", async () => {
    clearRegistryForTest();
    registerScreenerActions({ save: false });
    await expect(invokeAction("screen.save", { name: "x" }, CTX())).rejects.toThrow();
    await expect(invokeAction("screen.group", { column: "rsi", groups: [] }, CTX())).rejects.toThrow();
  });

  it("group merges same-named groups, folds \"other\" into Other, and keeps each epic once", async () => {
    screens.pollScreen.mockResolvedValue({ status: "done", done: 3, total: 3, result: {
      ...RESULT,
      matches: ["GOLD", "SILVER", "OIL", "GAS"].map((epic) => ({ epic, bar_time: 1, columns: { rsi: 1 } })),
    } });
    await invokeAction("screen.run", { resolution: "1D", expression: "close > 1", columns: [{ name: "rsi", expression: "RSI(14)" }] }, CTX());
    const out = (await invokeAction("screen.group", { column: "rsi", groups: [
      { name: "Metals", epics: ["GOLD"] }, { name: "metals", epics: ["SILVER", "GOLD"] },
      { name: "Energy", epics: ["GOLD"] }, { name: "other", epics: ["OIL"] },
    ] }, CTX())) as any;
    expect(getScreenerDraft("capital").groups!.groups).toEqual([
      { name: "Metals", epics: ["GOLD", "SILVER"] }, { name: "Other", epics: ["OIL"] },
    ]);
    expect(out.groups).toEqual([{ name: "Metals", matches: 2 }, { name: "Other", matches: 1 }]);
  });
});
