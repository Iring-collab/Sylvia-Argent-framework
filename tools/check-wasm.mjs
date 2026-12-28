// Checks both opt-in kernels built from the same working tree. No precompiled binaries.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {createMemoryEvidence, packEvidence} from '../argent/lantern/core/evidence-wasm.mjs';
import {createRankPlanner} from '../argent/lantern/core/lantern-resonance.mjs';

const [evidencePath, resonancePath] = process.argv.slice(2);
const compile = p => new WebAssembly.Module(readFileSync(p));
const evidenceModule = compile(evidencePath);
const resonanceModule = compile(resonancePath);
for (const m of [evidenceModule, resonanceModule]) assert.deepEqual(WebAssembly.Module.imports(m), []);
assert.throws(() => createMemoryEvidence(resonanceModule), /ABI/);
const run = createMemoryEvidence(evidenceModule);
assert.throws(() => run('invalid', {}), /unknown_operation/);
assert.throws(() => run('pack', {items: [], text: 'x'.repeat(4 * 1024 * 1024)}), /input_limit/);

const row = {ptr: 'events:demo', text: '虚构温室🪴', scope: 'private', authorized: true, verified: true};
const pack = (overrides = {}, opts = {}) => packEvidence(run, {
  items:[{...row, ...overrides}], mode: 'full', privateAudience: true, ...opts,
});
assert.equal(pack({}, {privateAudience: false}).block, '');
assert.equal(pack({}, {mode: 'none'}).block, '');
assert.equal(pack({}, {cap: 1}).block, '');
for (const overrides of [
  {authorized: undefined}, {verified: false}, {verified: null}, {revoked: true},
  {status: 'superseded'}, {status: 'expired'}, {sourceLimits: ['none']}, {sourceLimits: 'full'},
]) assert.equal(pack(overrides).block, '');
const hint = pack({deliveryMode: 'hintOnly', kind: 'unused', extra: {text: 'hidden'}});
assert.ok(hint.block.includes(row.ptr));
assert.ok(!JSON.stringify(hint).match(/虚构温室|unused|hidden/));
assert.equal(pack({}, {mode: 'hintOnly'}).entries[0].deliveryMode, 'hintOnly');
assert.equal(pack({sourceLimits: ['hintOnly']}).entries[0].deliveryMode, 'hintOnly');
const selected = packEvidence(run, {
  mode: 'full', privateAudience: true, items: [{...row, authorized:false}, row],
});
assert.deepEqual(selected.entries.map(r => r.slot), [1]);
assert.deepEqual(selected.decisions.map(r => r.slot), [1]);
const full = pack();
assert.ok(full.block.includes(row.text));
assert.equal(full.entries[0].end, full.block.length);
const history = pack({status: 'superseded', supersededWarning: '旧版'}, {history: true});
assert.ok(history.block.includes('历史记录，勿作现值') && history.entries[0].grade === 'qualified');
assert.equal(pack({status: 'superseded'}, {history:true}).block, '');

const plan = createRankPlanner(resonanceModule);
const nodes = Array.from({length: 225}, (_, id) => ({id, fan: id === 0 || id === 224 ? 1 : 2}));
const edges = Array.from({length: 224}, (_, i) => ({a: nodes[i], b: nodes[i + 1]}));
const first = edges.map((_, i) => ({arc: i*2, weight: (i*13)%29}));
const expected = [...first].sort((a,b)=>b.weight-a.weight);
for (const expand of [true, false]) {
  const result = plan(edges, first, expand);
  assert.ok(result, 'expected the compiled planner to return a result, not the JS fallback');
  assert.deepEqual(result.sorted, expected);
  assert.equal(result.links.length > 0, expand);
}
assert.equal(plan(edges, first.slice(0,3), true), null);
console.log('PASS  Import-free Wasm, scope and budget checks, revision warnings, stable rank and two-hop planning.');
