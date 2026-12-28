/**
 * Adapter for the optional, locally built LANTERN evidence component.
 * The caller selects a trusted compiled artifact and supplies prior authorization.
 * No production artifact lookup, implicit fallback or network request.
 */
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});
const limit = 4 * 1024 * 1024;

export function createMemoryEvidence(module) {
  if (!(module instanceof WebAssembly.Module) || WebAssembly.Module.imports(module).length !== 0)
    throw new TypeError('expected an import-free evidence module');
  const symbols = new Map(WebAssembly.Module.exports(module).map(s => [s.name, s.kind]));
  if (symbols.get('memory') !== 'memory' ||
      ['reserve', 'dispatch', 'output'].some(k => symbols.get(k) !== 'function'))
    throw new TypeError('unsupported evidence ABI');

  return function memoryEvidence(op, args) {
    // Match the native ABI. Allocate a fresh instance even after a failed request.
    const payload = encoder.encode(JSON.stringify({version: 1, op, args}));
    if (payload.length > limit) throw new RangeError('evidence_input_limit');
    const api = new WebAssembly.Instance(module).exports;
    const ptr = api.reserve(payload.length);
    if (!ptr) throw new RangeError('evidence_input_limit');
    new Uint8Array(api.memory.buffer, ptr, payload.length).set(payload);
    const length = api.dispatch();
    if (length < 1 || length > limit) throw new RangeError('evidence_output_limit');
    const response = JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.output(), length)));
    if (response.error || !Object.hasOwn(response, 'value')) throw new Error(response.error || 'evidence_output');
    return response.value;
  };
}

/**
 * Host convenience entry point. Only use already-verified, source-authorized
 * records. The per-source cap is intersected with each row's delivery mode.
 * An identifier-only result is assembled from scratch inside Rust.
 */
export function packEvidence(run, {
  items, mode = 'none', privateAudience = false, history = false,
  cap = 1600, query = '', audience = '', deep = false,
}) {
  if (!Array.isArray(items) || items.length > 512) throw new TypeError('items_required_or_over_limit');
  if (!Number.isSafeInteger(cap) || cap < 0 || cap > 65536) throw new RangeError('budget');
  const accepted = [], slots = [];
  for (const [slot, item] of items.entries()) {
    if (item?.authorized !== true || item?.verified !== true) continue;
    const limits = item.sourceLimits === undefined ? [] : item.sourceLimits;
    if (!Array.isArray(limits)) continue;
    slots.push(slot);
    accepted.push({...item, sourceLimits: [...limits, mode]});
  }
  const result = run('pack', {
    items: accepted, private: privateAudience === true, history: history === true,
    cap, query, audience, deep: deep === true,
  });
  const originalSlot = row => ({...row, slot: slots[row.slot]});
  return {...result, entries: result.entries.map(originalSlot), decisions: result.decisions.map(originalSlot)};
}
