// Pure helpers for the Screener's Groups view and map (ScreenerPanel,
// ScreenerMap): per-group averages of one value column, a squarified
// treemap layout, and the diverging color the map paints each box with.
import type { ScreenMatch } from "./screens";
import type { ScreenerGroups } from "./screenerDraft";

export const OTHER_GROUP = "Other";

/** A value with its sign: "+6.60", "-3.7", "n/a". */
export function fmtSigned(v: number | null): string {
  if (v == null) return "n/a";
  const n = Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2);
  return v > 0 ? `+${n}` : n;
}


export interface GroupMember { epic: string; value: number | null }
export interface GroupStat {
  name: string;
  members: GroupMember[];
  /** Average of the members' non-null values; null when none has a value. */
  avg: number | null;
  up: number;
}

/** One stat per group, members in result order, matches the assistant left
 *  out collected under "Other". Sorted by average, highest first; groups with
 *  no value last. A group none of whose epics matched is dropped. */
export function groupStats(matches: ScreenMatch[], g: ScreenerGroups): GroupStat[] {
  const byEpic = new Map(matches.map((m) => [m.epic, m]));
  const seen = new Set<string>();
  const sets = g.groups.map((gr) => ({
    name: gr.name,
    epics: gr.epics.filter((e) => byEpic.has(e) && !seen.has(e) && (seen.add(e), true)),
  }));
  const rest = matches.map((m) => m.epic).filter((e) => !seen.has(e));
  const other = sets.find((x) => x.name === OTHER_GROUP);
  if (other) other.epics.push(...rest);
  else if (rest.length) sets.push({ name: OTHER_GROUP, epics: rest });
  return sets
    .filter((s) => s.epics.length > 0)
    .map((s) => {
      const members = s.epics.map((epic) => {
        const v = byEpic.get(epic)!.columns[g.column];
        return { epic, value: typeof v === "number" && Number.isFinite(v) ? v : null };
      });
      const vals = members.map((m) => m.value).filter((v): v is number => v != null);
      return {
        name: s.name,
        members,
        avg: vals.length ? vals.reduce((a, v) => a + v, 0) / vals.length : null,
        up: vals.filter((v) => v > 0).length,
      };
    })
    .sort((a, b) => (b.avg ?? -Infinity) - (a.avg ?? -Infinity));
}

export interface Rect { x: number; y: number; w: number; h: number }

/** Squarified treemap: lays `weights` (all > 0) into the rect, in order,
 *  keeping boxes close to square. Returns one rect per weight. */
export function squarify(weights: number[], box: Rect): Rect[] {
  const out: Rect[] = [];
  const total = weights.reduce((a, w) => a + w, 0);
  if (!weights.length || total <= 0 || box.w <= 0 || box.h <= 0) return weights.map(() => ({ x: box.x, y: box.y, w: 0, h: 0 }));
  const scale = (box.w * box.h) / total;
  let { x, y, w, h } = box;
  let i = 0;
  const areas = weights.map((v) => v * scale);
  const worst = (sum: number, mx: number, mn: number, s: number) =>
    Math.max((s * s * mx) / (sum * sum), (sum * sum) / (s * s * mn));
  while (i < areas.length) {
    const side = Math.min(w, h);
    let j = i + 1;
    let sum = areas[i], mx = areas[i], mn = areas[i];
    let best = worst(sum, mx, mn, side);
    while (j < areas.length) {
      const ns = sum + areas[j], nmx = Math.max(mx, areas[j]), nmn = Math.min(mn, areas[j]);
      const nw = worst(ns, nmx, nmn, side);
      if (nw > best) break;
      sum = ns; mx = nmx; mn = nmn; best = nw; j++;
    }
    const thick = sum / side;
    let off = 0;
    for (let k = i; k < j; k++) {
      const len = areas[k] / thick;
      out.push(w >= h ? { x, y: y + off, w: thick, h: len } : { x: x + off, y, w: len, h: thick });
      off += len;
    }
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
    i = j;
  }
  return out;
}

/** The value where the map's colors saturate: the 95th percentile of |value|,
 *  so one outlier does not wash every other box out to gray. */
export function colorClamp(values: number[]): number {
  const abs = values.map(Math.abs).filter((v) => v > 0).sort((a, b) => a - b);
  if (!abs.length) return 1;
  return abs[Math.min(abs.length - 1, Math.floor(abs.length * 0.95))];
}

const MID = [228, 227, 223];
const UP = [38, 166, 154], UP_DEEP = [0, 105, 92];
const DOWN = [239, 83, 80], DOWN_DEEP = [183, 28, 28];
const mix = (a: number[], b: number[], t: number) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

/** Gray at 0, teal for up and red for down (the chart's candle colors),
 *  deepening up to `clamp`. Null (no value) is plain gray. */
export function divergingColor(v: number | null, clamp: number): string {
  if (v == null) return `rgb(${MID.join(",")})`;
  const t = Math.min(Math.abs(v) / clamp, 1);
  const [base, deep] = v >= 0 ? [UP, UP_DEEP] : [DOWN, DOWN_DEEP];
  const c = t < 0.6 ? mix(MID, base, t / 0.6) : mix(base, deep, (t - 0.6) / 0.4);
  return `rgb(${c.join(",")})`;
}

/** Whether text on this fill should be white (dark fill) or dark. */
export function lightInk(fill: string): boolean {
  const [r, g, b] = (fill.match(/\d+/g) ?? ["0", "0", "0"]).map(Number);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.55;
}
