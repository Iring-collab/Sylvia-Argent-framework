import { classifyLedgerReplay } from '../argent/beacon/core/ledger-replay.mjs';
import { decideContextAdmission } from '../argent/silverline/core/context-admission.mjs';
import { composeTurnContext } from '../argent/silverline/core/context-composer.mjs';
import { createState, applyIntention } from '../argent/volition/core/state.mjs';

const admission = decideContextAdmission({ kind: 'recall', scope: 'shared_memory', authorized: true, matched: true });
const context = composeTurnContext({
  recall: admission.allow ? { authorized: true, text: 'Synthetic orchid observation.', sourceRefs: ['fixture:orchid'] } : null,
});
const sourceCatalog = [{ ref: 'fixture:orchid-log', kind: 'observation', allowed: true }];
const volition = applyIntention(createState(), {
  id: 'int-orchid-note',
  kind: 'create',
  expectedRevision: 0,
  theme: 'Revisit orchid humidity log next week without urgent task pressure',
  reason: 'Curiosity about a humidity drift noticed while watering.',
  sources: ['fixture:orchid-log'],
  wait: null,
  continuationRef: null,
}, sourceCatalog, Date.parse('2026-12-13T10:00:00Z'));

console.log(JSON.stringify({
  admission,
  context,
  delivery: classifyLedgerReplay({ state: 'handled' }),
  volitionRevision: volition.state.revision,
}, null, 2));
