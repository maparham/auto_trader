"""Bare 0/1 event outputs as conditions (`RSI.bearDiv` means `> 0`)."""
import json
import pathlib

from auto_trader.indicators.alert_specs import ALERT_SPECS
from auto_trader.indicators.registry import event_outputs, resolve_instances
from auto_trader.strategy.expr import nodes as N
from auto_trader.strategy.expr.parser import parse

CORPUS = json.loads(
    (pathlib.Path(__file__).parents[2] / "frontend/src/lib/expr/corpus.json").read_text()
)


def test_every_event_output_has_a_bare_corpus_row():
    """The frontend copies each type's event list by hand (exprInstances.ts
    `events`). A corpus row naming every event output bare makes both stacks
    agree on the list: a new event on either side fails one of them."""
    ok_exprs = " ".join(c["expr"] for c in CORPUS if c.get("instances") and c["error"] is None)
    missing = []
    for t in ALERT_SPECS:
        raw = {t: {"type": t, "calcParams": [14] if t == "RSI" else [], "extendData": {}}}
        inst = resolve_instances(raw).get(t)
        if inst is None:
            continue
        missing += [f"{t}.{o}" for o in sorted(event_outputs(inst)) if f"{t}.{o}" not in ok_exprs]
    assert not missing, f"add a bare corpus row for: {missing}"


def test_bare_ref_reads_as_greater_than_zero():
    row = parse("RSI.bearDiv[-1]")
    assert N.is_bare_event(row)
    assert row.op == ">" and row.right.value == 0.0
    assert (row.start, row.end) == (0, len("RSI.bearDiv[-1]"))


def test_explicit_compare_is_not_bare():
    assert not N.is_bare_event(parse("RSI.bearDiv > 0"))
