import test from 'node:test';
import assert from 'node:assert/strict';
import {recordAction, assessRecovery, verifyRecord} from '../core/contracts.mjs';

const action = {
  task_id: 'meeting', attempt_id: 'first', goal: 'publish the current date',
  criterion: 'matches current evidence', action: 'render', target: 'calendar',
  executor: 'local', authorization: 'allowed', receipt: 'claimed', readback: null, effect: null,
};
const effect = {baseline_ref: 'before', observation_ref: 'after', met: true};
const completed = {...action, receipt: 'completed', readback: 'card-1'};
const recovery = {
  manifest_ref: 'copy', target: 'sandbox', integrity: 'verified', authorization: 'allowed',
  stopped: false, identity_anchors: 'verified', key_decisions: 'verified',
};

test('action receipt and observed effect are separate claims', () => {
  for (const [row, expected] of [
    [{...action, executor: null, receipt: 'none'}, 'blocked'],
    [{...action, authorization: 'denied', receipt: 'none'}, 'blocked'],
    [action, 'claimed'], [{...action, receipt: 'missing'}, 'reconcile'],
    [{...completed, receipt: 'failed'}, 'failed'],
    [{...completed, receipt: 'rolled_back'}, 'rollback_verified'],
    [completed, 'await_effect'],
    [{...completed, effect: {...effect, met: false}}, 'revise'],
    [{...completed, effect}, 'achieved'],
  ]) {
    const record = recordAction(row);
    assert.equal(record.outcome, expected);
    assert.deepEqual(verifyRecord('action', JSON.parse(JSON.stringify(record))), record);
    assert.throws(() => verifyRecord('action', {...record, outcome: 'done'}));
    assert.equal(row.outcome, undefined);
  }
});

test('a completed action still needs permission, an executor, readback and a checked effect', () => {
  for (const bad of [
    {...action, authorization: 'unknown'}, {...action, executor: null},
    {...action, readback: 'unearned'}, {...action, receipt: 'none'},
    {...action, receipt: 'completed'}, {...action, task_id: ' '},
    {...completed, receipt: 'failed', effect}, {...completed, effect: {...effect, met: 1}},
    {...completed, effect: {...effect, excerpt: 'private text'}},
    {...completed, unexpected: true}, {...action, receipt: 'missing', effect},
  ]) assert.throws(() => recordAction(bad), TypeError);
  const row = recordAction({...completed, effect});
  assert.notEqual(row.effect, effect);
  assert.ok(Object.isFrozen(row) && Object.isFrozen(row.effect));
  assert.throws(() => verifyRecord('action', action));
  assert.throws(() => verifyRecord('invalid', row));
});

test('recovery preflight cannot imply a restored result', () => {
  const partial = assessRecovery({...recovery, key_decisions: 'partial'});
  assert.equal(partial.outcome, 'eligible');
  assert.equal(partial.key_decisions, 'partial');
  assert.equal(assessRecovery({...recovery, identity_anchors: 'missing'}).outcome, 'read_only_review');
  assert.equal(assessRecovery({...recovery, key_decisions: 'unverifiable'}).outcome, 'read_only_review');
  for (const bad of [{integrity: 'damaged'}, {authorization: 'unknown'}, {stopped: true}]) {
    const row = assessRecovery({...recovery, identity_anchors: 'conflict', ...bad});
    assert.equal(verifyRecord('recovery', row).outcome, 'reject');
  }
  assert.throws(() => verifyRecord('recovery', {...partial, outcome:'restored'}));
  assert.throws(() => assessRecovery({...recovery, stopped: 0}));
});
