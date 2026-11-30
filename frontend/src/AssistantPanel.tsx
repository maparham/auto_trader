// Right-docked Assistant panel: a transcript, option chips for ask_user, a
// Changed list with one Undo for the newest turn, and a composer.
// Spec: docs/superpowers/specs/2026-10-25-ai-assistant-design.md.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import Tooltip from "./components/Tooltip";
import InfoTip from "./components/InfoTip";
import { toBlocks, collapseLabels } from "./assistant/format";
import { tfLabel } from "./lib/timeframe";
import { PREFIX } from "./lib/workspaceKeys";
import { toggleSidePanel } from "./lib/signals";
import {
  sessionToShow, pruneSessions, undoableIndex, redoableIndex,
  type Session, type Turn, type TurnError, type SessionState,
} from "./assistant/session";

// Chat text size, per browser: the transcript and composer scale from it.
const FONT_KEY = `${PREFIX}.assistant.fontSize`;
const FONT_MIN = 10;
const FONT_MAX = 20;
const FONT_DEFAULT = 12;

function loadFontSize(): number {
  try {
    const n = Number(localStorage.getItem(FONT_KEY));
    return n >= FONT_MIN && n <= FONT_MAX ? n : FONT_DEFAULT;
  } catch { return FONT_DEFAULT; }
}

function saveFontSize(n: number): void {
  try { localStorage.setItem(FONT_KEY, String(n)); } catch { /* storage unavailable */ }
}

// A turn with more change lines than this folds them behind "N changes".
const CHANGES_FOLD_OVER = 3;

const EXAMPLES = [
  "Add rising trendlines on the daily",
  "Show me where RSI was oversold last month",
  "Build a simple EMA crossover backtest",
];

const ERROR_TEXT: Record<string, string> = {
  network: "Could not reach the assistant.",
  refusal: "The model declined this request.",
  max_tokens: "The answer was cut short.",
  rounds: "That took more steps than allowed.",
  stopped: "Stopped.",
};
const SWITCHED_TEXT = "Stopped: you switched charts. Come back to this chart to continue.";

// The backend's own busy-semaphore 429 carries this exact detail string
// (api/routers/assistant.py), distinguishing it from an upstream 429 (rate
// limit) re-wrapped as a 424 with the same `status`.
const BUSY_BODY = "assistant busy";

function upstreamText(status: number, body?: string): string {
  if (status === 429 && body === BUSY_BODY) return "The assistant is busy, try again in a moment.";
  if (status === 429) return "Rate limited, try again shortly.";
  return `The assistant service answered ${status}.`;
}

// Busy and rate-limited answers retry on their own after this many seconds,
// at most AUTO_RETRY_MAX times in a row; after that the user retries by hand.
const AUTO_RETRY_S = 10;
const AUTO_RETRY_MAX = 3;

/** "Retrying in Ns" with Retry now / Cancel. Cancel (or `auto` false)
 * leaves a plain Retry. */
function AutoRetry({ auto, onAuto, onRetry }: { auto: boolean; onAuto: () => void; onRetry: () => void }) {
  const [left, setLeft] = useState<number | null>(auto ? AUTO_RETRY_S : null);
  useEffect(() => {
    if (left === null) return;
    if (left <= 0) { onAuto(); onRetry(); return; }
    const id = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(id);
  }, [left, onAuto, onRetry]);
  if (left === null) return <button className="as-retry" onClick={onRetry}>Retry</button>;
  return (
    <div className="as-edit-actions">
      <span className="as-muted">Retrying in {left}s</span>
      <button className="as-link" onClick={() => setLeft(null)}>Cancel</button>
      <button className="as-retry" onClick={onRetry}>Retry now</button>
    </div>
  );
}

// Friendly phrases for the "Working..." label while a tool round is in
// flight, keyed by the tool name session.ts records on `working` (the raw
// snake_case name is not something a user should read). Unlisted tools fall
// back to the name with underscores turned into spaces.
const TOOL_WORKING_LABEL: Record<string, string> = {
  chart_state: "reading the chart",
  chart_timeframe_set: "changing the timeframe",
  chart_range_set: "moving the visible range",
  market_select: "switching symbol",
  tab_list: "checking open tabs",
  indicator_list: "checking indicators",
  indicator_add: "adding an indicator",
  indicator_set: "changing an indicator",
  indicator_remove: "removing an indicator",
  indicator_configure: "configuring an indicator",
  indicator_values: "reading indicator values",
  candles_find: "scanning candles",
  symbol_search: "searching symbols",
  drawing_list: "checking drawings",
  drawing_add: "drawing",
  drawing_remove: "removing a drawing",
  backtest_config_get: "reading the backtest config",
  backtest_config_set: "updating the backtest rules",
  backtest_run: "running the backtest",
  backtest_result: "reading the backtest result",
  describe_indicator: "looking up indicator settings",
  describe_rules: "looking up rule syntax",
  validate_rule: "checking a rule",
  trendlines_explain_line: "explaining the line",
};

function workingLabel(working: string): string {
  if (working === "Undoing") return "undoing the last turn";
  if (working === "Redoing") return "redoing the last turn";
  if (working === "Rewinding") return "undoing later turns";
  return TOOL_WORKING_LABEL[working] ?? working.replace(/_/g, " ");
}

/** The newest non-undone assistant turn with at least one change that is
 * worth reverting (`undoable !== false`), whether or not its undo closure
 * survived a reload. Used to decide WHEN to show an Undo button at all;
 * `undoableIndex` (session.ts) decides whether that button is clickable
 * right now (it also requires a live `undo` function). The two agree in a
 * fresh session (every undoable change carries a live closure there) and
 * only diverge after a reload, where closures never survive JSON. */
function newestRevertibleIndex(turns: Turn[]): number {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.role === "assistant" && !t.undone && t.changes.some((c) => c.undoable !== false)) return i;
  }
  return -1;
}

/** The shown session's state; re-subscribes when the panel swaps chats. */
function useSession(session: Session | null): SessionState | null {
  const [, bump] = useState(0);
  useEffect(() => session?.state.subscribe(() => bump((n) => n + 1)), [session]);
  return session?.state.value ?? null;
}

const EMPTY_STATE: SessionState = {
  turns: [], messages: [], pending: { toolUseIds: [], heldResults: [], askId: null }, busy: false, working: null,
};

/** Inline Markdown the model actually writes: **bold**, *italic* and
 * `code`. Anything else stays literal text (never HTML). */
function Inline({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/g);
  return (
    <>
      {parts.map((p, i) => {
        if (p.startsWith("**") && p.endsWith("**") && p.length > 4) return <strong key={i}>{p.slice(2, -2)}</strong>;
        if (p.startsWith("`") && p.endsWith("`") && p.length > 2) return <code key={i} className="as-code">{p.slice(1, -1)}</code>;
        if (p.startsWith("*") && p.endsWith("*") && p.length > 2) return <em key={i}>{p.slice(1, -1)}</em>;
        return p;
      })}
    </>
  );
}

function Markdown({ text }: { text: string }) {
  return (
    <>
      {toBlocks(text).map((b, i) => {
        if (b.kind === "p") {
          return (
            <p key={i} className="as-p">
              {b.lines.map((l, j) => (
                <span key={j}><Inline text={l} />{j < b.lines.length - 1 && <br />}</span>
              ))}
            </p>
          );
        }
        const List = b.kind;
        return (
          <List key={i} className="as-list">
            {b.items.map((it, j) => <li key={j}><Inline text={it} /></li>)}
          </List>
        );
      })}
    </>
  );
}

export default function AssistantPanel({ cellId = null, cellIds, chart = null, examples = EXAMPLES, onClose }: {
  /** The focused chart cell: each cell has its own chat. */
  cellId?: string | null;
  /** Every open cell, so chats of closed ones are dropped. */
  cellIds?: string[];
  /** The focused chart the next request acts on, shown above the composer. */
  chart?: { epic: string; resolution: string } | null;
  /** The empty chat's suggested prompts (the phone has no backtest tools). */
  examples?: readonly string[];
  onClose: () => void;
}) {
  // The busy session in the middle of its own market_select wins over the
  // focused cell's own chat (sessionToShow), so read it on every render.
  const session = cellId ? sessionToShow(cellId) : null;
  const s = useSession(session) ?? EMPTY_STATE;
  const cellKey = (cellIds ?? []).join(",");
  useEffect(() => {
    if (cellIds) pruneSessions(cellIds);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cellKey is cellIds' identity
  }, [cellKey]);
  const [draft, setDraft] = useState("");
  const [fontSize, setFontSize] = useState(loadFontSize);
  const changeFont = (d: number) => setFontSize((n) => {
    const next = Math.min(FONT_MAX, Math.max(FONT_MIN, n + d));
    saveFontSize(next);
    return next;
  });
  // The earlier message being edited: its turn index, the new text, and
  // whether a rewind was refused because later changes can't be reverted.
  const [edit, setEdit] = useState<{ idx: number; text: string; blocked: boolean } | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bodyRef.current?.scrollTo?.({ top: bodyRef.current.scrollHeight });
  }, [s.turns.length, s.working]);

  // The composer grows with the draft (up to a cap, then scrolls) and
  // shrinks back once it is sent.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  // New chat (or a rewind) can remove the message being edited, and a
  // swap to another chart's chat leaves it behind.
  useEffect(() => {
    if (edit && s.turns[edit.idx]?.role !== "user") setEdit(null);
  }, [edit, s.turns]);
  useEffect(() => { setEdit(null); }, [session]);

  const undoIdx = undoableIndex(s.turns);
  const redoIdx = redoableIndex(s.turns);
  const revertibleIdx = newestRevertibleIndex(s.turns);
  const submit = (text: string) => {
    const t = text.trim();
    if (!t || s.busy || !session) return;
    setDraft("");
    void session.send(t);
  };

  // The open question's options, pickable with 1..n while the composer is empty.
  const lastTurn = s.turns.at(-1);
  // That question is docked above the composer rather than left in the
  // transcript, so it stays in view however long the answer above it is.
  const openAsk = !s.busy && lastTurn?.role === "assistant" && lastTurn.ask ? lastTurn.ask : null;
  const openOptions = openAsk ? openAsk.options : [];
  const pickByKey = (e: KeyboardEvent) => {
    if (draft || e.altKey || e.ctrlKey || e.metaKey) return false;
    const n = Number(e.key);
    if (!Number.isInteger(n) || n < 1 || n > openOptions.length) return false;
    e.preventDefault();
    submit(openOptions[n - 1].label);
    return true;
  };

  const retry = useCallback(() => void session?.retry(), [session]);
  // Consecutive automatic retries; a turn that ends without an error resets it.
  const autoTries = useRef(0);
  const countAuto = useCallback(() => { autoTries.current++; }, []);
  const last = s.turns.at(-1);
  if (!s.busy && last?.role === "assistant" && !last.error) autoTries.current = 0;

  // What the user can do about an error on the newest turn, as buttons.
  const errorActions = (e: TurnError) => {
    if (e.kind === "stopped" && e.cause === "switch") {
      return chart ? <button className="as-retry" onClick={retry}>Continue</button> : null;
    }
    if (e.kind === "stopped" || e.kind === "refusal") return null;
    if (e.kind === "max_tokens") {
      return (
        <div className="as-chips">
          <button className="as-chip" onClick={() => submit("Continue where you stopped.")}>Continue</button>
          <button className="as-chip" onClick={() => submit("Answer again, shorter.")}>Shorter answer</button>
        </div>
      );
    }
    if (e.kind === "rounds") return <button className="as-retry" onClick={retry}>Keep going</button>;
    if (e.kind === "upstream" && e.status === 429) return <AutoRetry auto={autoTries.current < AUTO_RETRY_MAX} onAuto={countAuto} onRetry={retry} />;
    return <button className="as-retry" onClick={retry}>Retry</button>;
  };

  const renderTurn = (t: Turn, i: number) => {
    if (t.role === "user") {
      if (edit?.idx === i) {
        const go = async (force: boolean) => {
          const r = await session?.editFrom(i, edit.text, { force, onCut: () => setEdit(null) });
          if (r === "blocked") setEdit({ ...edit, blocked: true });
          else if (r === "sent") setEdit(null);
        };
        return (
          <div key={i} className="as-edit">
            <textarea
              autoFocus
              value={edit.text}
              rows={2}
              onChange={(e) => setEdit({ ...edit, text: e.target.value, blocked: false })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void go(false); }
                if (e.key === "Escape") setEdit(null);
              }}
            />
            {edit.blocked ? (
              <div className="as-edit-warn">
                <span>Some later changes can't be undone (reloaded, or another chart is focused). Continue without reverting them?</span>
                <div className="as-edit-actions">
                  <button className="as-link" onClick={() => setEdit(null)}>Cancel</button>
                  <button className="as-undo" disabled={s.busy} onClick={() => void go(true)}>Continue</button>
                </div>
              </div>
            ) : (
              <div className="as-edit-actions">
                <span className="as-muted">Later turns are undone and replaced.</span>
                <button className="as-link" onClick={() => setEdit(null)}>Cancel</button>
                <button className="as-undo" disabled={s.busy || !edit.text.trim()} onClick={() => void go(false)}>Send</button>
              </div>
            )}
          </div>
        );
      }
      return (
        <div key={i} className="as-user">
          {t.text}
          {t.rewind && !s.busy && !edit && (
            <Tooltip content="Edit and continue from here">
              <button className="as-edit-btn" aria-label="Edit message"
                onClick={() => setEdit({ idx: i, text: t.text, blocked: false })}>
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
                  strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M11.5 2.2l2.3 2.3L5.5 12.8 2.5 13.5l.7-3z" />
                </svg>
              </button>
            </Tooltip>
          )}
        </div>
      );
    }
    const pendingAsk = t.ask && i === s.turns.length - 1 && !s.busy;
    // An answered ask keeps its options on screen, greyed, with the one the
    // user clicked marked (the next user turn records the pick).
    const next = s.turns[i + 1];
    const picked = next?.role === "user" && next.pickedFrom ? next.text : null;
    const labels = collapseLabels(t.changes.map((c) => c.label));
    const changeList = <ul>{labels.map((l, j) => <li key={j}>{l}</li>)}</ul>;
    return (
      <div key={i} className="as-assistant">
        {t.trimmedBefore && <div className="as-muted">Earlier messages were trimmed from the model's view.</div>}
        {t.text && <Markdown text={t.text} />}
        {t.changes.length > 0 && (
          <div className={`as-changes${t.undone ? " as-changes-undone" : ""}`}>
            {labels.length > CHANGES_FOLD_OVER ? (
              <details className="as-changes-fold">
                <summary>{labels.length} changes<span className="as-chev" aria-hidden="true">›</span></summary>
                {changeList}
              </details>
            ) : changeList}
            <div className="as-changes-act">
              {!t.undone && t.changes.some((c) => c.opens === "screener") && (
                <Tooltip content={["Show this screen in the Screener", "This chat closes; reopen it from the toolbar"]}>
                  <button className="as-undo" onClick={() => toggleSidePanel("screener")}>
                    Open in Screener
                  </button>
                </Tooltip>
              )}
              {t.undone ? (
                i === redoIdx ? (
                  <span className="as-undone">
                    <span className="as-muted">Undone</span>
                    <button className="as-undo" disabled={s.busy} onClick={() => void session?.redoLast()}>
                      Redo
                    </button>
                  </span>
                ) : (
                  <span className="as-muted">Undone</span>
                )
              ) : i === revertibleIdx ? (
                i === undoIdx ? (
                  <Tooltip content="Undo this turn's changes">
                    <button className="as-undo" aria-label="Undo this turn" onClick={() => void session?.undoLast()}>
                      Undo
                    </button>
                  </Tooltip>
                ) : (
                  <Tooltip content="Undo is lost on reload">
                    <button className="as-undo" aria-label="Undo this turn" disabled>Undo</button>
                  </Tooltip>
                )
              ) : null}
            </div>
          </div>
        )}
        {t.ask && pendingAsk && t.ask.lead && !t.text.includes(t.ask.lead) && (
          <p className="as-p"><Inline text={t.ask.lead} /></p>
        )}
        {t.ask && !pendingAsk && (
          <div className="as-ask">
            {t.ask.lead && !t.text.includes(t.ask.lead) && <p className="as-p"><Inline text={t.ask.lead} /></p>}
            <div className="as-question">{t.ask.question}</div>
            {t.ask.details && (
              <details className="as-why">
                <summary>More</summary>
                <Markdown text={t.ask.details} />
              </details>
            )}
            {t.ask.options.length > 0 && i < s.turns.length - 1 && (
              <div className="as-chips as-chips-answered">
                {t.ask.options.map((o) => (
                  <button key={o.label} disabled aria-pressed={o.label === picked}
                    className={`as-chip${o.label === picked ? " as-chip-picked" : ""}`}>{o.label}</button>
                ))}
              </div>
            )}
          </div>
        )}
        {t.error && (
          <div className="as-error">
            {t.error.kind === "upstream" ? (
              <>
                <div>{upstreamText(t.error.status!, t.error.body)}</div>
                {!(t.error.status === 429 && t.error.body === BUSY_BODY) && t.error.body && (
                  <details className="as-why">
                    <summary>Details</summary>
                    <pre className="as-error-body">{t.error.body}</pre>
                  </details>
                )}
              </>
            ) : (
              <div>
                {t.error.cause === "switch" ? SWITCHED_TEXT : ERROR_TEXT[t.error.kind]}
                {t.error.body ? ` ${t.error.body}` : ""}
              </div>
            )}
            {i === s.turns.length - 1 && !s.busy && errorActions(t.error)}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="assistant-panel" aria-label="Assistant"
      style={{ "--as-font": `${fontSize}px` } as CSSProperties}>
      <div className="sc-head">
        <span className="sc-mark">✦</span>
        <span className="sc-title">Assistant</span>
        <InfoTip title="Assistant" text={[
          "Describe what you want on the chart in your own words.",
          "It adds indicators, drawings and backtest rules to the focused chart.",
          "It may ask a question first. Undo reverts its last turn.",
          "It never places orders.",
        ]} />
        <span className="as-size">
          <Tooltip content="Smaller text">
            <button className="modal-close as-size-btn" aria-label="Smaller text"
              disabled={fontSize <= FONT_MIN} onClick={() => changeFont(-1)}>A−</button>
          </Tooltip>
          <Tooltip content="Larger text">
            <button className="modal-close as-size-btn as-size-up" aria-label="Larger text"
              disabled={fontSize >= FONT_MAX} onClick={() => changeFont(1)}>A+</button>
          </Tooltip>
        </span>
        <Tooltip content="Clear chat">
          <button className="modal-close as-new" aria-label="Clear chat" disabled={s.busy || s.turns.length === 0}
            onClick={() => session?.reset()}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
              strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.5 4h11" />
              <path d="M6 4V2.5h4V4" />
              <path d="M3.8 4l.7 9a1 1 0 0 0 1 .9h5a1 1 0 0 0 1-.9l.7-9" />
              <path d="M6.7 6.5v4.5M9.3 6.5v4.5" />
            </svg>
          </button>
        </Tooltip>
        <Tooltip content="Close">
          <button className="modal-close" aria-label="Close assistant" onClick={onClose}>×</button>
        </Tooltip>
      </div>
      <div className="as-body" ref={bodyRef}>
        {!session ? (
          <div className="as-muted">Open a chart to use the assistant.</div>
        ) : s.turns.length === 0 ? (
          <div className="as-empty">
            <div className="as-muted">Try one of these:</div>
            {examples.map((e) => (
              <button key={e} className="as-chip" onClick={() => submit(e)}>{e}</button>
            ))}
          </div>
        ) : (
          s.turns.map(renderTurn)
        )}
        {s.busy && (
          <div className="as-working">
            <span className="as-spin" aria-hidden="true" />
            Working…{s.working ? ` ${workingLabel(s.working)}` : ""}
          </div>
        )}
      </div>
      <div className="as-composer">
        {openAsk && (
          <div className="as-ask-dock" role="group" aria-label="Question">
            <div className="as-question">{openAsk.question}</div>
            {openAsk.details && (
              <details className="as-why"
                onToggle={() => bodyRef.current?.scrollTo?.({ top: bodyRef.current.scrollHeight })}>
                <summary>More</summary>
                <Markdown text={openAsk.details} />
              </details>
            )}
            <div className="as-chips">
              {openAsk.options.map((o, k) => (
                <Tooltip key={o.label} content={o.description ?? o.label} asChild>
                  <button className={`as-chip${k === 0 ? " as-chip-primary" : ""}`} onClick={() => submit(o.label)}>
                    <span className="as-chip-num" aria-hidden="true">{k + 1}</span><span>{o.label}</span>
                  </button>
                </Tooltip>
              ))}
              <button className="as-chip as-chip-other" onClick={() => inputRef.current?.focus()}>
                Something else…
              </button>
            </div>
          </div>
        )}
        {chart && (
          <div className="as-target">
            <Tooltip content={["This chat belongs to this chart.", "Each chart has its own chat."]}>
              <span className="as-target-chip">{chart.epic} · {tfLabel(chart.resolution)}</span>
            </Tooltip>
          </div>
        )}
        <textarea
          ref={inputRef}
          value={draft}
          placeholder={session ? "Describe what you want…" : "Open a chart first"}
          disabled={!session}
          rows={2}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (pickByKey(e)) return;
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(draft); }
          }}
        />
        {s.busy ? (
          // Undoing, redoing and rewinding aren't abortable (there is no in-flight fetch/action the
          // Stop button would cancel), so it is hidden rather than shown inert.
          s.working !== "Undoing" && s.working !== "Redoing" && s.working !== "Rewinding" && (
            <button className="as-send" onClick={() => session?.stop()}>Stop</button>
          )
        ) : (
          draft.trim() && <button className="as-send" onClick={() => submit(draft)}>Send</button>
        )}
      </div>
    </aside>
  );
}
