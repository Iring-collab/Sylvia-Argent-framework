import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as core from '../core/recall-board-guards.mjs';

const bytes = new TextEncoder().encode('synthetic canonical event');
const sha256 = createHash('sha256').update(bytes).digest('hex');
function index({recovery_status = null, status = 'active', hash = sha256} = {}) {
  return {
    effective_record_status: {event: status},
    source_records: {event: {sha256: hash}},
    revision_flags_by_id: {event: ['verified-revision']},
    recovery_status
  };
}
function resolve(mergedIndex = index()) {
  return core.resolveEventRevision({recordId:'event',sourceBytes:bytes,mergedIndex});
}


test('verified SHA from original bytes preserves revision flags without mutation', () => {
  const source=index();
  const flags=source.revision_flags_by_id.event;
  const result=resolve(source);
  assert.deepEqual(result,{
    status:'active',revisionFlags:['verified-revision'],sourceVerified:true,complete:true
  });
  result.revisionFlags.push('local-only');
  assert.deepEqual(flags,['verified-revision']);
});

test('untrusted hash, unknown state, absent record fail closed', () => {
  for (const source of [index({hash:'0'.repeat(64)}),index({status:'unknown'}),{}]) {
    assert.deepEqual(resolve(source),{
      status:'unverified',revisionFlags:[],sourceVerified:false,complete:false
    });
  }
});

test('partial recovery is reported as incomplete, not silently trusted', () => {
  const result=resolve(index({recovery_status:{unreadable:1}}));
  assert.equal(result.sourceVerified,true);
  assert.equal(result.complete,false);
});

test('caller cannot substitute parsed JSON for original source bytes', () => {
  assert.throws(() => core.resolveEventRevision({
    recordId:'event',sourceBytes:'not bytes',mergedIndex:index()
  }),/sourceBytes/);
  assert.throws(() => core.resolveEventRevision({
    recordId:'',sourceBytes:bytes,mergedIndex:index()
  }),/recordId/);
});

test('coverage gate requires positive score, bounded matched terms and coverage', () => {
  assert.equal(core.passesCoverageGate({score:2,matched:2},4),true);
  assert.equal(core.passesCoverageGate({score:2,matched:1},4),false);
  assert.equal(core.passesCoverageGate({score:0,matched:3},4),false);
  assert.equal(core.passesCoverageGate({score:2,matched:1},2),true);
  assert.equal(core.passesCoverageGate({score:2,matched:2},4,{minCoverage:2}),false);
});

test('shortlist retains stable hit order and rejects non-arrays', () => {
  const source=[{id:'a',score:2,matched:1},{id:'b',score:3,matched:2},
    {id:'c',score:2,matched:3}];
  assert.deepEqual(core.shortlistRelevantHits(source,4),[source[1],source[2]]);
  assert.equal(source.length,3);
  assert.throws(() => core.shortlistRelevantHits({},4),/hits/);
});

