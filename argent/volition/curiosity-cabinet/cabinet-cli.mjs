#!/usr/bin/env node
import path from 'node:path';
import { addCurio, addNote, listCurios, strollCabinet, getStats } from './cabinet-core.mjs';

const [cmd = 'stats', ...rest] = process.argv.slice(2);
const flag = (name, def = '') => {
  const i = rest.indexOf('--' + name);
  return i >= 0 && i + 1 < rest.length ? rest[i + 1] : def;
};
const storeDir = path.resolve(flag('dir', path.join(process.cwd(), 'argent-data', 'curiosity-cabinet')));

if (cmd === 'add') {
  const res = addCurio(storeDir, {
    shelf: flag('shelf', 'unsolved'),
    title: flag('title', 'Untitled Reflection'),
    body: flag('body', ''),
    visibility: flag('visibility', 'agent_internal'),
    tags: flag('tags', '').split(',').map((x) => x.trim()).filter(Boolean),
  });
  console.log(JSON.stringify(res, null, 2));
} else if (cmd === 'note') {
  console.log(JSON.stringify(addNote(storeDir, flag('id'), { text: flag('text') }), null, 2));
} else if (cmd === 'list') {
  console.log(JSON.stringify(listCurios(storeDir, { audience: flag('audience', 'private'), includeInternal: true }), null, 2));
} else if (cmd === 'stroll') {
  console.log(JSON.stringify(strollCabinet(storeDir, { count: Number(flag('count', '1')), audience: flag('audience', 'private'), includeInternal: true }), null, 2));
} else {
  console.log(JSON.stringify(getStats(storeDir, { audience: flag('audience', 'private'), includeInternal: true }), null, 2));
}
