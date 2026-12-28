import fs from 'node:fs';
import path from 'node:path';

const FIXED = new Set(['Privacy_Fence.md', 'Interim_Directives.md']);
const PERSONA_RE = /^Persona_v\d+(?:\.\d+)*\.md$/;

export function governancePath(root, logical) {
  if (typeof logical !== 'string' || logical.includes('..') || !logical.startsWith('persona/')) {
    throw new Error('Unsupported logical governance path: ' + logical);
  }
  const parts = logical.split('/');
  if (parts.length !== 2) throw new Error('Unsupported logical governance path: ' + logical);
  const name = parts[1];
  let modPath;
  if (PERSONA_RE.test(name)) {
    modPath = path.join(root, 'argent', 'polaris', 'assets', 'persona', name);
  } else if (FIXED.has(name)) {
    modPath = path.join(root, 'argent', 'aegis', 'rules', name);
  } else {
    throw new Error('Unsupported governance document: ' + logical);
  }
  if (fs.existsSync(modPath)) return modPath;
  const legacy = path.join(root, 'persona', name);
  if (fs.existsSync(legacy)) return legacy;
  return modPath;
}

/**
 * Read the public starter's explicit declaration. An old filename elsewhere in
 * the document is not an active declaration. Never pick a version by sorting.
 */
export function declaredPersona(root) {
  let document;
  try {
    document = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  } catch { return null; }
  const declarations = new Set();
  let fenced = false;
  for (const raw of document.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(?:\x60{3}|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const label = line.match(/^(?:[-*]\s*)?persona\s*[:：]\s*(.*)$/i);
    if (!label) continue;
    const m = label[1].match(/^\x60?(?:(?:argent\/polaris\/assets\/)?persona\/)?(Persona_(v\d+(?:\.\d+)*)\.md)\x60?$/);
    if (!m) return null;
    declarations.add(m[1]);
  }
  if (declarations.size !== 1) return null;
  const [name] = declarations;
  return {name, version: name.slice(8, -3), path: governancePath(root, 'persona/' + name)};
}
