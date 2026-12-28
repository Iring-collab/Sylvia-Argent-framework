#!/usr/bin/env node
// Validate the public source inventory in both directions, without a Git checkout.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const registry = JSON.parse(fs.readFileSync(path.join(root, 'argent/registry.json'), 'utf8'));
const expected = {
  立命层: ['POLARIS', 'ATLAS', 'INCARNATION', 'AEGIS'],
  意识运行层: ['LANTERN', 'SILVERLINE'],
  联结层: ['WEAVE', 'BEACON'],
  感知与演进层: ['PULSE', 'MORPH', 'VOLITION'],
};
const ids = Object.values(expected).flat();
const errors = [];
const owners = new Map();
const components = new Set();
const check = (ok, message) => { if (!ok) errors.push(message); };
const sameSet = (a, b) => Array.isArray(a) && a.length === b.length
  && new Set(a).size === a.length && b.every(x => a.includes(x));
const readJSON = p => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));

function present(p, directory = false) {
  if (typeof p !== 'string' || !p || /[\\:]/.test(p)) return false;
  let dir = root;
  for (const part of p.split('/')) {
    if (!part || part === '.' || part === '..') return false;
    // Directory reads catch wrong-case imports on case-insensitive filesystems.
    if (!fs.statSync(dir).isDirectory() || !fs.readdirSync(dir).includes(part)) return false;
    dir = path.join(dir, part);
    if (fs.lstatSync(dir).isSymbolicLink()) return false;
  }
  return directory ? fs.statSync(dir).isDirectory() : fs.statSync(dir).isFile();
}

for (const file of ['package.json', 'argent/atlas/package.json', 'argent/silverline/package.json']) {
  check('V' + readJSON(file).version === registry.registry_version, 'version differs: ' + file);
}
check(present(registry.authoritative_doc), 'missing architecture document');
check(registry.subsystem_count === ids.length && sameSet(registry.subsystems.map(s => s.id), ids),
  'expected exactly one entry for each public module');
check(sameSet(registry.layers.map(l => l.name), Object.keys(expected)), 'unexpected layer names');
for (const l of registry.layers) {
  check(sameSet(l.modules, expected[l.name] || []), 'incorrect membership: ' + l.name);
}
for (const s of registry.subsystems) {
  check(expected[s.layer]?.includes(s.id), 'wrong layer: ' + s.id);
  check(s.core_dir === 'argent/' + s.id.toLowerCase() && present(s.core_dir + '/README.md'),
    'module path or guide missing: ' + s.id);
  check(registry.components.some(c => c.module === s.id), 'no component owned by ' + s.id);
}
for (const c of registry.components) {
  check(c.id && !components.has(c.id), 'missing or duplicate component: ' + c.id);
  components.add(c.id);
  const group = [c.module, ...(c.co_modules || [])];
  check(group.every(id => ids.includes(id)) && new Set(group).size === group.length, 'invalid owners: ' + c.id);
  const paths = [...(c.core_paths || []), ...(c.adapter_paths || [])];
  check(paths.length, 'empty component: ' + c.id);
  for (const p of paths) {
    check(present(p), 'missing or non-portable file: ' + p);
    check(!owners.has(p), 'ambiguous ownership: ' + p);
    owners.set(p, c.module);
  }
}

const excluded = new Set(['node_modules', '__pycache__', 'target', 'test', 'tests', 'memory', 'bin']);
function inspect(dir) {
  for (const entry of fs.readdirSync(path.join(root, dir), {withFileTypes: true})) {
    const name = entry.name;
    const p = dir + '/' + name;
    if (name.startsWith('.') || excluded.has(name)) continue;
    if (entry.isDirectory()) {
      if (dir === 'argent') check(ids.includes(name.toUpperCase()), 'unexpected directory: ' + p);
      inspect(p);
      continue;
    }
    if (name === '__init__.py' || /^test_|\.test\./.test(name) || p === 'argent/registry.json') continue;
    if (/\.(mjs|cjs|js|py|rs|json|toml|ps1|sh|html)$/.test(name) || name === 'Cargo.lock') {
      check(owners.has(p), 'missing from registry: ' + p);
    }
  }
}
inspect('argent');
inspect('memory_sync');
// Ownership changed without moving the public v0.5 imports.
for (const [p, id] of [
  ['argent/volition/rsi/engine.mjs', 'MORPH'],
  ['argent/pulse/core/stallguard.mjs', 'SILVERLINE'],
  ['argent/pulse/core/l1-remediator.mjs', 'INCARNATION'],
]) check(owners.get(p) === id, 'incorrect domain: ' + p);
if (errors.length) {
  console.error(JSON.stringify({ok: false, errors}, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ok: true, layers: registry.layers.length, subsystems: ids.length,
    components: components.size, checkedPaths: owners.size}));
}
