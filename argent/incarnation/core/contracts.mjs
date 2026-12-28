/**
 * INCARNATION v1. Project observations onto the two public JSON Schemas.
 * No I/O. Authority decisions and references must come from a trusted host.
 * Validate structure before taking a record across a process boundary.
 */
const text = value => typeof value === 'string' && /\S/u.test(value);
const optional = value => value === null || text(value);
const oneOf = (...choices) => value => choices.includes(value);
const authorization = oneOf('allowed', 'denied', 'unknown');

function shape(row, fields) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new TypeError('object required');
  for (const key of Object.keys(row)) {
    if (!Object.hasOwn(fields, key)) throw new TypeError('unexpected field: ' + key);
  }
  for (const [key, check] of Object.entries(fields)) {
    if (!Object.hasOwn(row, key) || !check(row[key])) throw new TypeError('invalid field: ' + key);
  }
}

const actionFields = {
  task_id: text, attempt_id: text, goal: text, criterion: text, action: text, target: text,
  executor: optional, authorization, readback: optional,
  receipt: oneOf('none', 'claimed', 'missing', 'completed', 'failed', 'rolled_back'),
  effect(value) {
    if (value === null) return true;
    shape(value, {baseline_ref: text, observation_ref: text, met: v => typeof v === 'boolean'});
    return true;
  },
};

const recoveryFields = {
  manifest_ref: text, target: text, authorization,
  integrity: oneOf('verified', 'damaged', 'unverified'),
  stopped: v => typeof v === 'boolean',
  identity_anchors: oneOf('verified', 'missing', 'conflict'),
  key_decisions: oneOf('verified', 'partial', 'unverifiable'),
};

function actionOutcome({executor, authorization, receipt, readback, effect}) {
  const permitted = executor !== null && authorization === 'allowed';
  if (!permitted && receipt !== 'none') throw new TypeError('receipt without authorized executor');
  if (permitted && receipt === 'none') throw new TypeError('receipt required for an attempt');
  if (['none', 'claimed', 'missing'].includes(receipt)) {
    if (readback !== null || effect !== null) throw new TypeError('unexpected evidence');
    return {none: 'blocked', claimed: 'claimed', missing: 'reconcile'}[receipt];
  }
  if (readback === null) throw new TypeError('readback required');
  if (receipt !== 'completed') {
    if (effect !== null) throw new TypeError('effect requires completion');
    return receipt === 'failed' ? 'failed' : 'rollback_verified';
  }
  if (effect === null) return 'await_effect';
  return effect.met ? 'achieved' : 'revise';
}

/** Each call returns an independent snapshot. A missing receipt never schedules a retry. */
export function recordAction(observation) {
  shape(observation, actionFields);
  const outcome = actionOutcome(observation);
  const effect = observation.effect === null ? null : Object.freeze({...observation.effect});
  return Object.freeze({...observation, effect, outcome});
}

/** Eligibility is a preflight result, never evidence that a restore was run. */
export function assessRecovery(observation) {
  shape(observation, recoveryFields);
  let outcome = 'eligible';
  if (observation.stopped || observation.authorization !== 'allowed' ||
      observation.integrity !== 'verified') outcome = 'reject';
  else if (observation.identity_anchors !== 'verified' ||
           observation.key_decisions === 'unverifiable') outcome = 'read_only_review';
  return Object.freeze({...observation, outcome});
}

/** Check a received snapshot including its claimed outcome. Reject contradictory evidence. */
export function verifyRecord(kind, record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || !Object.hasOwn(record, 'outcome'))
    throw new TypeError('outcome required');
  const {outcome, ...fields} = record;
  if (kind !== 'action' && kind !== 'recovery') throw new TypeError('unknown contract');
  const verified = kind === 'action' ? recordAction(fields) : assessRecovery(fields);
  if (verified.outcome !== outcome) throw new TypeError('outcome conflicts with evidence');
  return verified;
}
