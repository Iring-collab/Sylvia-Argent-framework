#!/usr/bin/env node
// Local Markdown references and architecture labels. No network or Git required.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const errors = [];
const skip = new Set(['node_modules','target','__pycache__','argent-data','owner_memories','private_memories','personal_memories']);
let documents = 0, links = 0;
const read = file => fs.readFileSync(file, 'utf8');
function inspect(dir) {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const name = entry.name;
    if (name.startsWith('.') || skip.has(name)) continue;
    const file = path.join(dir, name);
    if (entry.isDirectory()) { inspect(file); continue; }
    if (!entry.isFile() || !name.endsWith('.md')) continue;
    const source = read(file);
    const rel = path.relative(root, file);
    documents++;
    if (/十(?:个(?:一级|领域)?(?:子)?模[块组]|模[块组])|10-subsystem|argent-framework-v050\.png/i.test(source))
      errors.push(rel + ': obsolete module count or diagram');
    const visible = source.replace(/^\x60\x60\x60.*?^\x60\x60\x60/gms,'');
    for (const [,link] of visible.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(?:[a-z]+:|\/\/)/i.test(link)) continue;
      links++;
      const [doc, fragment] = decodeURIComponent(link).split('#');
      const dest = doc ? path.resolve(dir, doc) : file;
      const local = path.relative(root, dest);
      if (local.startsWith('..') || path.isAbsolute(local) || !fs.existsSync(dest)) {
        errors.push(rel + ': missing or external path ' + link);
      } else if (fragment && dest.endsWith('.md')) {
        const headings = Array.from(read(dest).matchAll(/^#{1,6}\s+(.+)$/gm), m =>
          m[1].trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu,'').replaceAll(' ','-'));
        if (!headings.includes(fragment)) errors.push(rel + ': check fragment ' + link);
      }
    }
  }
}
inspect(root);
const diagram = read(path.join(root,'docs/assets/argent-framework-v060.svg'));
const guide = read(path.join(root,'docs/ARCHITECTURE.md'));
const registry = JSON.parse(read(path.join(root,'argent/registry.json')));
for (const {id, cn_code, cn_title, layer} of registry.subsystems) {
  for (const label of [id, cn_code, cn_title, layer]) {
    if (!guide.includes(label) || !diagram.includes('>' + label + '<'))
      errors.push(id + ': missing label ' + label);
  }
}
if (errors.length) {
  console.error(JSON.stringify({ok: false, errors}, null, 2));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ok: true, documents, links}));
}
