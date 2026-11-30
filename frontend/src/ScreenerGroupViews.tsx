// The Screener's views of a grouped result (screen.group): the Groups bar
// list shown in the panel, and the large treemap popup ("map"). Both read
// GroupStat rows from lib/screenerGroups; neither changes the result.
import { useMemo } from "react";
import { createPortal } from "react-dom";
import Tooltip from "./components/Tooltip";
import CloseButton from "./CloseButton";
import { useCloseOnEscape } from "./lib/useCloseOnEscape";
import {
  colorClamp, divergingColor, fmtSigned, lightInk, squarify, type GroupStat,
} from "./lib/screenerGroups";

function groupTip(g: GroupStat, column: string): string[] {
  const withVal = g.members.filter((m) => m.value != null).sort((a, b) => b.value! - a.value!);
  const lines = [`Average ${column}: ${fmtSigned(g.avg)}`, `${g.up} of ${g.members.length} up`];
  if (withVal.length > 1) {
    lines.push(`Best: ${withVal[0].epic} ${fmtSigned(withVal[0].value)}`);
    lines.push(`Worst: ${withVal[withVal.length - 1].epic} ${fmtSigned(withVal[withVal.length - 1].value)}`);
  }
  lines.push("Click to list its symbols");
  return lines;
}

/** One row per group: a bar from zero to the group's average, "up/total"
 *  and the average. Clicking a row picks that group. */
export function GroupBars({ stats, column, onPick }: {
  stats: GroupStat[]; column: string; onPick: (name: string) => void;
}) {
  const avgs = stats.map((s) => s.avg ?? 0);
  const lo = Math.min(0, ...avgs), hi = Math.max(0, ...avgs);
  const span = hi - lo || 1;
  const pct = (v: number) => ((v - lo) / span) * 100;
  return (
    <div className="sc-groups" role="list" aria-label={`Average ${column} by group`}>
      {stats.map((g) => {
        const a = g.avg ?? 0;
        const left = pct(Math.min(0, a)), width = Math.abs(pct(a) - pct(0));
        return (
          <Tooltip key={g.name} title={g.name} content={groupTip(g, column)} placement="left" asChild>
            <button className="sc-group-row" role="listitem" onClick={() => onPick(g.name)}>
              <span className="sc-group-name">{g.name}</span>
              <span className="sc-group-track">
                <span className="sc-group-zero" style={{ left: `${pct(0)}%` }} />
                {g.avg != null && (
                  <span
                    className={`sc-group-bar ${a > 0 ? "up" : "down"}`}
                    style={{ left: `${left}%`, width: `max(${width}%, 2px)` }}
                  />
                )}
              </span>
              <span className="sc-group-count">{g.up}/{g.members.length}</span>
              <span className="sc-group-avg">{fmtSigned(g.avg)}</span>
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

const MAP_W = 1100, MAP_H = 640, HEAD = 16;

/** The large treemap popup: every grouped match as an equal box inside its
 *  group, colored by the value column. Clicking a box opens that chart. */
export function GroupMap({ stats, column, title, onOpen, onClose }: {
  stats: GroupStat[]; column: string; title: string;
  onOpen: (epic: string) => void; onClose: () => void;
}) {
  useCloseOnEscape(onClose);
  const clamp = useMemo(
    () => colorClamp(stats.flatMap((g) => g.members.map((m) => m.value).filter((v): v is number => v != null))),
    [stats],
  );
  const layout = useMemo(() => {
    // Biggest groups first lays out best; the bar list keeps its own order.
    const groups = [...stats].sort((a, b) => b.members.length - a.members.length);
    const rects = squarify(groups.map((g) => g.members.length), { x: 0, y: 0, w: MAP_W, h: MAP_H });
    return groups.map((g, i) => {
      const r = rects[i];
      const head = r.w > 70 && r.h > 40 ? HEAD : 0;
      const members = [...g.members].sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
      const boxes = squarify(members.map(() => 1), { x: r.x + 1, y: r.y + 1 + head, w: r.w - 2, h: r.h - 2 - head });
      return { g, r, head, cells: members.map((m, k) => ({ m, b: boxes[k] })) };
    });
  }, [stats]);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="sc-map" role="dialog" aria-label={`${title} map`} onMouseDown={(e) => e.stopPropagation()}>
        <div className="sc-map-head">
          <span className="sc-map-title">{title}</span>
          <span className="sc-map-legend">
            <span>{fmtSigned(-clamp)}</span>
            <span className="sc-map-grad" />
            <span>{fmtSigned(clamp)}</span>
            <span className="sc-map-dim">{column}. Gray = flat. Click a box to open its chart.</span>
          </span>
          <CloseButton onClick={onClose} />
        </div>
        <svg className="sc-map-svg" viewBox={`0 0 ${MAP_W} ${MAP_H}`} role="img" aria-label="Heatmap of the groups">
          {layout.map(({ g, r, head, cells }) => (
            <g key={g.name}>
              {cells.map(({ m, b }) => {
                const fill = divergingColor(m.value, clamp);
                const ink = lightInk(fill) ? "#fff" : "#0b0b0b";
                const fs = Math.max(9, Math.min(18, Math.min(b.w / 4.2, b.h / 2.6)));
                const showName = b.w > 32 && b.h > 16;
                const showVal = showName && b.h > 32;
                return (
                  <Tooltip key={m.epic} title={m.epic} content={[g.name, `${column}: ${fmtSigned(m.value)}`]} asChild>
                    <g className="sc-map-cell" onClick={() => { onOpen(m.epic); onClose(); }}>
                      <rect x={b.x + 1} y={b.y + 1} width={Math.max(b.w - 2, 0)} height={Math.max(b.h - 2, 0)} rx={2} fill={fill} />
                      {showName && (
                        <text x={b.x + b.w / 2} y={b.y + b.h / 2 + (showVal ? -1 : fs / 3)} textAnchor="middle" fontSize={fs} fontWeight={600} fill={ink}>
                          {m.epic}
                        </text>
                      )}
                      {showVal && (
                        <text x={b.x + b.w / 2} y={b.y + b.h / 2 + fs * 0.95} textAnchor="middle" fontSize={fs * 0.75} fill={ink}>
                          {fmtSigned(m.value)}
                        </text>
                      )}
                    </g>
                  </Tooltip>
                );
              })}
              {head > 0 && (
                <text className="sc-map-group" x={r.x + 5} y={r.y + 12} fontSize={11} fontWeight={600}>
                  {g.name.toUpperCase()}
                </text>
              )}
              <rect x={r.x + 0.5} y={r.y + 0.5} width={r.w - 1} height={r.h - 1} fill="none" className="sc-map-gap" strokeWidth={2} pointerEvents="none" />
            </g>
          ))}
        </svg>
      </div>
    </div>,
    document.body,
  );
}
