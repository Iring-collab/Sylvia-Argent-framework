// ATLAS B2: private synthetic source evidence only; never inspect real private archives.
import test from 'node:test'
import assert from 'node:assert/strict'
import { RawRouteProvenance as Atlas } from '../core/raw-provenance.js'
import { summarizeLegacyCollisions } from '../core/legacy-collision-audit.js'
import { projectLegacySourceView, projectLegacySourceViewAsync } from '../core/legacy-source-view.js'

test('只有已配置的可信路由别名获得模型归属', () => {
  const p = new Atlas({modelAliases:[['fixture/model','fixture-model']]})
  p.startTurn('s',1); p.startStep('s',1,0)
  assert.equal(p.onRequestHeader('s',1,{provider:'fixture',model:'model'}),true)
  assert.equal(p.assistantMetadata('s',1,0,'web').model,'fixture-model')
  assert.equal(p.carriedRoute('s',1,0).eventBound,true)
  p.endStep('s',1,0);p.startStep('s',1,1)
  assert.equal(p.carriedRoute('s',1,1).eventBound,false)
  assert.equal(p.assistantMetadata('s',1,1,'web').model,'unknown')
  p.onRequestHeader('s',1,{provider:'other',model:'unmapped'})
  assert.equal(p.assistantMetadata('s',1,1,'web').model,'unknown')
})
const rows=[
  {producer:'plugin',record:{session_id:'a#b',seq:2,role:'user',text:'synthetic private left',raw_sha256:'aa'}},
  {producer:'qq-harvest',record:{session_id:'a#b',seq:2,role:'assistant',text:'synthetic private right'}},
  {producer:'plugin',record:{session_id:'a',seq:2,role:'user',text:'third record',raw_sha256:'cc'}}
]
test('collision audit preserves exact tuple keys, returns aggregates only, never auto-merges', () => {
  const view=summarizeLegacyCollisions(rows)
  assert.equal(view.totalRows,3)
  assert.equal(view.distinctKeys,2)
  assert.equal(view.repeatedKeys,1)
  assert.equal(view.differentTextKeys,1)
  assert.equal(view.mixedProducerKeys,1)
  assert.equal(view.collisionHandling,'review_required_no_automatic_merge')
  for(const secret of ['a#b','synthetic private left','synthetic private right','aa','cc'])
    assert.equal(JSON.stringify(view).includes(secret),false)
})
test('collision audit rejects invalid budgets before projecting any source', () => {
  assert.throws(()=>summarizeLegacyCollisions(rows,{maxRows:1}),/legacy_collision_audit_budget_exceeded/)
  assert.throws(()=>summarizeLegacyCollisions(null),/invalid legacy collision/)
})
test('sync and async source projections expose only conflict metadata and preserve invalid row reasons', async () => {
  const entries=[...rows,{producer:'plugin',record:{session_id:'broken',seq:null,role:'user',text:'untrusted'}}]
  const synchronous=projectLegacySourceView(entries)
  const streamed=await projectLegacySourceViewAsync((async function*(){yield* entries})())
  assert.deepEqual(synchronous,streamed)
  assert.equal(synchronous.invalidRowCount,1)
  assert.equal(synchronous.invalidRows[0].reason,'invalid_seq')
  assert.equal(synchronous.crossSourceGroups,1)
  assert.equal(synchronous.divergentRoleGroups,1)
  assert.equal(synchronous.automaticMerge,false)
  for(const secret of ['a#b','synthetic private left','synthetic private right'])
    assert.equal(JSON.stringify(synchronous).includes(secret),false)
  assert.throws(()=>projectLegacySourceView(entries,{maxRows:1}),/legacy_source_view_budget_exceeded/)
})
