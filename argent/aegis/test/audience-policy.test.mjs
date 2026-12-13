import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OWNER_VIEWER,
  PUBLIC_VIEWER,
  allowed,
  normalizeViewer,
  redactForViewer,
} from '../core/audience-policy.mjs';

test('AEGIS audience-policy: fail-closed on malformed viewer and strict group/public isolation', () => {
  assert.equal(normalizeViewer(null), null);
  assert.equal(normalizeViewer({ role: 'unknown' }), null);
  assert.equal(allowed({ audience: 'owner' }, PUBLIC_VIEWER), false);
  assert.equal(allowed({ audience: 'self' }, PUBLIC_VIEWER), false);
  assert.equal(allowed({ audience: 'public' }, PUBLIC_VIEWER), true);
  assert.equal(allowed({ audience: 'owner' }, OWNER_VIEWER), true);
  const groupViewer = { role: 'group', groupId: 'g1', scene: 'group' };
  assert.equal(allowed({ audience: 'group:g1', scene: 'group' }, groupViewer), true);
  assert.equal(allowed({ audience: 'group:g2', scene: 'group' }, groupViewer), false);
  const redacted = redactForViewer('token Bearer sk-abcdef1234567890', PUBLIC_VIEWER);
  assert.ok(!redacted.includes('sk-abcdef1234'));
});
