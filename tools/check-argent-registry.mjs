#!/usr/bin/env node
// tools/check-argent-registry.mjs — Bidirectional gate for ARGENT 10-subsystem public registry
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REG_PATH = path.join(ROOT, 'argent', 'registry.json');
const EXPECTED = [
  'POLARIS', 'AEGIS', 'ATLAS', 'WEAVE', 'LANTERN',
  'SILVERLINE', 'MORPH', 'PULSE', 'BEACON', 'VOLITION',
];

const errors = [];
if (!fs.existsSync(REG_PATH)) {
  console.error(JSON.stringify({ ok: false, errors: ['argent/registry.json missing'] }));
  process.exit(1);
}

const reg = JSON.parse(fs.readFileSync(REG_PATH, 'utf8'));
const ids = (reg.subsystems || []).map((s) => s.id);
if (reg.subsystem_count !== 10 || ids.length !== 10) {
  errors.push(`expected 10 subsystems, got count=${reg.subsystem_count} len=${ids.length}`);
}
for (const id of EXPECTED) {
  if (!ids.includes(id)) errors.push(`missing subsystem: ${id}`);
}

let checkedPaths = 0;
for (const comp of reg.components || []) {
  if (!EXPECTED.includes(comp.module)) errors.push(`invalid module on ${comp.id}: ${comp.module}`);
  for (const p of [...(comp.core_paths || []), ...(comp.adapter_paths || [])]) {
    checkedPaths++;
    if (!fs.existsSync(path.join(ROOT, p))) {
      errors.push(`missing registered path (${comp.id}): ${p}`);
    }
  }
}

const dirs = fs.readdirSync(path.join(ROOT, 'argent'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== '__pycache__')
  .map((d) => d.name.toUpperCase());
for (const d of dirs) {
  if (!EXPECTED.includes(d)) errors.push(`unregistered argent/ directory: ${d}`);
}
for (const id of EXPECTED) {
  if (!dirs.includes(id)) errors.push(`missing argent/ directory: ${id.toLowerCase()}`);
}

for (const docRel of ['README.md', 'AGENTS.md', 'docs/ARCHITECTURE.md', 'docs/RELEASE_SCOPE.md']) {
  const txt = fs.readFileSync(path.join(ROOT, docRel), 'utf8');
  if (/\u4e5d\u6a21\u5757|\u4e5d\u4e2a\u6a21\u5757|nine ARGENT/i.test(txt)) {
    errors.push(`stale 9-module wording in ${docRel}`);
  }
}

if (errors.length > 0) {
  console.error(JSON.stringify({ ok: false, errors }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, subsystems: 10, components: reg.components.length, checkedPaths }));
