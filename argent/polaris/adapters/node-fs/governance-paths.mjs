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
