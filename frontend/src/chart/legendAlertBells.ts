// Every indicator alert shows a bell on the legend row of the indicator it
// follows, so the row says "this indicator has an alert" whatever the alert
// watches: a curve (also marked by a bell on the curve), a level (also a
// dashed line in the pane), or the indicator as a whole (a divergence or
// candle-pattern event, Trendlines' nearest line: IndicatorAlert.whole),
// which has no other mark. Only alerts linked to this cell, but on every
// timeframe: the label names the timeframe, so the menu lists them all.
import type { Chart } from "klinecharts";
import { alertLabel, type IndicatorAlert } from "../lib/alertsApi";
import { getIndicatorById } from "../lib/indicators";

// `firedAt` marks a fired "once" alert still in History (a gray bell).
export type LegendAlertBell = { id: string; label: string; firedAt?: number };

/** Indicator name to the alerts its legend row shows. */
export function indicatorAlertBells(
  chart: Chart,
  alerts: ReadonlyArray<IndicatorAlert & { firedAt?: number }>,
  scope: string,
): Map<string, LegendAlertBell[]> {
  const out = new Map<string, LegendAlertBell[]>();
  for (const a of alerts) {
    const link = a.params.link;
    if (!link || link.scope !== scope) continue;
    if (!getIndicatorById(chart, link.instanceId)) continue;
    const list = out.get(link.instanceId) ?? [];
    // The alerts panel's own phrase (condition + indicator + level), so two
    // alerts on one indicator ("Crossing Up EMA 50", "Crossing Down EMA 50")
    // read apart in the tooltip and the menu. An event (a divergence, a
    // pattern) is stored as a cross up through 0.5, which says nothing to
    // the user: its name alone is what fires.
    const event = a.whole && a.params.target === "value";
    const label = event ? (a.label ?? a.params.output) : alertLabel(a, a.precision);
    list.push({ id: a.id, label, ...(a.firedAt != null ? { firedAt: a.firedAt } : {}) });
    out.set(link.instanceId, list);
  }
  return out;
}

/** A stable signature of a bell map, so a caller can keep the old map (and
 * skip a render) when an alerts bump changed nothing the legend shows. */
export function bellsSig(bells: ReadonlyMap<string, LegendAlertBell[]>): string {
  return [...bells]
    .map(([name, list]) => `${name}:${list.map((b) => `${b.id}=${b.label}=${b.firedAt ?? ""}`).join(",")}`)
    .join("|");
}
