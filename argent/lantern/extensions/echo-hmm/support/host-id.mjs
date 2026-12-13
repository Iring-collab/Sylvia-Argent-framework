export const SYSTEM_SEED_SESSION_ID = '00000000-0000-4000-8000-000000000001';
export function normalizeHostId(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!s) return '';
  if (s === 'native' || s === 'local' || s === 'builtin') return 'native';
  return s.replace(/[^a-z0-9._:-]+/g, '-').slice(0, 64);
}
