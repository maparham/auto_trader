// The bridge between the chart's live indicator panes and the expression layer.
//
// Two directions, both pure (no klinecharts — the chart adapters that produce
// `LiveInstance[]` live in indicators.ts, where klinecharts already is):
//
//   1. OUT to the backend — `collectExprInstances(live, rows)` collects the panes
//      the rows actually reference, for the request's `indicators` map. Rules name
//      an instance's OUTPUT (`SLOPE.9`) and carry none of its settings, so the
//      backend needs the config to recompute over any window (a backtest window
//      routinely exceeds the chart's loaded candles).
//   2. IN to the editor — `exprInstancesFor(live)` is the injected list `analyze`
//      and the completion source read, so a pane's own settings stay the single
//      source of truth for which outputs exist.
import { normalizeSlopeUnit, slopeOutputs, slopeWarmup } from "./indicators/slopeOutputs";
import type { SlopeExtend } from "./indicators/slope"; // erased at build; no runtime edge
import { atrOutputs, atrWarmup, normalizeAtrSmoothing, normalizeAtrPctSource, ATR_SMOOTHING_LABEL, type AtrExtend } from "./atr";
import { FVG_OUTPUTS, fvgWarmup, parseFvgConfig } from "./indicators/fvgOutputs";
import type { FvgExtend } from "./indicators/fvg"; // erased at build; no runtime edge
import type { TrendlinesExtend } from "./indicators/trendlines"; // erased at build; no runtime edge
import {
  trendlinesOutputs,
  parseTrendlinesConfig,
  trendlinesWarmup,
} from "./indicators/trendlinesOutputs";
import {
  PIVOT_BANDS_OUTPUTS,
  parsePivotBandsRefConfig,
  pivotBandsWarmup,
} from "./indicators/pivotBandsOutputs";
import type { PivotBandsExtend } from "./indicators/pivotBands"; // erased at build; no runtime edge
import {
  PIVOT_ANALYSIS_OUTPUTS,
  parsePivotAnalysisRefConfig,
  pivotAnalysisWarmup,
} from "./indicators/pivotAnalysisOutputs";
import {
  SR_LEVELS_OUTPUTS,
  parseSrConfig,
  srLevelsWarmup,
} from "./indicators/srLevelsOutputs";
import { SPIKE_OUTPUTS, parseSpikeConfig, spikeWarmup } from "./indicators/spikeOutputs";
import { SWEEP_OUTPUTS, SWEEP_REVERSAL_OUTPUTS, parseSweepConfig, sweepWarmup } from "./indicators/sweepOutputs";
import { RSI_OUTPUTS, parseRsiRefConfig, rsiWarmup } from "./indicators/rsiOutputs";
import { autoFibOutputs, autoFibWarmup, parseAutoFibConfig } from "./indicators/autoFibOutputs";
import { LR_OUTPUTS, lrWarmup, parseLrConfig } from "./indicators/lrOutputs";
import { VWAP_OUTPUTS, vwapWarmup } from "./indicators/vwapOutputs";
import { PREV_HL_OUTPUTS, parsePrevHlRefConfig, prevHlWarmup } from "./indicators/prevHlOutputs";
import { CANDLE_PATTERN_DEFS } from "./indicators/candlePatterns";
import { CANDLE_PATTERN_AGGREGATES, candlePatternsOutputs, candlePatternsWarmup } from "./indicators/candlePatternsOutputs";
import type { AutoFibExtend } from "./indicators/autoFib"; // erased at build; no runtime edge
import type { SrLevelsExtend } from "./indicators/srLevels"; // erased at build; no runtime edge
import type { ExprInstance } from "./expr/catalog";
// Display vocabularies, both from klinecharts-free modules so this stays a pure,
// node-testable bridge: mtf.ts type-imports klinecharts only, indicatorMeta.ts
// imports nothing at all.
import { MA_KIND_LABEL, normalizeMaKind } from "./mtf";
import { SLOPE_UNIT_LABEL } from "./indicatorMeta";
import { withChartTimezone } from "./indicatorTimezone";

/** The pane types a rule can reference by instance (`<id>.<output>`). The ONE
 * list — mintInstanceId (indicators.ts) consults it to avoid minting ids that
 * collide with expr function names. The per-type branches in `exprInstancesFor`
 * and `exprWarmupByRef` below must stay in step with it. */
export const EXPR_INSTANCE_TYPES: ReadonlySet<string> = new Set([
  "SLOPE",
  "ATR",
  "FVG",
  "TRENDLINES",
  "PIVOT_BANDS",
  "PIVOT_ANALYSIS",
  "SR_LEVELS",
  "SPIKE",
  "SWEEP",
  "RSI",
  "AUTO_FIB",
  "LR",
  "VWAP",
  "PREV_HL",
  "CANDLE_PATTERNS",
]);

/** A live chart pane, flattened to just what the expression layer reads. */
export interface LiveInstance {
  id: string;
  type: string;
  calcParams?: number[];
  extendData?: unknown;
}

/** One entry of the request's `indicators` map (backend IndicatorInstanceDTO). */
export interface ExprInstancePayload {
  type: string;
  calcParams: number[];
  extendData: unknown;
}

// <instanceId>.<output> — the id may carry the "#<rand>" uniqueness suffix that
// mintInstanceId adds to a second-or-later instance of a type. The trailing
// "\b(?!\s*\()" drops a dotted CALL (the \b first, so the output name can't
// backtrack to a shorter match and slip past the lookahead).
//
// The OUTPUT group takes digits, because a SLOPE pane's outputs are named by
// its MA lengths (`SLOPE.9`, `SLOPE.accel50`). What keeps a decimal literal
// (`0.5`) out is the INSTANCE group's leading `[A-Za-z_]` — a bare number can
// never start a match — and a field read off a call result (`EMA(9).signal`)
// stays out because the char before its dot is ")", which no group accepts.
const REF = /\b([A-Za-z_][A-Za-z0-9_]*(?:#[A-Za-z0-9_]+)?)\.([A-Za-z0-9_]+)\b(?!\s*\()/g;

/**
 * Rewrite `<instance>.<output>` references per `idMap` (old id → new id),
 * leaving everything else — calls, `candle.*`, unmapped ids — untouched. Used
 * when pasting copied rules recreates their indicator panes under fresh ids
 * (the copied id was taken by a differently-configured pane on this chart).
 */
export function rewriteInstanceRefs(expr: string, idMap: Readonly<Record<string, string>>): string {
  return expr.replace(REF, (whole, id: string, output: string) => {
    const next = id === "candle" ? undefined : idMap[id];
    return next && next !== id ? `${next}.${output}` : whole;
  });
}

export function referencedInstanceIds(rows: string[]): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    for (const m of row.matchAll(REF)) {
      // `candle.close` is the language's own root, not an instance ref.
      if (m[1] === "candle") continue;
      out.add(m[1]);
    }
  }
  return out;
}

/** The pane type an instance id names, or null for an id no pane type mints.
 * mintInstanceId builds ids as `<TYPE>`, `<TYPE><n>` (numbered later
 * instances / the ATR function-name collision) or legacy `<TYPE>#<rand>`, so
 * stripping the `#` suffix and any trailing digits recovers the type. */
function instanceTypeOfId(id: string): string | null {
  const base = id.split("#", 1)[0].replace(/\d+$/, "");
  return EXPR_INSTANCE_TYPES.has(base) ? base : null;
}

/**
 * Best-effort pane payloads for referenced instances that have NO stored
 * snapshot — presets saved before the snapshot existed. The refs themselves
 * are the only record left, and they carry more than the id: outputs are named
 * by MA length (`SLOPE.9`, `SLOPE.accel50`, `ATR1.14`), so the lengths a rule
 * reads — and whether the accel companion must be on — are recoverable. Every
 * other setting takes the pane type's defaults: a default pane that computes
 * the referenced series beats a load that lints every rule as unknown.
 *
 * `exclude` is the ids the stored snapshot already covers (exact settings
 * always beat inference). An id whose type no pane mints is skipped — the
 * editor lints it as unknown, and inventing a pane for it would hide that.
 */
export function synthesizeExprInstances(
  rows: string[],
  exclude: ReadonlySet<string>,
): Record<string, ExprInstancePayload> {
  const outputsById = new Map<string, Set<string>>();
  for (const row of rows) {
    for (const m of row.matchAll(REF)) {
      if (m[1] === "candle" || exclude.has(m[1])) continue;
      let set = outputsById.get(m[1]);
      if (!set) outputsById.set(m[1], (set = new Set()));
      set.add(m[2]);
    }
  }
  const out: Record<string, ExprInstancePayload> = {};
  for (const [id, outputs] of outputsById) {
    const type = instanceTypeOfId(id);
    if (!type) continue;
    // Length-named outputs, in reference order. `accel<length>` selects the
    // same MA line as its parent but requires the companion toggle.
    const lengths: number[] = [];
    let accel = false;
    for (const output of outputs) {
      let name = output;
      if (type === "SLOPE" && /^accel\d+$/.test(output)) {
        accel = true;
        name = output.slice("accel".length);
      }
      if (!/^\d+$/.test(name)) continue;
      const n = Number(name);
      if (n > 0 && !lengths.includes(n)) lengths.push(n);
    }
    // Defaults mirror the panes' own fallbacks: slopeLengths' [9] (first 5
    // kept, as there), atrLength's 14 (single-length pane).
    // FVG, TRENDLINES, PIVOT_BANDS, PIVOT_ANALYSIS, SR_LEVELS, SPIKE, SWEEP, RSI, AUTO_FIB, LR, VWAP, PREV_HL
    // and CANDLE_PATTERNS outputs are fixed names or level names, not lengths, so nothing about
    // the pane's params is recoverable from a ref; an empty list takes every default.
    const calcParams =
      type === "FVG" ||
      type === "TRENDLINES" ||
      type === "PIVOT_BANDS" ||
      type === "PIVOT_ANALYSIS" ||
      type === "SR_LEVELS" ||
      type === "SPIKE" ||
      type === "SWEEP" ||
      type === "RSI" ||
      type === "AUTO_FIB" ||
      type === "LR" ||
      type === "VWAP" ||
      type === "PREV_HL" ||
      type === "CANDLE_PATTERNS"
        ? []
        : type === "ATR"
          ? [lengths[0] ?? 14]
          : lengths.length
            ? lengths.slice(0, 5)
            : [9];
    out[id] = {
      type,
      calcParams,
      // No chart-zone stamp: these become real chart panes (importExprInstances),
      // where a written `tz` would read as a per-pane override and freeze the
      // zone. Requests stamp the live panes in collectExprInstances instead.
      extendData: type === "SLOPE" && accel ? { showAccel: true } : {},
    };
  }
  return out;
}

/**
 * The panes `rows` reference that the chart no longer carries, as payloads
 * synthesized from the refs themselves — what a run re-creates before it ships,
 * so deleting a pane a rule uses costs the user a default pane rather than a
 * failed run (the request would otherwise omit the entry and the backend would
 * 422 with `unknown_indicator_ref`).
 *
 * Only the referenced MA lengths and the accel companion survive in a ref, so a
 * re-created pane takes type defaults for everything else — MA kind, slope unit,
 * ATR smoothing, and any timeframe pin. The caller says so out loud (the run
 * toast) because those change the numbers the rule compares against.
 *
 * A live pane covers only its OWN id: same-type panes are independent instances,
 * and `SLOPE2` is not served by `SLOPE` being on the chart.
 */
export function missingExprInstances(
  live: readonly LiveInstance[],
  rows: string[],
): Record<string, ExprInstancePayload> {
  return synthesizeExprInstances(rows, new Set(live.map((i) => i.id)));
}

/**
 * The pane payloads `rows` reference, VERBATIM (what the rule clipboard and the preset snapshot store).
 */
export function collectLiveExprInstances(
  live: readonly LiveInstance[],
  rows: string[],
): Record<string, ExprInstancePayload> {
  const wanted = referencedInstanceIds(rows);
  const out: Record<string, ExprInstancePayload> = {};
  for (const inst of live) {
    if (!wanted.has(inst.id)) continue;
    out[inst.id] = {
      type: inst.type,
      calcParams: inst.calcParams ?? [],
      extendData: inst.extendData ?? {},
    };
  }
  return out;
}

/**
 * The `indicators` map for a backend request whose rule rows are `rows`: every
 * live pane a row references, and nothing else. A referenced id that is NOT on
 * the chart is skipped (the editor already flags it as `unknown_indicator_ref`).
 * Calendar-bucketed panes get the chart zone written in (withChartTimezone),
 * because the server buckets in UTC otherwise.
 */
export function collectExprInstances(
  live: readonly LiveInstance[],
  rows: string[],
): Record<string, ExprInstancePayload> {
  const out = collectLiveExprInstances(live, rows);
  for (const [id, p] of Object.entries(out)) {
    out[id] = { ...p, extendData: withChartTimezone(p.type, p.extendData) };
  }
  return out;
}

/**
 * The editor's instance list: each referenceable pane with the outputs its
 * CURRENT settings expose and the timeframe it is pinned to (null = follows the
 * chart). Only panes a rule can name by INSTANCE are listed — an EMA is spelled
 * `EMA(9)` in a rule, not as an instance ref, and the accel companion's outputs
 * belong to its parent (`accel<length>`), not to a pane of its own.
 */
/**
 * The `warmupByRef` callback `warmupOf` (expr/parser.ts) injects: how many bars
 * `<instance>.<output>` needs before its first honest value, read off the pane's
 * LIVE settings.
 *
 * Injected rather than imported because the expression layer must not know about
 * any concrete indicator — the same reason `exprInstancesFor` is injected. An
 * unknown instance or output costs 0: that reference is already a lint error, and
 * inflating the history ask over it would hard-fail the run for the wrong reason.
 *
 * Pinned instances never reach here with a known base timeframe — warmupNode
 * short-circuits them to 0 BASE bars because they warm from their own HTF
 * history. The EXPRESSION routes source and sufficiency-check that history
 * (expr.py::_ensure_htf); the coded path does not — it fetches a flat
 * _HTF_WARMUP_BARS floor instead (see sweep_apply.py's note on the same split).
 */
export function exprWarmupByRef(
  live: readonly LiveInstance[],
): (instance: string, output: string) => number {
  const byId = new Map(live.map((i) => [i.id, i]));
  return (instance, output) => {
    const inst = byId.get(instance);
    if (!inst) return 0;
    // One branch per EXPR_INSTANCE_TYPES member — keep the two in step.
    if (inst.type === "ATR") return atrWarmup(inst.calcParams, output);
    // Every FVG output shares one floor (ATR warm-up + the pattern's two bars);
    // an output this pane does not expose costs 0, like the other branches.
    if (inst.type === "FVG") return (FVG_OUTPUTS as readonly string[]).includes(output) ? fvgWarmup() : 0;
    // Every TRENDLINES output shares one floor (ATR warm-up + the two pivot
    // confirms + the minimum span); an output this pane does not expose costs 0.
    // Unlike FVG's, this floor depends on the pane's params.
    if (inst.type === "TRENDLINES") {
      const cfg = parseTrendlinesConfig(inst.calcParams, inst.extendData);
      return trendlinesOutputs(cfg).includes(output) ? trendlinesWarmup(cfg) : 0;
    }
    // Every PIVOT_BANDS/PIVOT_ANALYSIS output shares one floor (the fractal
    // confirm lag N); an output this pane does not expose costs 0, like the
    // other branches. Both floors depend on the pane's params.
    if (inst.type === "PIVOT_BANDS")
      return (PIVOT_BANDS_OUTPUTS as readonly string[]).includes(output)
        ? pivotBandsWarmup(parsePivotBandsRefConfig(inst.calcParams, inst.extendData))
        : 0;
    if (inst.type === "PIVOT_ANALYSIS")
      return (PIVOT_ANALYSIS_OUTPUTS as readonly string[]).includes(output)
        ? pivotAnalysisWarmup(parsePivotAnalysisRefConfig(inst.calcParams))
        : 0;
    // Both SR_LEVELS outputs share one floor (ATR(14) warm-up plus a full
    // pivot window), which depends on the pane's pivot length; an output this
    // pane does not expose costs 0, like the other branches.
    if (inst.type === "SR_LEVELS")
      return (SR_LEVELS_OUTPUTS as readonly string[]).includes(output)
        ? srLevelsWarmup(parseSrConfig(inst.calcParams))
        : 0;
    // Every SPIKE output shares one floor (the trailing spike window); an
    // output this pane does not expose costs 0, like the other branches.
    if (inst.type === "SPIKE")
      return (SPIKE_OUTPUTS as readonly string[]).includes(output)
        ? spikeWarmup(parseSpikeConfig(inst.calcParams))
        : 0;
    // Every SWEEP output shares one floor (ATR, volume window, a level's
    // whole life) except the reversals, which read only the bar before; an
    // output this pane does not expose costs 0.
    if (inst.type === "SWEEP")
      return SWEEP_REVERSAL_OUTPUTS.includes(output)
        ? 1
        : (SWEEP_OUTPUTS as readonly string[]).includes(output)
          ? sweepWarmup(parseSweepConfig(inst.calcParams, inst.extendData))
          : 0;
    // Every AUTO_FIB output shares one floor (ATR(14) warm-up plus a full
    // pivot window); an output the pane's current levels do not expose costs 0.
    if (inst.type === "AUTO_FIB")
      return autoFibOutputs(inst.extendData).includes(output)
        ? autoFibWarmup(parseAutoFibConfig(inst.calcParams))
        : 0;
    if (inst.type === "VWAP") return (VWAP_OUTPUTS as readonly string[]).includes(output) ? vwapWarmup(output) : 0;
    if (inst.type === "PREV_HL") return prevHlWarmup(parsePrevHlRefConfig(inst.extendData), output);
    if (inst.type === "CANDLE_PATTERNS") return candlePatternsWarmup(inst.extendData, output);
    if (inst.type === "RSI") return rsiWarmup(parseRsiRefConfig(inst.calcParams, inst.extendData), output);
    if (inst.type === "LR") return lrWarmup(parseLrConfig(inst.calcParams, inst.extendData), output);
    if (inst.type !== "SLOPE") return 0;
    return slopeWarmup(inst.calcParams, (inst.extendData ?? {}) as SlopeExtend, output);
  };
}

/** What the completion popup shows beside a SLOPE ref, e.g. "SMA · % / hour".
 *
 * The label itself is now `SLOPE.9`, so the LENGTH is already on screen and
 * repeating it here would be noise; what a reader still cannot see is which
 * moving average the pane uses and what the number is measured in. Both
 * vocabularies are the ones already on screen elsewhere — MA_KIND_LABEL is the
 * chart legend's, SLOPE_UNIT_LABEL is the settings modal's Units dropdown — so
 * the popup can't drift into a second spelling of the same setting.
 *
 * The pinned timeframe is NOT here: complete.ts appends it, so an unpinned pane
 * and a pinned one differ only by the suffix. */
function slopeRefDetail(ext: SlopeExtend): string {
  const kind = MA_KIND_LABEL[normalizeMaKind(ext.maType)];
  return `${kind} · ${SLOPE_UNIT_LABEL[normalizeSlopeUnit(ext.units)]}`;
}

export function exprInstancesFor(live: readonly LiveInstance[]): ExprInstance[] {
  const out: ExprInstance[] = [];
  for (const inst of live) {
    // One branch per EXPR_INSTANCE_TYPES member — keep the two in step.
    if (inst.type === "ATR") {
      const ext = (inst.extendData ?? {}) as AtrExtend;
      out.push({
        id: inst.id,
        outputs: atrOutputs(inst.calcParams),
        timeframe: null, // ATR panes are chart-timeframe only (no MTF input)
        // Smoothing plus the .to% output's divisor price — the SLOPE detail
        // convention: the popup says what the output names cannot.
        detail: `${ATR_SMOOTHING_LABEL[normalizeAtrSmoothing(ext.smoothing)]} · % of ${normalizeAtrPctSource(ext.pctSource)}`,
      });
      continue;
    }
    if (inst.type === "FVG") {
      const ext = (inst.extendData ?? {}) as FvgExtend;
      const cfg = parseFvgConfig(inst.calcParams);
      out.push({
        id: inst.id,
        outputs: [...FVG_OUTPUTS],
        timeframe: ext.mtf?.timeframe ?? null,
        // The output names say which gap and which edge; what they cannot say is
        // how selective the pane is — the SLOPE/ATR detail convention.
        detail: `min ${cfg.minSize}x ATR · newest ${cfg.maxGaps}/side`,
      });
      continue;
    }
    if (inst.type === "TRENDLINES") {
      const cfg = parseTrendlinesConfig(inst.calcParams, inst.extendData);
      const ext = (inst.extendData ?? {}) as TrendlinesExtend;
      out.push({
        id: inst.id,
        outputs: trendlinesOutputs(cfg),
        timeframe: ext.mtf?.timeframe ?? null,
        // The output names say which rank; what they cannot say is how
        // selective the pane is, the SLOPE/ATR detail convention.
        detail: `pivot ${cfg.pivotLen} · span ${cfg.minSpanBars}+ · touches ${cfg.minTouches}+ · ${cfg.maxLines} ranked`,
        chartOnly: true,
      });
      continue;
    }
    if (inst.type === "PIVOT_BANDS") {
      const ext = (inst.extendData ?? {}) as PivotBandsExtend;
      const cfg = parsePivotBandsRefConfig(inst.calcParams, inst.extendData);
      out.push({
        id: inst.id,
        outputs: [...PIVOT_BANDS_OUTPUTS],
        timeframe: ext.mtf?.timeframe ?? null,
        // The output names say which side; what they cannot say is how many
        // pivots feed each step — the SLOPE/ATR detail convention.
        detail: `strength ${cfg.n}${cfg.mode === "avg" ? ` · avg ${cfg.k}` : ""}`,
      });
      continue;
    }
    if (inst.type === "PIVOT_ANALYSIS") {
      const cfg = parsePivotAnalysisRefConfig(inst.calcParams);
      out.push({
        id: inst.id,
        outputs: [...PIVOT_ANALYSIS_OUTPUTS],
        timeframe: null, // chart-timeframe only (no MTF pin)
        detail: cfg.nHigh === cfg.nLow ? `strength ${cfg.nHigh}` : `strength ${cfg.nHigh}/${cfg.nLow}`,
      });
      continue;
    }
    if (inst.type === "SR_LEVELS") {
      const ext = (inst.extendData ?? {}) as SrLevelsExtend;
      const cfg = parseSrConfig(inst.calcParams);
      out.push({
        id: inst.id,
        outputs: [...SR_LEVELS_OUTPUTS],
        timeframe: ext.mtf?.timeframe ?? null,
        // The output names say which side of the close; what they cannot say is
        // how selective the pane is — the SLOPE/ATR detail convention. maxLevels
        // is deliberately absent: it caps the DRAWN set, and naming it here
        // would read as "the operand only sees the top N".
        detail: `pivot ${cfg.pivotLen} · ${cfg.atrMult}x ATR · touches ${cfg.minTouches}+`,
      });
      continue;
    }
    if (inst.type === "AUTO_FIB") {
      const ext = (inst.extendData ?? {}) as AutoFibExtend;
      const cfg = parseAutoFibConfig(inst.calcParams);
      out.push({
        id: inst.id,
        // Level outputs follow the pane's ENABLED levels, so editing a level
        // is what makes a rule that read it fail loudly.
        outputs: autoFibOutputs(inst.extendData),
        timeframe: ext.mtf?.timeframe ?? null,
        detail: cfg.minSwingAtr > 0 ? `pivot ${cfg.pivotLen} · swing ${cfg.minSwingAtr}x ATR` : `pivot ${cfg.pivotLen}`,
      });
      continue;
    }
    if (inst.type === "SPIKE") {
      const cfg = parseSpikeConfig(inst.calcParams);
      out.push({
        id: inst.id,
        outputs: [...SPIKE_OUTPUTS],
        events: ["consolOk"],
        timeframe: null, // chart-timeframe only (no MTF pin)
        // The output names say which value; what they cannot say is what
        // arms a spike and latches consolidation — the SLOPE/ATR detail
        // convention.
        detail: `${cfg.minSpikePct}%/${cfg.spikeBars} bars · flat ${cfg.flatBars} in ${cfg.maxFlatRangePct}% · ${cfg.maxPatternBars} bar life`,
      });
      continue;
    }
    if (inst.type === "SWEEP") {
      const cfg = parseSweepConfig(inst.calcParams, inst.extendData);
      // reversalsOnly replaces the level-source suffixes (prev day, prev
      // bar) with one "reversals only" suffix; the volume suffix is
      // independent of level source and stays either way.
      const prevDaySuffix = !cfg.reversalsOnly && cfg.usePrevDay ? " · prev day" : "";
      const prevBarSuffix = !cfg.reversalsOnly && cfg.usePrevBar ? " · prev bar" : "";
      const reversalsOnlySuffix = cfg.reversalsOnly ? " · reversals only" : "";
      out.push({
        id: inst.id,
        outputs: [...SWEEP_OUTPUTS],
        events: ["bearSweep", "bullSweep", "bearConfirmed", "bullConfirmed", "bearReversal", "bullReversal"],
        timeframe: null, // chart-timeframe only (no MTF pin)
        detail: `pivot ${cfg.pivotLeft}/${cfg.pivotRight} · min score ${cfg.minScore}${prevDaySuffix}${cfg.useVolume ? " · volume" : ""}${prevBarSuffix}${reversalsOnlySuffix}`,
      });
      continue;
    }
    if (inst.type === "VWAP") {
      out.push({
        id: inst.id,
        outputs: [...VWAP_OUTPUTS],
        timeframe: null, // chart-timeframe only (no MTF pin)
        // No session reset: it accumulates from the first bar of whatever
        // history the run or alert loads, which a reader must know.
        detail: "hlc3 · from the first loaded bar",
      });
      continue;
    }
    if (inst.type === "PREV_HL") {
      const cfg = parsePrevHlRefConfig(inst.extendData);
      const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
      const rolling = cfg.rollingUnit === "bars" ? plural(cfg.lengths.rolling, "bar") : plural(cfg.lengths.rolling, cfg.rollingUnit);
      const rollingAgg = cfg.aggs.rolling !== "extreme" ? ` (${cfg.aggs.rolling})` : "";
      const dayAgg = cfg.aggs.day !== "extreme" ? ` (${cfg.aggs.day})` : "";
      const weekAgg = cfg.aggs.week !== "extreme" ? ` (${cfg.aggs.week})` : "";
      const anchorState = cfg.anchorTs === 0 ? " · anchor unset" : " · anchor set";
      out.push({
        id: inst.id,
        // Every boundary stays an operand even when its line is hidden: a
        // display toggle must never invalidate a saved rule.
        outputs: [...PREV_HL_OUTPUTS],
        timeframe: null, // chart-timeframe only (no MTF pin)
        detail: `rolling ${rolling}${rollingAgg} · ${plural(cfg.lengths.day, "day")}${dayAgg} · ${plural(cfg.lengths.week, "week")}${weekAgg}${anchorState}`,
      });
      continue;
    }
    if (inst.type === "CANDLE_PATTERNS") {
      const outputs = candlePatternsOutputs(inst.extendData);
      out.push({
        id: inst.id,
        outputs,
        events: outputs, // every pattern output is a 0/1 event
        timeframe: null, // chart-timeframe only (no MTF pin)
        detail: `${outputs.length - CANDLE_PATTERN_AGGREGATES.length} of ${CANDLE_PATTERN_DEFS.length} patterns · 1 when the pattern completes on that bar`,
      });
      continue;
    }
    if (inst.type === "RSI") {
      const cfg = parseRsiRefConfig(inst.calcParams, inst.extendData);
      const divOn = !!((inst.extendData ?? {}) as { divergence?: { on?: boolean } }).divergence?.on;
      out.push({
        id: inst.id,
        outputs: [...RSI_OUTPUTS],
        events: RSI_OUTPUTS.filter((o) => o !== "value"),
        timeframe: null, // chart-timeframe only (no MTF pin)
        // The pivot windows are what a divergence reader cannot see from the
        // output name (the right one is also the lag before an event fires);
        // on/off says whether the pane is drawing them at all.
        detail: `length ${cfg.length} · pivots ${cfg.lookbackLeft}/${cfg.lookbackRight} · divergence ${divOn ? "on" : "off"}`,
      });
      continue;
    }
    if (inst.type === "LR") {
      const cfg = parseLrConfig(inst.calcParams, inst.extendData);
      out.push({
        id: inst.id,
        outputs: [...LR_OUTPUTS],
        timeframe: null, // chart-timeframe only (no MTF pin)
        // Rolling endpoint, not the drawn channel: the window is what a reader
        // cannot see from the output name.
        detail: `length ${cfg.length} · ${cfg.mult}x deviation · ${cfg.source}`,
      });
      continue;
    }
    if (inst.type !== "SLOPE") continue;
    const ext = (inst.extendData ?? {}) as SlopeExtend;
    // slopeLengths falls back to [9], so a SLOPE always exposes at least one
    // output — no empty-output guard is needed for the one type handled here.
    out.push({
      id: inst.id,
      outputs: slopeOutputs(inst.calcParams, ext),
      timeframe: ext.mtf?.timeframe ?? null,
      detail: slopeRefDetail(ext),
    });
  }
  return out;
}
