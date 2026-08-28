// VAULT safe event analytics.
//
// Records non-sensitive product events only. Hard rules:
//   * keys matching token/signature/secret/private/password/seed are dropped
//   * long hex/blob strings are dropped unless the key is explicitly a public
//     hash (puzzle/manifest/commit/roomcode)
//   * callers never pass secrets; this is the last line of defense
// The sink is console-only today; a compliant backend could receive the same
// whitelisted tuples without changing the call sites.

const SENSITIVE_KEY = /token|signature|secret|private|password|seed|auth|session|key\b/i;
const PUBLIC_HASH_KEY = /puzzle|manifest|commit|roomcode|room_code|heist/i;
const LONG_BLOB = /^[0-9a-f]{32,}$/i;

function sanitize(props = {}) {
  const safe = {};
  for (const [k, v] of Object.entries(props)) {
    if (SENSITIVE_KEY.test(k)) continue;
    if (typeof v === 'string' && LONG_BLOB.test(v) && !PUBLIC_HASH_KEY.test(k)) continue;
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.length > 256) continue;
    safe[k] = v;
  }
  return safe;
}

export function track(event, props = {}) {
  const safe = sanitize(props);
  try {
    console.info('[vault:event]', event, safe);
  } catch (_) {}
  return safe;
}

export const analytics = {
  track,
  sanitize,
};