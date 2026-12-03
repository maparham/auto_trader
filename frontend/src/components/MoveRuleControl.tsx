// "Move SL" / "Move TP" rows of the order ticket: a muted switch, then (when on)
// what to move to, the condition and the trigger price. Controlled: the ticket
// keeps the draft in moveDraftSignal. In edit mode each change saves itself
// (onCommit): a pick at once, a typed number on blur or Enter.
import type { KeyboardEvent } from "react";
import InfoTip from "./InfoTip";
import NumberField from "./NumberField";
import Tooltip from "./Tooltip";
import { CONDITION_LABELS, type AlertCondition, type MoveRule } from "../lib/alertsApi";
import type { MoveRuleDraft } from "../lib/moveRuleDraft";

const TIP = [
  "Moves the level once, when price meets the condition.",
  "Only tightens. Never loosens your SL or TP.",
];

const OTHER_KIND_TIP = ["Set by an indicator or line alert.", "Use Edit or Remove rule."];

interface Props {
  field: "sl" | "tp";
  draft: MoveRuleDraft | null;
  precision: number;
  onChange: (d: MoveRuleDraft | null) => void;
  /** The switch. Turning on needs the ticket to seed the draft, so it owns this. */
  onToggle: (on: boolean) => void;
  saved?: MoveRule;
  /** Save the draft as it stands (edit mode). Called after a pick, and after
   *  a typed number is left or confirmed with Enter. */
  onCommit?: () => void;
  onRemove?: () => void;
  /** Open the indicator / line modal for a saved rule that is not a price rule. */
  onEdit?: () => void;
  disabled?: boolean;
  disabledReason?: string;
  busy?: boolean;
}

export default function MoveRuleControl({
  field, draft, precision, onChange, onToggle, saved, onCommit, onRemove, onEdit, disabled = false, disabledReason, busy = false,
}: Props) {
  const label = field === "sl" ? "Move SL" : "Move TP";
  const otherKind = saved != null && saved.triggerKind !== "price_level";
  const active = (draft?.on ?? false) && !disabled;
  const step = 10 ** -precision;
  // A pick saves at once; a number field saves when left or on Enter.
  const pick = (d: MoveRuleDraft) => {
    onChange(d);
    onCommit?.();
  };
  const commitOnLeave = {
    onBlur: () => onCommit?.(),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === "Enter") (e.target as HTMLElement).blur();
    },
  };

  const sw = (
    <span className="ot-prox-sw">
      <button
        type="button"
        className={`ot-switch ot-switch-muted${active || otherKind ? " on" : ""}`}
        role="switch"
        aria-label={label}
        aria-checked={active || otherKind}
        disabled={disabled || otherKind}
        onClick={() => onToggle(!(active || otherKind))}
      >
        <span className="ot-switch-knob" />
      </button>
    </span>
  );
  return (
    <div className={`ot-move${disabled ? " disabled" : ""}`}>
      <div className="ot-prox">
        <span className="ot-prox-label">
          {label} <InfoTip title={label} text={TIP} />
        </span>
        <div className="ot-prox-controls">
          {disabled && disabledReason ? <Tooltip content={disabledReason}>{sw}</Tooltip>
            : otherKind ? <Tooltip content={OTHER_KIND_TIP}>{sw}</Tooltip> : sw}
        </div>
      </div>
      {otherKind && saved && (
        <div className="ot-move-row">
          <span className="ot-move-saved">{saved.label ?? (saved.triggerKind === "line" ? "Line rule" : "Indicator rule")}</span>
          <button type="button" className="ot-move-btn" disabled={busy} onClick={onEdit}>Edit</button>
          <button type="button" className="ot-move-btn" disabled={busy} onClick={onRemove}>Remove rule</button>
        </div>
      )}
      {!active && saved && !otherKind && (
        // The switch only collapses the form; the saved rule still runs and
        // still draws its chart lines, so say so and offer the delete here.
        <div className="ot-move-row">
          <span className="ot-move-saved">Saved rule is still on</span>
          <button type="button" className="ot-move-btn" disabled={busy} onClick={onRemove}>Remove rule</button>
        </div>
      )}
      {active && draft && !otherKind && (
        <div className="ot-move-body">
          <div className="ot-move-row">
            <select
              className="ot-input ot-move-sel"
              aria-label={`${label} target`}
              value={draft.target.type}
              onChange={(e) =>
                pick({
                  ...draft,
                  target: e.target.value === "price"
                    ? { type: "price", value: Number(draft.level.toFixed(precision)) }
                    : { type: "breakeven", offset: 0 },
                })}
            >
              <option value="breakeven">Breakeven</option>
              <option value="price">Price</option>
            </select>
            {draft.target.type === "breakeven" ? (
              <span className="ot-move-field" {...commitOnLeave}>
                <span className="ot-flabel">Offset</span>
                <NumberField
                  className="ot-input num"
                  ariaLabel={`${label} offset`}
                  value={draft.target.offset}
                  step={step}
                  onChange={(n) => onChange({ ...draft, target: { type: "breakeven", offset: Math.max(0, n) } })}
                />
              </span>
            ) : (
              <span className="ot-move-field" {...commitOnLeave}>
                <NumberField
                  className="ot-input num"
                  ariaLabel={`${label} price`}
                  value={draft.target.value}
                  step={step}
                  onChange={(n) => onChange({ ...draft, target: { type: "price", value: n } })}
                />
              </span>
            )}
          </div>
          <div className="ot-move-row">
            <select
              className="ot-input ot-move-sel"
              aria-label={`${label} condition`}
              value={draft.condition}
              onChange={(e) => pick({ ...draft, condition: e.target.value as AlertCondition })}
            >
              {(Object.keys(CONDITION_LABELS) as AlertCondition[]).map((c) => (
                <option key={c} value={c}>{CONDITION_LABELS[c]}</option>
              ))}
            </select>
            <span className="ot-move-field" {...commitOnLeave}>
              <NumberField
                className="ot-input num"
                ariaLabel={`${label} trigger price`}
                value={draft.level}
                step={step}
                onChange={(n) => onChange({ ...draft, level: n })}
              />
            </span>
          </div>
          {(saved || (onCommit && busy)) && (
            <div className="ot-move-row">
              {saved && <button type="button" className="ot-move-btn" disabled={busy} onClick={onRemove}>Remove rule</button>}
              {onCommit && busy && <span className="ot-move-unsaved">Saving...</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
