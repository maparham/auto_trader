// Screener actions: list saved screens and run one (saved or ad hoc) without
// the panel. Only one side panel is open at a time, so the assistant cannot
// open the Screener mid-turn without closing its own chat; screen.run writes
// the screen and its result into the panel's per-broker draft instead
// (lib/screenerDraft), and opening the panel shows both.
import { ActionError, registerAction } from "../registry";
import { isImpersonating } from "../../lib/impersonation";
import { focusedChart } from "./chart";
import { agentPeriod } from "./agentPeriod";
import { liveExprInstances } from "../../lib/indicators";
import { screenPayload, type PaneCopy } from "../../lib/screenerIndicators";
import {
  ScreenSpecError, cancelScreen, listScreens, pollScreen, saveScreen, startScreen,
  type Screen, type ScreenColumn, type ScreenDraft, type ScreenResult,
} from "../../lib/screens";
import { getScreenerDraft, setScreenerDraft, type ScreenerDraftState } from "../../lib/screenerDraft";
import { OTHER_GROUP } from "../../lib/screenerGroups";

/** What the host supplies at call time: each open tab's real epics, the
 * price side the panel would send, and whether there is a Screener panel to
 * show a run in (the phone has none, and no tabs). */
export interface ScreenerEnv { tabs: { id: string; epics: string[] }[]; priceSide: string; hasPanel: boolean }
let envProvider: (() => ScreenerEnv) | null = null;
export function setScreenerEnvProvider(fn: () => ScreenerEnv): void {
  envProvider = fn;
}

const POLL_MS = 500;
const MAX_MATCHES = 50;
const MAX_SKIPPED = 20;
// The panel's timeframe picker; a screen run at any other one could not be
// shown there.
const SCREEN_RESOLUTIONS = ["MINUTE_15", "MINUTE_30", "HOUR", "HOUR_4", "DAY", "WEEK"];

function env(): ScreenerEnv {
  return envProvider?.() ?? { tabs: [], priceSide: "mid", hasPanel: false };
}

function screenResolution(raw: unknown): string {
  const res = agentPeriod(String(raw))?.resolution;
  if (!res || !SCREEN_RESOLUTIONS.includes(res)) {
    throw new ActionError("INVALID_ARGS", "resolution: one of 15m, 30m, 1H, 4H, 1D, 1W");
  }
  return res;
}

function stringList(raw: unknown, what: string): string[] {
  if (!Array.isArray(raw) || raw.some((s) => typeof s !== "string")) {
    throw new ActionError("INVALID_ARGS", `${what}: a list of strings`);
  }
  return [...new Set((raw as string[]).map((s) => s.trim()).filter(Boolean))];
}

function columnList(raw: unknown): ScreenColumn[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new ActionError("INVALID_ARGS", "columns: a list of {name, expression}");
  return raw.map((c, i) => {
    const o = (c ?? {}) as Record<string, unknown>;
    if (typeof o.name !== "string" || typeof o.expression !== "string" || !o.name.trim()) {
      throw new ActionError("INVALID_ARGS", `columns[${i}]: needs a name and an expression`);
    }
    return { name: o.name.trim(), expression: o.expression };
  });
}

/** Start the job, poll it to the end, cancel it if the caller aborts. */
async function runJob(
  draft: Parameters<typeof startScreen>[0], priceSide: string, signal: AbortSignal,
  progress: (p: unknown) => void,
): Promise<ScreenResult> {
  const { jobId } = await startScreen(draft, priceSide);
  try {
    for (;;) {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      const st = await pollScreen(jobId);
      progress({ done: st.done, total: st.total });
      if (st.status === "done") {
        if (st.result) return st.result;
        throw new ActionError("SCREEN_FAILED", "screen finished with no result");
      }
      if (st.status === "error") throw new ActionError("SCREEN_FAILED", st.error ?? "screen failed");
      if (st.status === "cancelled") throw new ActionError("SCREEN_FAILED", "screen was cancelled");
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } catch (e) {
    cancelScreen(jobId).catch(() => {});
    throw e;
  }
}

/** A saved row as the draft it was saved from (no id, name or timestamps). */
export function screenAsDraft(s: Screen): ScreenDraft {
  return {
    broker: s.broker, resolution: s.resolution, symbols: s.symbols, expression: s.expression,
    columns: s.columns, indicators: s.indicators, source: s.source, includeOpenBar: s.includeOpenBar,
  };
}

function specError(e: unknown): unknown {
  if (!(e instanceof ScreenSpecError)) return e;
  const where = e.detail.field === "columns" ? `columns[${e.detail.index}]` : "expression";
  return new ActionError("INVALID_SCREEN", `${where}: ${e.message}`);
}

/** `save: false` is the phone: it leaves out screen.save (no saving) and
 *  screen.group (no Screener panel to show groups in). */
export function registerScreenerActions({ save = true }: { save?: boolean } = {}): void {
  registerAction({
    name: "screen.list",
    description:
      "Saved screens for the focused chart's broker: id, name, timeframe, condition, columns, and where the symbols come from (allTabs = every open chart tab).",
    kind: "read",
    params: { type: "object", properties: {} },
    handler: async () => {
      const broker = focusedChart().broker;
      const all = await listScreens();
      return all.filter((s) => s.broker === broker).map((s) => ({
        id: s.id, name: s.name, resolution: s.resolution, expression: s.expression,
        columns: s.columns, source: s.source ?? "list",
        symbols: (s.source ?? "list") === "list" ? s.symbols : undefined,
      }));
    },
  });

  registerAction({
    name: "screen.run",
    description:
      "Run a screen: find the symbols where a condition holds on the last bar. Either screenId (a saved screen from screen.list, run as saved) or resolution + expression (the backtest rule language; check it with validate_rule first). " +
        "Symbols: the given list, else every open chart tab. Indicator refs like RSI.bullDiv come from the focused chart's panes; trendlines and picked lines are refused. " +
        "Returns matches (with column values), skipped symbols and stats. The screen and its result are put into the Screener panel, where the user can open, edit or save it.",
    kind: "write",
    longRunning: true,
    params: {
      type: "object",
      properties: {
        screenId: { type: "string", description: "a saved screen's id" },
        resolution: { type: "string", description: "15m, 30m, 1H, 4H, 1D or 1W" },
        expression: { type: "string", description: "the condition, e.g. RSI(14) < 30" },
        columns: { type: "array", description: "optional value columns: [{name, expression}], at most 8" },
        symbols: { type: "array", description: "epics to screen; omit for every open chart tab" },
        includeOpenBar: { type: "boolean", description: "also judge the still-forming bar (default true)" },
      },
    },
    handler: async (args, ctx) => {
      const { chart, broker } = focusedChart();
      const { tabs, priceSide, hasPanel } = env();
      let saved: Screen | null = null;
      if (args.screenId != null) {
        saved = (await listScreens()).find((s) => s.id === String(args.screenId) && s.broker === broker) ?? null;
        if (!saved) throw new ActionError("NOT_FOUND", `no saved screen ${String(args.screenId)} for this broker; see screen.list`);
      }
      const resolution = saved ? saved.resolution : screenResolution(args.resolution);
      const expression = saved ? saved.expression : String(args.expression ?? "").trim();
      if (!expression) throw new ActionError("INVALID_ARGS", "expression: required without screenId");
      const columns = saved ? saved.columns : columnList(args.columns);
      const includeOpenBar = saved ? saved.includeOpenBar ?? false : args.includeOpenBar !== false;
      const listed = saved
        ? (saved.source === "allTabs" ? null : saved.symbols)
        : (args.symbols == null ? null : stringList(args.symbols, "symbols"));
      const symbols = listed ?? [...new Set(tabs.flatMap((t) => t.epics))];
      if (symbols.length === 0) {
        throw new ActionError("INVALID_ARGS", hasPanel
          ? "no symbols: no chart tabs are open and none were given"
          : "no symbols: give a list of epics or a saved screen's id");
      }

      const copy: PaneCopy = saved?.indicators ?? {};
      const indicators = screenPayload(copy, liveExprInstances(chart), [expression, ...columns.map((c) => c.expression)]);
      const draft = {
        broker, resolution, symbols, expression, columns, indicators, includeOpenBar,
        source: listed ? "list" as const : "allTabs" as const,
      };
      let result: ScreenResult;
      try {
        result = await runJob(draft, priceSide, ctx.signal, (p) => ctx.progress(p));
      } catch (e) {
        throw specError(e);
      }

      const next: ScreenerDraftState = {
        ...getScreenerDraft(broker),
        currentId: saved?.id ?? null,
        name: saved?.name ?? "",
        resolution,
        symbolsText: listed ? listed.join(", ") : "",
        source: listed ? "list" : "allTabs",
        includeOpenBar,
        tabIds: [],
        expression,
        columns,
        // As the panel's Run: the sent map becomes the copy once accepted.
        indicators,
        result,
        ranSpec: { columns, resolution },
        groups: null,
      };
      setScreenerDraft(broker, next);

      return {
        screen: saved?.name ?? null,
        inPanel: hasPanel,
        resolution,
        stats: result.stats,
        matches: result.matches.slice(0, MAX_MATCHES),
        moreMatches: Math.max(0, result.matches.length - MAX_MATCHES),
        skipped: result.skipped.slice(0, MAX_SKIPPED),
      };
    },
  });
  if (!save) return;
  registerAction({
    name: "screen.save",
    description:
      "Save the screen last run (the one in the Screener panel) as a saved screen. Without screenId it is saved as a new screen and needs a name; with screenId it overwrites that saved screen (name optional, keeps the old one). Returns its id and name.",
    kind: "write",
    params: {
      type: "object",
      properties: {
        name: { type: "string", description: "the saved screen's name" },
        screenId: { type: "string", description: "a saved screen to overwrite, from screen.list" },
      },
    },
    handler: async (args) => {
      if (isImpersonating()) throw new ActionError("READ_ONLY", "screens cannot be saved while viewing as another user");
      const { chart, broker } = focusedChart();
      const d = getScreenerDraft(broker);
      if (!d.expression.trim()) throw new ActionError("INVALID_ARGS", "nothing to save: run a screen first");
      let old: Screen | null = null;
      if (args.screenId != null) {
        old = (await listScreens()).find((s) => s.id === String(args.screenId) && s.broker === broker) ?? null;
        if (!old) throw new ActionError("NOT_FOUND", `no saved screen ${String(args.screenId)} for this broker; see screen.list`);
      }
      const name = String(args.name ?? old?.name ?? "").trim();
      if (!name) throw new ActionError("INVALID_ARGS", "name: required for a new screen");
      const { tabs } = env();
      const symbols = d.source === "list"
        ? [...new Set(d.symbolsText.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))]
        : [...new Set((d.source === "tabs" ? tabs.filter((t) => d.tabIds.includes(t.id)) : tabs).flatMap((t) => t.epics))];
      const columns = d.columns.map((c) => ({ ...c, name: c.name.trim() }));
      const indicators = screenPayload(d.indicators, liveExprInstances(chart), [d.expression, ...columns.map((c) => c.expression)]);
      let row: Screen;
      try {
        row = await saveScreen(name, {
          broker, resolution: d.resolution, symbols, expression: d.expression, columns, indicators,
          source: d.source === "allTabs" ? "allTabs" : "list", includeOpenBar: d.includeOpenBar,
        }, old?.id);
      } catch (e) {
        throw specError(e);
      }
      setScreenerDraft(broker, { ...d, currentId: row.id, name: row.name, indicators });
      return { id: row.id, name: row.name, overwritten: old != null };
    },
  });
  registerAction({
    name: "screen.group",
    description:
      "Group the matches of the screen last run (the one in the Screener panel), so the panel can show a bar per group and a heatmap of the groups. " +
        "Call it after screen.run when your answer groups the matches (sectors, themes). column: the value column to average and color by. " +
        "Matches in no group are shown as \"Other\". Returns how many matches each group got and any epics that are not in the result.",
    kind: "write",
    params: {
      type: "object",
      required: ["column", "groups"],
      properties: {
        column: { type: "string", description: "name of one of the run's value columns, e.g. the % change column" },
        groups: { type: "array", description: "[{name, epics}]: a short group name and the matched epics in it, at most 30 groups" },
      },
    },
    handler: async (args) => {
      const { broker } = focusedChart();
      const d = getScreenerDraft(broker);
      if (!d.result || !d.ranSpec) throw new ActionError("INVALID_ARGS", "nothing to group: run a screen first");
      const column = String(args.column ?? "").trim();
      const names = d.ranSpec.columns.map((c) => c.name);
      if (!names.includes(column)) {
        throw new ActionError("INVALID_ARGS", names.length
          ? `column: one of ${names.join(", ")}`
          : "column: the screen has no value columns; run it again with one");
      }
      if (!Array.isArray(args.groups) || args.groups.length === 0 || args.groups.length > 30) {
        throw new ActionError("INVALID_ARGS", "groups: a list of 1 to 30 {name, epics}");
      }
      const matched = new Set(d.result.matches.map((m) => m.epic));
      const unknown: string[] = [];
      // One group per name (case-insensitive; "other" is the panel's own
      // leftovers group), each epic in the first group that lists it, and no
      // empty groups: what is stored is exactly what the panel shows.
      const byName = new Map<string, { name: string; epics: string[] }>();
      const used = new Set<string>();
      (args.groups as unknown[]).forEach((g, i) => {
        const o = (g ?? {}) as Record<string, unknown>;
        const raw = typeof o.name === "string" ? o.name.trim() : "";
        if (!raw) throw new ActionError("INVALID_ARGS", `groups[${i}]: needs a name`);
        const name = raw.toLowerCase() === OTHER_GROUP.toLowerCase() ? OTHER_GROUP : raw;
        const epics = stringList(o.epics, `groups[${i}].epics`);
        unknown.push(...epics.filter((e) => !matched.has(e)));
        const key = name.toLowerCase();
        const entry = byName.get(key) ?? { name, epics: [] };
        byName.set(key, entry);
        for (const e of epics) if (matched.has(e) && !used.has(e)) { used.add(e); entry.epics.push(e); }
      });
      const groups = [...byName.values()].filter((g) => g.epics.length > 0);
      if (groups.length === 0) {
        throw new ActionError("INVALID_ARGS", "groups: none of these epics is in the last result");
      }
      setScreenerDraft(broker, { ...d, groups: { column, groups } });
      const grouped = new Set(groups.flatMap((g) => g.epics));
      return {
        groups: groups.map((g) => ({ name: g.name, matches: g.epics.length })),
        other: d.result.matches.filter((m) => !grouped.has(m.epic)).length,
        notInResult: [...new Set(unknown)],
      };
    },
  });
}
