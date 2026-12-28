// One explicitly authorized, synthetic calendar export in a fresh local directory.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recordAction, assessRecovery} from '../argent/incarnation/core/contracts.mjs';
import {gateCandidates} from '../argent/lantern/core/effective-revision-gate.cjs';

const readEvent = n => JSON.parse(readFileSync(
  new URL('./fixtures/meeting/demo-meeting-v' + n + '.json', import.meta.url), 'utf8'));
const [prior, correction] = [readEvent(1), readEvent(2)];
// The first record scores higher. A later explicit correction still takes priority.
const results = gateCandidates([
  {record_id: prior.record_id, score: 9},
  {record_id: correction.record_id, score: 1},
], [prior, correction]);
assert.deepEqual(results.map(r => r.record_id), [correction.record_id]);
const dir = mkdtempSync(join(tmpdir(), 'argent-calendar-'));
const card = join(dir, 'meeting.txt');
const observe = () => {
  const bytes = readFileSync(card);
  return {content: bytes.toString('utf8'), ref: 'sha256:' + createHash('sha256').update(bytes).digest('hex')};
};
const request = {
  task_id: 'meeting-card', attempt_id: 'attempt-1',
  goal: '会议信息卡跟随最新决定', criterion: '卡片内容与更正原文完全一致，原记录保留',
  action: 'update_card', target: 'meeting.txt', executor: 'local-demo',
  authorization: 'allowed', readback: null, effect: null,
};
function check(fields, expected, label) {
  const row = recordAction({...request, ...fields});
  assert.equal(row.outcome, expected);
  console.log(label + ' → ' + row.outcome);
  return row;
}

try {
  writeFileSync(card, prior.content, {flag: 'wx', mode: 0o600});
  const baseline = observe();
  assert.equal(baseline.content, prior.content);
  console.log('原安排　' + baseline.content);
  check({receipt: 'claimed'}, 'claimed', '接下任务，卡片仍是周五');
  assert.equal(observe().ref, baseline.ref);

  // Only the scratch card changes. Neither source event is edited.
  writeFileSync(card, correction.content);
  const readback = observe();
  const executed = {receipt: 'completed', readback: readback.ref};
  check(executed, 'await_effect', '执行端回读了卡片，等待核验');
  const observation = observe();
  const met = observation.content === readEvent(2).content &&
    baseline.ref !== observation.ref && readEvent(1).content === baseline.content;
  check({...executed, effect: {baseline_ref: baseline.ref, observation_ref: observation.ref, met}},
    'achieved', '独立检查　' + observation.content + ' 原记录仍在');
  console.log('再看回执丢失的情形');
  check({attempt_id: 'attempt-2', receipt: 'missing'}, 'reconcile', '先读现状，暂不重发');
  assert.equal(observe().ref, observation.ref);
  const preflight = assessRecovery({
    manifest_ref: 'fixture-backup', target: 'new-host', integrity: 'verified',
    authorization: 'allowed', stopped: false, identity_anchors: 'missing', key_decisions: 'verified',
  });
  assert.equal(preflight.outcome, 'read_only_review');
  console.log('恢复前演练　缺少身份依据 → ' + preflight.outcome);
  console.log('行动与回读演练通过。');
} finally {
  rmSync(dir, {recursive: true, force: true});
}
