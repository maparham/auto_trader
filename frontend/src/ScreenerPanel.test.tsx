// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./lib/screens", async (orig) => ({
  ...(await orig<typeof import("./lib/screens")>()),
  listScreens: vi.fn(async () => []),
  startScreen: vi.fn(async () => ({ jobId: "j1", total: 2 })),
  cancelScreen: vi.fn(async () => {}),
  saveScreen: vi.fn(async () => ({ id: "new1", name: "x" })),
  deleteScreen: vi.fn(async () => {}),
  pollScreen: vi.fn(async () => ({
    status: "done", done: 2, total: 2,
    result: {
      matches: [{ epic: "AAPL", bar_time: 1_760_000_000_000, columns: { RSI: 28.4 } }],
      skipped: [{ epic: "ZZZ", reason: "no candles" }],
      stats: { symbols: 2, matched: 1, skipped: 1, ms: 40 },
    },
  })),
}));
vi.mock("./components/RuleExpressionInput", () => ({
  default: (p: { value: string; onChange: (v: string) => void; lines?: Record<string, unknown> }) => (
    <textarea aria-label="Condition" data-lines={p.lines ? Object.keys(p.lines).join(",") : "none"}
      value={p.value} onChange={(e) => p.onChange(e.target.value)} />
  ),
}));
vi.mock("./lib/impersonation", () => ({ isImpersonating: vi.fn(() => false) }));
vi.mock("./lib/notify", async (orig) => ({ ...(await orig<typeof import("./lib/notify")>()), toast: vi.fn() }));
vi.mock("./lib/signals", async (orig) => ({
  ...(await orig<typeof import("./lib/signals")>()),
  requestConfirm: vi.fn(),
}));
const chartPanes = {
  live: [] as Array<{ id: string; type: string; calcParams: number[]; extendData: unknown }>,
  editor: [] as Array<{ id: string; outputs: string[]; timeframe: string | null; chartOnly?: boolean }>,
};
vi.mock("./lib/indicators", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/indicators")>()),
  liveExprInstances: vi.fn(() => chartPanes.live),
}));
vi.mock("./backtestSettings/useExprPick", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./backtestSettings/useExprPick")>()),
  useExprInstances: vi.fn(() => chartPanes.editor),
}));
vi.mock("./lib/exprPick", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/exprPick")>()),
  pickedIndicatorToken: vi.fn(() => "RSI.bullDiv"),
  pickedIndicatorChoices: vi.fn(() => null),
}));

import ScreenerPanel from "./ScreenerPanel";
import {
  cancelScreen, deleteScreen, listScreens, pollScreen, saveScreen, startScreen, type Screen,
} from "./lib/screens";
import { isImpersonating } from "./lib/impersonation";
import { requestConfirm, Signal, type ConfirmRequest } from "./lib/signals";
import { EMPTY_SCREENER_DRAFT, resetScreenerDrafts, setScreenerDraft } from "./lib/screenerDraft";
import type { PickedLine } from "./lib/pickedLines";
import { toast } from "./lib/notify";

const DEFAULT_POLL_RESULT = {
  status: "done" as const, done: 2, total: 2,
  result: {
    matches: [{ epic: "AAPL", bar_time: 1_760_000_000_000, columns: { RSI: 28.4 } }],
    skipped: [{ epic: "ZZZ", reason: "no candles" }],
    stats: { symbols: 2, matched: 1, skipped: 1, ms: 40 },
  },
};

// vi.clearAllMocks() only clears call history, not an implementation set via
// mockResolvedValue/mockReturnValue — a test that overrides pollScreen's or
// isImpersonating's behavior would otherwise leak it into every later test.
// Reassign every mock's default behavior here so each test starts the same.
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listScreens).mockResolvedValue([]);
  vi.mocked(startScreen).mockResolvedValue({ jobId: "j1", total: 2 });
  vi.mocked(pollScreen).mockResolvedValue(DEFAULT_POLL_RESULT);
  vi.mocked(cancelScreen).mockResolvedValue(undefined);
  vi.mocked(isImpersonating).mockReturnValue(false);
  vi.mocked(saveScreen).mockResolvedValue({ ...SAVED, id: "new1" });
  vi.mocked(deleteScreen).mockResolvedValue(undefined);
  // The draft store is module-level: without this, one test's draft would
  // be restored into the next test's fresh mount.
  resetScreenerDrafts();
  chartPanes.live = [];
  chartPanes.editor = [];
});
afterEach(cleanup);

const SAVED: Screen = {
  id: "s1", name: "Saved one", broker: "yfinance", resolution: "DAY",
  symbols: ["MSFT"], expression: "RSI(14) < 20", columns: [], indicators: {}, created_at: 0, updated_at: 0,
};

function setup() {
  const onOpen = vi.fn();
  render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={null} priceSide="mid" onOpen={onOpen} onClose={() => {}} />);
  return { onOpen };
}

const fakeController = () => ({
  chart: {},
  indicatorPickArmed: new Signal<boolean>(false),
  indicatorPickResult: new Signal<unknown>(null),
}) as never;

/** Save a NEW screen: Save opens the name field, Enter commits it. */
function saveNew(screenName = "Mine") {
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  const field = screen.getByLabelText("Preset name");
  fireEvent.change(field, { target: { value: screenName } });
  fireEvent.keyDown(field, { key: "Enter" });
}

function fillAndRun(symbols = "AAPL, ZZZ", expression = "RSI(14) < 30") {
  // A new screen starts on All tabs; these tests type their own list.
  fireEvent.click(screen.getByRole("radio", { name: "List" }));
  fireEvent.change(screen.getByLabelText("Symbols"), { target: { value: symbols } });
  fireEvent.change(screen.getByLabelText("Condition"), { target: { value: expression } });
}

describe("ScreenerPanel", () => {
  it("includes the open bar by default, and a saved screen keeps its own choice", async () => {
    // SAVED predates the option, so it judges closed bars only.
    vi.mocked(listScreens).mockResolvedValue([SAVED]);
    setup();
    fillAndRun();
    const box = () => screen.getByLabelText("Include the open bar") as HTMLInputElement;
    expect(box().checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(startScreen).toHaveBeenCalled());
    expect(vi.mocked(startScreen).mock.calls[0][0]).toMatchObject({ includeOpenBar: true });
    const pickScreen = await screen.findByRole("option", { name: "Saved one" });
    fireEvent.change(pickScreen.closest("select")!, { target: { value: "s1" } });
    await waitFor(() => expect(box().checked).toBe(false));
    fireEvent.change(pickScreen.closest("select")!, { target: { value: "" } });
    expect(box().checked).toBe(true);
  });

  it("shows where a matched divergence's pivot is", async () => {
    const pivot = new Date(2026, 9, 22, 16, 0).getTime();
    vi.mocked(pollScreen).mockResolvedValue({
      ...DEFAULT_POLL_RESULT,
      result: {
        ...DEFAULT_POLL_RESULT.result,
        matches: [{ epic: "NVDA", bar_time: 1, columns: {}, divergences: [{ ref: "RSI.bullDiv", pivot, barsAgo: 5 }] }],
      },
    });
    setup();
    fillAndRun("NVDA", "RSI.bullDiv > 0");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByText("NVDA")).toBeTruthy());
    expect(screen.getByText("Divergence")).toBeTruthy();
    expect(screen.getByText("22 Oct 16:00 · 5 bars ago")).toBeTruthy();
  });

  it("runs a screen and lists matches and skipped", async () => {
    const { onOpen } = setup();
    fillAndRun();
    // The result table's columns come from what was actually configured and
    // submitted at Run time, not from whatever the server happens to return.
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByLabelText("Column 1 name"), { target: { value: "RSI" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    expect(vi.mocked(startScreen).mock.calls[0][0]).toMatchObject({
      broker: "yfinance", symbols: ["AAPL", "ZZZ"], expression: "RSI(14) < 30",
    });
    expect(screen.getByText("28.4")).toBeTruthy();
    expect(screen.getByText("1 skipped")).toBeTruthy();
    fireEvent.click(screen.getByText("AAPL"));
    expect(onOpen).toHaveBeenCalledWith("AAPL", "DAY");
  });

  it("disables Run with no symbols", () => {
    setup();
    expect((screen.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the server error when a job fails", async () => {
    vi.mocked(pollScreen).mockResolvedValue({
      status: "error", done: 0, total: 2, result: null, error: "boom",
    });
    setup();
    fillAndRun("AAPL");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByText("boom")).toBeTruthy());
  });

  it("is read-only while impersonating: shows the note and disables Run/Save", () => {
    vi.mocked(isImpersonating).mockReturnValue(true);
    setup();
    fillAndRun("AAPL");
    expect(screen.getByText("Read-only while viewing as another user.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("Cancel stops the running job and clears progress", async () => {
    vi.mocked(pollScreen).mockResolvedValue({ status: "running", done: 1, total: 2, result: null });
    setup();
    fillAndRun("AAPL");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancelScreen).toHaveBeenCalledWith("j1");
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.getByRole("button", { name: "Run" })).toBeTruthy();

    // The superseded poll loop wakes once more (POLL_MS later) and cancels its
    // job again. Wait for it here, or that call lands in a later test.
    await waitFor(() => expect(cancelScreen).toHaveBeenCalledTimes(2), { timeout: 2000 });
  });

  it("shows matches while the run goes, and keeps them on Cancel", async () => {
    vi.mocked(pollScreen).mockResolvedValue({
      status: "running", done: 1, total: 2, result: null,
      partial: { matches: [{ epic: "AAPL", bar_time: 1_760_000_000_000, columns: {} }], skipped: [] },
    });
    setup();
    fillAndRun("AAPL, MSFT");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    expect(screen.getByText(/1 of 1 match so far/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("AAPL")).toBeTruthy();
    expect(screen.getByText(/1 of 1 match\. Stopped early/)).toBeTruthy();

    // The superseded poll loop wakes once more (POLL_MS later) and cancels its
    // job again. Wait for it here, or that call lands in a later test.
    await waitFor(() => expect(cancelScreen).toHaveBeenCalledTimes(2), { timeout: 2000 });
  });

  it("sends only one startScreen call on a double-click", async () => {
    setup();
    fillAndRun("AAPL");
    const runBtn = screen.getByRole("button", { name: "Run" });
    fireEvent.click(runBtn);
    fireEvent.click(runBtn);
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    expect(startScreen).toHaveBeenCalledTimes(1);
  });

  it("row click navigates at the resolution the run actually used, not a later edit", async () => {
    const { onOpen } = setup();
    fillAndRun();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    // Changing the timeframe AFTER the run must not retarget the result rows.
    fireEvent.change(screen.getByLabelText("Timeframe"), { target: { value: "HOUR_4" } });
    fireEvent.click(screen.getByText("AAPL"));
    expect(onOpen).toHaveBeenCalledWith("AAPL", "DAY");
  });

  // Fix round 2, finding 1: React.StrictMode mounts, runs effect cleanup, then
  // remounts. The unmount cleanup used to set a `disposedRef` boolean true and
  // never reset it on remount, so every Run after that synthetic cycle hit the
  // "disposed" branch and never re-enabled itself. A real app always renders
  // under StrictMode in dev (main.tsx), so this must work there too.
  it("runs successfully inside React.StrictMode", async () => {
    render(
      <StrictMode>
        <ScreenerPanel brokerId="yfinance" tabs={[]} controller={null} priceSide="mid" onOpen={() => {}} onClose={() => {}} />
      </StrictMode>,
    );
    fillAndRun("AAPL");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    expect(cancelScreen).not.toHaveBeenCalled();
  });

  // Fix round 2, finding 2: while startScreen's POST is still pending, jobRef is
  // null, so load() couldn't cancel anything and just re-enabled Run under the
  // newly loaded screen. When the stale POST then resolved, it used to write its
  // jobId/ranSpec/progress under that new screen, and a second Run could race it.
  it("load() during the startScreen POST window cancels the superseded job and renders nothing from it", async () => {
    const savedScreen: Screen = {
      id: "s1",
      name: "Saved one",
      broker: "yfinance",
      resolution: "DAY",
      symbols: ["MSFT"],
      expression: "RSI(14) < 20",
      columns: [],
      indicators: {},
      created_at: 0,
      updated_at: 0,
    };
    vi.mocked(listScreens).mockResolvedValue([savedScreen]);
    let resolveStart!: (v: { jobId: string; total: number }) => void;
    vi.mocked(startScreen).mockReturnValue(new Promise((res) => { resolveStart = res; }));
    setup();
    await waitFor(() => expect(screen.getByRole("option", { name: "Saved one" })).toBeTruthy());
    fillAndRun("AAPL");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    // Load a saved screen while the Run above is still waiting on its POST.
    fireEvent.change(screen.getByLabelText("Presets"), { target: { value: "s1" } });
    resolveStart({ jobId: "j1", total: 2 });
    await waitFor(() => expect(cancelScreen).toHaveBeenCalledWith("j1"));
    expect(screen.queryByText("AAPL")).toBeNull();
  });

  it("a second Enter while the first save is in flight does not save twice", async () => {
    let resolveSave: (v: Screen) => void = () => {};
    vi.mocked(saveScreen).mockReturnValue(new Promise((res) => { resolveSave = res; }));
    render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={null} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText("Condition"), { target: { value: "RSI(14) < 30" } });
    saveNew();
    fireEvent.keyDown(screen.getByLabelText("Preset name"), { key: "Enter" });
    expect(saveScreen).toHaveBeenCalledTimes(1);
    resolveSave({ ...SAVED, id: "new1" });
    await waitFor(() => expect(screen.queryByLabelText("Preset name")).toBeNull());
  });

  it("Save records the symbol source, and loading an All-tabs screen restores it", async () => {
    vi.mocked(listScreens).mockResolvedValue([SAVED, { ...SAVED, id: "s2", name: "Tabs one", source: "allTabs" }]);
    const tabs = [{ id: "t1", epics: ["AAPL"] }];
    render(<ScreenerPanel brokerId="yfinance" tabs={tabs} controller={null} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText("Condition"), { target: { value: "RSI(14) < 30" } });
    fireEvent.click(screen.getByRole("radio", { name: "All tabs" }));
    saveNew();
    await waitFor(() => expect(saveScreen).toHaveBeenCalled());
    expect(vi.mocked(saveScreen).mock.calls[0][1]).toMatchObject({ source: "allTabs", symbols: ["AAPL"] });
    // "Selected tabs" is saved as a list: tab ids do not travel.
    fireEvent.click(screen.getByRole("radio", { name: "Selected tabs" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveScreen).toHaveBeenCalledTimes(2));
    expect(vi.mocked(saveScreen).mock.calls[1][1].source).toBe("list");
    // Loading restores All tabs; a row without a source is a list; a new
    // screen starts on All tabs.
    await waitFor(() => expect(screen.getByRole("option", { name: "Tabs one" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Presets"), { target: { value: "s2" } });
    expect(screen.getByRole("radio", { name: "All tabs" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.change(screen.getByLabelText("Presets"), { target: { value: "s1" } });
    expect(screen.getByRole("radio", { name: "List" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.change(screen.getByLabelText("Presets"), { target: { value: "" } });
    expect(screen.getByRole("radio", { name: "All tabs" }).getAttribute("aria-checked")).toBe("true");
  });

  it("switching broker resets a loaded screen, so Save creates rather than rewrites it", async () => {
    vi.mocked(listScreens).mockResolvedValue([SAVED]);
    const props = { tabs: [], controller: null, priceSide: "mid", onOpen: () => {}, onClose: () => {} };
    const { rerender } = render(<ScreenerPanel brokerId="yfinance" {...props} />);
    await waitFor(() => expect(screen.getByRole("option", { name: "Saved one" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Presets"), { target: { value: "s1" } });
    expect((screen.getByLabelText("Condition") as HTMLTextAreaElement).value).toBe("RSI(14) < 20");
    rerender(<ScreenerPanel brokerId="dukascopy" {...props} />);
    expect((screen.getByLabelText("Condition") as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByLabelText("Presets") as HTMLSelectElement).value).toBe("");
    fireEvent.change(screen.getByLabelText("Condition"), { target: { value: "RSI(14) < 30" } });
    saveNew();
    await waitFor(() => expect(saveScreen).toHaveBeenCalled());
    const [, draft, id] = vi.mocked(saveScreen).mock.calls[0];
    expect(id).toBeUndefined();
    expect(draft.broker).toBe("dukascopy");
  });

  it("keeps the draft and the last result across an unmount", async () => {
    const first = render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={null} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    fillAndRun("AAPL, ZZZ", "RSI(14) < 30");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    first.unmount();
    render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={null} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    expect((screen.getByLabelText("Condition") as HTMLTextAreaElement).value).toBe("RSI(14) < 30");
    expect((screen.getByLabelText("Symbols") as HTMLTextAreaElement).value).toBe("AAPL, ZZZ");
    expect(screen.getByText("AAPL")).toBeTruthy();
    expect(screen.getByText("1 of 2 match")).toBeTruthy();
  });

  it("blocks Run on a duplicate column name and says why", () => {
    setup();
    fillAndRun("AAPL");
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByLabelText("Column 1 name"), { target: { value: "RSI" } });
    fireEvent.change(screen.getByLabelText("Column 2 name"), { target: { value: " RSI " } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(screen.getByRole("alert").textContent).toMatch(/already named "RSI"/);
    expect(startScreen).not.toHaveBeenCalled();
  });

  it("blocks Save on an empty column name", () => {
    setup();
    fillAndRun("AAPL");
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByLabelText("Column 1 name"), { target: { value: "  " } });
    saveNew();
    expect(screen.getByRole("alert").textContent).toMatch(/Column 1/);
    expect(saveScreen).not.toHaveBeenCalled();
  });

  it("surfaces a pydantic list 422 as readable text", async () => {
    vi.mocked(startScreen).mockRejectedValue(new Error("name: String should have at most 40 characters"));
    setup();
    fillAndRun("AAPL");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(
      "name: String should have at most 40 characters"));
  });

  it("a new screen asks for its name on Save, and Escape or an empty name saves nothing", async () => {
    setup();
    fillAndRun();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const field = screen.getByLabelText("Preset name");
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByLabelText("Preset name")).toBeNull();
    saveNew("Oversold");
    await waitFor(() => expect(saveScreen).toHaveBeenCalledTimes(1));
    const [nm, , id] = vi.mocked(saveScreen).mock.calls[0];
    expect([nm, id]).toEqual(["Oversold", undefined]);
  });

  it("a loaded screen marks edits and saves over itself, Save as makes a copy, Rename keeps its settings", async () => {
    vi.mocked(listScreens).mockResolvedValue([SAVED]);
    vi.mocked(saveScreen).mockImplementation(async (nm, d, id) => ({ ...SAVED, ...d, name: nm, id: id ?? "new1" }));
    setup();
    await waitFor(() => expect(screen.getByRole("option", { name: "Saved one" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Presets"), { target: { value: "s1" } });
    const saveBtn = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(saveBtn().disabled).toBe(true);
    expect(saveBtn().classList.contains("sc-dirty")).toBe(false);
    fireEvent.change(screen.getByLabelText("Condition"), { target: { value: "RSI(14) < 25" } });
    // A dot on the save icon marks unsaved changes.
    expect(saveBtn().classList.contains("sc-dirty")).toBe(true);
    // Rename sends the stored settings, not the unsaved edit.
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const field = screen.getByLabelText("Preset name") as HTMLInputElement;
    expect(field.value).toBe("Saved one");
    fireEvent.change(field, { target: { value: "Deep oversold" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(saveScreen).toHaveBeenCalledTimes(1));
    expect(vi.mocked(saveScreen).mock.calls[0]).toMatchObject(["Deep oversold", { expression: "RSI(14) < 20" }, "s1"]);
    // Save writes the edit over the same row.
    await waitFor(() => expect(saveBtn().disabled).toBe(false));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(saveScreen).toHaveBeenCalledTimes(2));
    expect(vi.mocked(saveScreen).mock.calls[1]).toMatchObject(["Deep oversold", { expression: "RSI(14) < 25" }, "s1"]);
    await waitFor(() => expect(saveBtn().classList.contains("sc-dirty")).toBe(false));
    // Save as proposes "<name> copy" and creates a new row.
    fireEvent.click(screen.getByRole("button", { name: "Save as" }));
    expect((screen.getByLabelText("Preset name") as HTMLInputElement).value).toBe("Deep oversold copy");
    fireEvent.keyDown(screen.getByLabelText("Preset name"), { key: "Enter" });
    await waitFor(() => expect(saveScreen).toHaveBeenCalledTimes(3));
    expect(vi.mocked(saveScreen).mock.calls[2][2]).toBeUndefined();
  });

  it("Rename keeps a save made from another tab since the list loaded", async () => {
    vi.mocked(listScreens).mockResolvedValue([SAVED]);
    setup();
    await waitFor(() => expect(screen.getByRole("option", { name: "Saved one" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Presets"), { target: { value: "s1" } });
    // Another tab saved new settings over the same preset.
    vi.mocked(listScreens).mockResolvedValue([{ ...SAVED, expression: "RSI(14) < 10", updated_at: 5 }]);
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const field = screen.getByLabelText("Preset name");
    fireEvent.change(field, { target: { value: "Renamed" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(saveScreen).toHaveBeenCalledTimes(1));
    expect(vi.mocked(saveScreen).mock.calls[0]).toMatchObject(["Renamed", { expression: "RSI(14) < 10" }, "s1"]);
  });

  it("asks before deleting, and declining keeps the screen", async () => {
    vi.mocked(listScreens).mockResolvedValue([SAVED]);
    setup();
    await waitFor(() => expect(screen.getByRole("option", { name: "Saved one" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Presets"), { target: { value: "s1" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(requestConfirm).toHaveBeenCalledTimes(1);
    const req = vi.mocked(requestConfirm).mock.calls[0][0] as ConfirmRequest;
    expect(req.message).not.toMatch(/\u2014|--/);
    req.onCancel?.();
    expect(deleteScreen).not.toHaveBeenCalled();
    req.onConfirm();
    await waitFor(() => expect(deleteScreen).toHaveBeenCalledWith("s1"));
  });

  it("cancels the server job when a poll throws mid-run", async () => {
    vi.mocked(startScreen).mockResolvedValue({ jobId: "j9", total: 1 });
    vi.mocked(pollScreen).mockRejectedValue(new Error("network down"));
    setup();
    fillAndRun("AAPL");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByText("network down")).toBeTruthy());
    expect(cancelScreen).toHaveBeenCalledWith("j9");
    expect((screen.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("All tabs follows the open tabs, including ones opened later", async () => {
    const props = { brokerId: "yfinance", controller: null, priceSide: "mid", onOpen: () => {}, onClose: () => {} };
    const { rerender } = render(<ScreenerPanel {...props} tabs={[{ id: "t1", epics: ["AAPL"] }]} />);
    fireEvent.click(screen.getByRole("radio", { name: "All tabs" }));
    fireEvent.change(screen.getByLabelText("Condition"), { target: { value: "RSI(14) < 30" } });
    rerender(<ScreenerPanel {...props} tabs={[{ id: "t1", epics: ["AAPL"] }, { id: "t2", epics: ["MSFT", "AAPL"] }]} />);
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(startScreen).toHaveBeenCalled());
    expect(vi.mocked(startScreen).mock.calls[0][0].symbols).toEqual(["AAPL", "MSFT"]);
  });

  it("Selected tabs screens only the ticked tabs and drops closed ones", async () => {
    const props = { brokerId: "yfinance", controller: null, priceSide: "mid", onOpen: () => {}, onClose: () => {} };
    const two = [{ id: "t1", epics: ["AAPL"] }, { id: "t2", epics: ["MSFT"] }];
    const { rerender } = render(<ScreenerPanel {...props} tabs={two} />);
    fireEvent.click(screen.getByRole("radio", { name: "Selected tabs" }));
    const boxes = screen.getAllByRole("checkbox");
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[1]);
    fireEvent.change(screen.getByLabelText("Condition"), { target: { value: "RSI(14) < 30" } });
    rerender(<ScreenerPanel {...props} tabs={[two[1]]} />);
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(startScreen).toHaveBeenCalled());
    expect(vi.mocked(startScreen).mock.calls[0][0].symbols).toEqual(["MSFT"]);
  });

  it("offers a coarser pinned pane and sends its settings on Run", async () => {
    chartPanes.editor = [{ id: "FVG", outputs: ["bull_top"], timeframe: "W" }];
    chartPanes.live = [{ id: "FVG", type: "FVG", calcParams: [0.25, 500, 10], extendData: { mtf: { timeframe: "W" } } }];
    render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={fakeController()} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    fillAndRun("AAPL", "FVG.bull_top > 0");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(startScreen).toHaveBeenCalled());
    expect(vi.mocked(startScreen).mock.calls[0][0].indicators.FVG.extendData).toEqual({ mtf: { timeframe: "W" } });
    expect(await screen.findByText("FVG @W", { exact: false })).toBeTruthy();
  });

  it("Run sends the referenced chart pane and shows it on the Indicators line", async () => {
    chartPanes.live = [{ id: "RSI", type: "RSI", calcParams: [14], extendData: {} }];
    render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={fakeController()} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    fillAndRun("AAPL", "count(RSI.bullDiv > 0, 5) >= 1");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(startScreen).toHaveBeenCalled());
    expect(vi.mocked(startScreen).mock.calls[0][0].indicators).toEqual({
      RSI: { type: "RSI", calcParams: [14], extendData: {} },
    });
    expect(await screen.findByText("RSI · length 14", { exact: false })).toBeTruthy();
  });

  // Fix round 3, finding 1: Run used to adopt the captured copy into state
  // BEFORE the server accepted it, so a 422 (e.g. an output the chart's
  // current settings don't expose) froze the bad settings into the copy.
  // Fixing the chart and running again kept sending the stale copy instead
  // of the chart's fixed settings.
  it("a rejected Run does not freeze its copy: the next Run sends the chart's current settings", async () => {
    chartPanes.live = [{ id: "RSI", type: "RSI", calcParams: [14], extendData: {} }];
    vi.mocked(startScreen).mockRejectedValueOnce(new Error("RSI has no output bullDiv"));
    render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={fakeController()} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    fillAndRun("AAPL", "count(RSI.bullDiv > 0, 5) >= 1");
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByText("RSI has no output bullDiv")).toBeTruthy());
    expect(vi.mocked(startScreen).mock.calls[0][0].indicators).toEqual({
      RSI: { type: "RSI", calcParams: [14], extendData: {} },
    });
    // Fix the chart's pane, then run again.
    chartPanes.live = [{ id: "RSI", type: "RSI", calcParams: [7], extendData: {} }];
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(startScreen).toHaveBeenCalledTimes(2));
    expect(vi.mocked(startScreen).mock.calls[1][0].indicators.RSI.calcParams).toEqual([7]);
  });

  it("a loaded screen's copy wins over the focused chart", async () => {
    vi.mocked(listScreens).mockResolvedValue([{
      ...SAVED, expression: "RSI.value < 30",
      indicators: { RSI: { type: "RSI", calcParams: [14], extendData: {} } },
    }]);
    chartPanes.live = [{ id: "RSI", type: "RSI", calcParams: [7], extendData: {} }];
    render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={fakeController()} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole("option", { name: "Saved one" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Presets"), { target: { value: "s1" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(startScreen).toHaveBeenCalled());
    expect(vi.mocked(startScreen).mock.calls[0][0].indicators.RSI.calcParams).toEqual([14]);
  });

  it("Refresh from chart takes the chart's settings for shared ids", async () => {
    vi.mocked(listScreens).mockResolvedValue([{
      ...SAVED, expression: "RSI.value < 30",
      indicators: { RSI: { type: "RSI", calcParams: [14], extendData: {} } },
    }]);
    chartPanes.live = [{ id: "RSI", type: "RSI", calcParams: [7], extendData: {} }];
    render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={fakeController()} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole("option", { name: "Saved one" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Presets"), { target: { value: "s1" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh from chart" }));
    expect(await screen.findByText("RSI · length 7", { exact: false })).toBeTruthy();
  });

  it("a screen with no pane refs sends an empty map", async () => {
    setup();
    fillAndRun();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(startScreen).toHaveBeenCalled());
    expect(vi.mocked(startScreen).mock.calls[0][0].indicators).toEqual({});
  });

  it("pick from chart appends to the condition", async () => {
    const c = fakeController() as unknown as { indicatorPickResult: Signal<unknown> };
    render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={c as never} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText("Condition"), { target: { value: "count(" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Pick an indicator from the chart" })[0]);
    act(() => c.indicatorPickResult.set({ id: "RSI" }));
    expect((screen.getByLabelText("Condition") as HTMLTextAreaElement).value).toBe("count(RSI.bullDiv");
  });
});

describe("ScreenerPanel trendlines", () => {
  const line: PickedLine = { epic: "AAPL", broker: "yfinance", timeframe: "DAY", t1: 1, p1: 10, t2: 2, p2: 11, slope: 1, tRef: 1, pRef: 10 };
  const pickInto = (sel: unknown) => {
    const c = fakeController() as unknown as { indicatorPickResult: Signal<unknown> };
    render(<ScreenerPanel brokerId="yfinance" tabs={[]} controller={c as never} priceSide="mid" onOpen={() => {}} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText("Condition"), { target: { value: "candle.close > " } });
    fireEvent.click(screen.getAllByRole("button", { name: "Pick an indicator from the chart" })[0]);
    act(() => c.indicatorPickResult.set(sel));
  };

  it("a picked trendline is refused, not inserted", () => {
    pickInto({ paneId: "p", name: "TRENDLINES", line });
    expect((screen.getByLabelText("Condition") as HTMLTextAreaElement).value).toBe("candle.close > ");
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("Trendlines can't be used in a screen"));
  });

  it("a Trendlines legend pick is refused too", () => {
    chartPanes.editor = [{ id: "TRENDLINES", outputs: ["tl_nearest"], timeframe: null, chartOnly: true }];
    pickInto({ paneId: "p", name: "TRENDLINES" });
    expect((screen.getByLabelText("Condition") as HTMLTextAreaElement).value).toBe("candle.close > ");
    chartPanes.editor = [];
  });

  it("shows the assistant's groups as bars and a map, and a bar filters the list", async () => {
    const m = (epic: string, chg: number) => ({ epic, bar_time: 1, columns: { Chg: chg } });
    setScreenerDraft("yfinance", {
      ...EMPTY_SCREENER_DRAFT,
      expression: "close > 0",
      columns: [{ name: "Chg", expression: "change(close, 5)" }],
      result: {
        matches: [m("PANW", 8), m("ZS", 6), m("ADBE", -4), m("KHC", -1)],
        skipped: [], stats: { symbols: 4, matched: 4, skipped: 0, ms: 1 },
      },
      ranSpec: { columns: [{ name: "Chg", expression: "change(close, 5)" }], resolution: "WEEK" },
      groups: { column: "Chg", groups: [{ name: "Cyber", epics: ["PANW", "ZS"] }, { name: "Software", epics: ["ADBE"] }] },
    });
    const { onOpen } = setup();
    // Opens on the Groups view: Cyber first (highest average), KHC under Other.
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((r) => r.querySelector(".sc-group-name")?.textContent)).toEqual(["Cyber", "Other", "Software"]);
    expect(rows[0].textContent).toContain("+7.00");
    expect(screen.queryByRole("table")).toBeNull();

    fireEvent.click(rows[0]);
    expect(screen.getByText("Group: Cyber")).toBeTruthy();
    expect(screen.getByText("PANW")).toBeTruthy();
    expect(screen.queryByText("ADBE")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear the group filter" }));
    expect(screen.getByText("ADBE")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open the groups map" }));
    const map = screen.getByRole("dialog");
    fireEvent.click(map.querySelectorAll(".sc-map-cell")[0]);
    expect(onOpen).toHaveBeenCalledWith(expect.any(String), "WEEK");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a new run drops the groups", async () => {
    setScreenerDraft("yfinance", {
      ...EMPTY_SCREENER_DRAFT,
      result: DEFAULT_POLL_RESULT.result,
      ranSpec: { columns: [{ name: "RSI", expression: "RSI(14)" }], resolution: "DAY" },
      groups: { column: "RSI", groups: [{ name: "G", epics: ["AAPL"] }] },
    });
    setup();
    expect(screen.getByRole("button", { name: "Open the groups map" })).toBeTruthy();
    fillAndRun();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(screen.getByText("1 of 2 match")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Open the groups map" })).toBeNull();
  });
});
