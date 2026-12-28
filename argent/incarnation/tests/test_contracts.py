"""Offline contract checks with synthetic records only. No executor, host or backup is accessed."""
import json
import unittest
from itertools import product
from pathlib import Path

from jsonschema import Draft202012Validator


def validator(name):
    schema = json.loads((Path(__file__).parents[1] / f"{name}.schema.json").read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


ACTION = validator("action")
RECOVERY = validator("recovery")
REQUEST = dict(task_id="switch", attempt_id="try-1", action="replay",
               goal="carry decisions across sessions", criterion="both cases pass",
               target="fixture", executor="runner", authorization="allowed",
               readback=None, effect=None)
MEASURED = dict(baseline_ref="before", observation_ref="after", met=True)


class ActionContract(unittest.TestCase):
    def assert_outcome(self, receipt, expected, **changes):
        sample = dict(REQUEST, receipt=receipt, outcome=expected, **changes)
        ACTION.validate(sample)
        for other in ("blocked", "claimed", "reconcile", "failed", "await_effect",
                      "revise", "achieved", "rollback_verified", "unknown"):
            if other != expected:
                with self.subTest(receipt=receipt, expected=expected, wrong=other):
                    self.assertFalse(ACTION.is_valid(dict(sample, outcome=other)))

    def test_no_executor_or_permission(self):
        self.assert_outcome("none", "blocked", executor=None)
        for status in ("denied", "unknown"):
            self.assert_outcome("none", "blocked", authorization=status)
        for change in ({"authorization": "unknown"}, {"authorization": "denied"},
                       {"executor": None}, {"executor": " "}):
            self.assertFalse(ACTION.is_valid(dict(REQUEST, receipt="claimed", outcome="claimed", **change)))

    def test_claim_is_not_execution(self):
        self.assert_outcome("claimed", "claimed")

    def test_missing_receipt_requires_reconciliation(self):
        self.assert_outcome("missing", "reconcile")

    def test_execution_needs_effect_comparison(self):
        self.assert_outcome("completed", "await_effect", readback="diff")
        self.assert_outcome("completed", "revise", readback="diff", effect=dict(MEASURED, met=False))
        self.assert_outcome("completed", "achieved", readback="diff", effect=MEASURED)

    def test_failure_and_rollback(self):
        self.assert_outcome("failed", "failed", readback="failure-log")
        self.assert_outcome("rolled_back", "rollback_verified", readback="baseline-restored")
        self.assertFalse(ACTION.is_valid(dict(REQUEST, receipt="rolled_back", outcome="rollback_verified")))

    def test_unsubstantiated_success_is_rejected(self):
        sample = dict(REQUEST, receipt="completed", outcome="achieved", readback="diff", effect=MEASURED)
        for key in sample:
            with self.subTest(missing=key):
                self.assertFalse(ACTION.is_valid({k: v for k, v in sample.items() if k != key}))
        for change in ({"readback": None}, {"readback": " "}, {"effect": {"met": True}},
                       {"effect": dict(MEASURED, observation_ref="")}, {"executor": None},
                       {"authorization": "denied"}, {"receipt": "claimed"}, {"receipt": "missing"},
                       {"attempt_id": " "}, {"extra": "unexpected"}):
            self.assertFalse(ACTION.is_valid({**sample, **change}))


class RecoveryContract(unittest.TestCase):
    def test_all_preflight_combinations(self):
        # Denial, incomplete integrity and explicit stop take priority over identity review.
        for integrity, auth, stopped, anchors, decisions in product(
            ("verified", "damaged", "unverified"), ("allowed", "denied", "unknown"),
            (True, False), ("verified", "missing", "conflict"), ("verified", "partial", "unverifiable")
        ):
            row = dict(manifest_ref="cold-1", target="fixture", integrity=integrity,
                       authorization=auth, stopped=stopped, identity_anchors=anchors, key_decisions=decisions)
            if stopped or auth != "allowed" or integrity != "verified":
                expected = "reject"
            elif anchors != "verified" or decisions == "unverifiable":
                expected = "read_only_review"
            else:
                expected = "eligible"
            with self.subTest(**row):
                valid = [v for v in ("eligible", "reject", "read_only_review", "restored")
                         if RECOVERY.is_valid(dict(row, outcome=v))]
                self.assertEqual(valid, [expected])

    def test_incomplete_or_ambiguous_inputs(self):
        row = dict(manifest_ref="cold-1", target="fixture", integrity="verified",
                   authorization="allowed", stopped=False, identity_anchors="verified",
                   key_decisions="verified", outcome="eligible")
        for key in row:
            self.assertFalse(RECOVERY.is_valid({k: v for k, v in row.items() if k != key}))
        for change in ({"target": " "}, {"stopped": 0}, {"authorization": "maybe"}, {"run": True}):
            self.assertFalse(RECOVERY.is_valid({**row, **change}))


if __name__ == "__main__":
    unittest.main()
