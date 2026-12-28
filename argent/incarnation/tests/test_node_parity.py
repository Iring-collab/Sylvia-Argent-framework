"""Check every action/effect combination and recovery precedence against the production-shaped schemas."""
import json
from itertools import product
from pathlib import Path
import subprocess
import unittest

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[3]
CHECK = """
import {readFileSync} from 'node:fs';
import {recordAction, assessRecovery} from './argent/incarnation/core/contracts.mjs';
const rows = JSON.parse(readFileSync(0, 'utf8'));
const result = rows.map(([kind, row]) => {
  try { return (kind === 'action' ? recordAction(row) : assessRecovery(row)).outcome; }
  catch (err) { if (err instanceof TypeError) return null; throw err; }
});
process.stdout.write(JSON.stringify(result));
"""


class NodeParity(unittest.TestCase):
    def compare(self, name, outcomes, rows):
        schema = json.loads((ROOT / 'argent/incarnation' / (name + '.schema.json')).read_bytes())
        validator = Draft202012Validator(schema)
        actual = json.loads(subprocess.run(
            ['node', '--input-type=module', '-e', CHECK], cwd=ROOT,
            input=json.dumps([[name, r] for r in rows]).encode(), stdout=subprocess.PIPE,
            check=True, timeout=30,
        ).stdout)
        self.assertEqual(len(actual), len(rows))
        for row, result in zip(rows, actual):
            with self.subTest(**row):
                valid = [v for v in outcomes if validator.is_valid({**row, 'outcome': v})]
                self.assertEqual(valid, [] if result is None else [result])

    def test_action_matrix(self):
        effects = [None] + [dict(baseline_ref='b', observation_ref='o', met=m) for m in (False, True)]
        rows = [
            dict(task_id='t', attempt_id='a', goal='sync', criterion='matches', action='render',
                 target='demo', executor=e, authorization=a, receipt=r, readback=b, effect=f)
            for e, a, r, b, f in product(
                (None, 'demo'), ('allowed', 'unknown', 'denied'),
                ('none', 'claimed', 'missing', 'completed', 'failed', 'rolled_back'),
                (None, 'ref'), effects)
        ]
        self.compare('action', ('blocked', 'claimed', 'reconcile', 'await_effect',
                                'revise', 'achieved', 'failed', 'rollback_verified'), rows)

    def test_recovery_matrix(self):
        rows = [
            dict(manifest_ref='b', target='demo', integrity=i, authorization=a, stopped=s,
                 identity_anchors=k, key_decisions=d)
            for i, a, s, k, d in product(
                ('verified', 'damaged', 'unverified'), ('allowed', 'denied', 'unknown'),
                (True, False), ('verified', 'missing', 'conflict'), ('verified', 'partial', 'unverifiable'))
        ]
        self.compare('recovery', ('eligible', 'read_only_review', 'reject'), rows)


if __name__ == '__main__':
    unittest.main()
