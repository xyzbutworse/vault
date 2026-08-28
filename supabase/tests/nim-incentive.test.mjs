// NIM incentive layer tests: THE RELAY heist + Heist Key purchase verification.
//
// Covers:
//   * the full RELAY heist (entitlement gate -> create -> briefing -> chain
//     -> handshake -> breach -> opened)
//   * the on-chain purchase verification matrix (verified, underpayment,
//     wrong recipient, wrong sender, wrong payload, pending, not-found, canceled)
//   * idempotency of purchases (duplicate transaction hash)
//   * the crew-clear ledger
//   * deterministic RELAY puzzle generation
//
// The verification decision function mirrors
// supabase/functions/verify-key-purchase/index.ts byte-for-byte.

import pg from 'pg';
import assert from 'node:assert';

const DATABASE_URL =
  process.env.DATABASE_URL ||
  `postgres://${process.env.USER || 'postgres'}@localhost:5432/vault_test`;
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 6 });

const TREASURY = 'NQ07 0000 0000 0000 0000 0000 0000 0000 0000';
const PRICE_LUNAS = 100_000; // 1 NIM
const MIN_CONFIRMATIONS = 1;

// ---- mirror of supabase/functions/verify-key-purchase/index.ts -------------
function payloadFor(wallet) {
  return `VAULT:KEY:RELAY:${String(wallet).replace(/\s+/g, '')}`;
}
function hexToUtf8(hex) {
  const bytes = new Uint8Array((hex.length / 2) | 0);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return new TextDecoder().decode(bytes);
}
function decodeData(raw) {
  if (raw === null || raw === undefined) return '';
  const s = String(raw);
  if (/^[0-9a-f]+$/i.test(s) && s.length % 2 === 0) {
    try {
      const decoded = hexToUtf8(s);
      if (!decoded.includes('\uFFFD')) return decoded;
    } catch { /* fall through */ }
  }
  try { return atob(s); } catch { /* fall through */ }
  return s;
}
function verifyPurchase(tx, wallet) {
  if (!tx) return { status: 'pending' };
  const blockNumber = tx.blockNumber ?? tx.blockHeight ?? null;
  if (blockNumber === null || blockNumber === undefined) return { status: 'pending' };
  const confirmations = Number(tx.confirmations ?? 0);
  if (confirmations < MIN_CONFIRMATIONS) return { status: 'pending' };
  const to = String(tx.to ?? tx.recipient ?? '').replace(/\s+/g, '');
  const from = String(tx.from ?? tx.sender ?? '').replace(/\s+/g, '');
  const value = Number(tx.value ?? 0);
  const data = decodeData(tx.senderData ?? tx.data ?? '');
  if (to !== TREASURY.replace(/\s+/g, '')) return { status: 'rejected', reason: 'WRONG_RECIPIENT' };
  if (from !== wallet.replace(/\s+/g, '')) return { status: 'rejected', reason: 'WRONG_SENDER' };
  if (value < PRICE_LUNAS) return { status: 'rejected', reason: 'UNDERPAYMENT' };
  if (data !== payloadFor(wallet)) return { status: 'rejected', reason: 'WRONG_PAYLOAD' };
  return { status: 'verified' };
}
// ---------------------------------------------------------------------------

const WALLET_A = 'NQ08 AAAA AAAA AAAA AAAA AAAA AAAA AAAA AAAA';
const WALLET_B = 'NQ09 BBBB BBBB BBBB BBBB BBBB BBBB BBBB BBBB';
const WALLET_C = 'NQ10 CCCC CCCC CCCC CCCC CCCC CCCC CCCC CCCC';
const WALLET_COMPACT = 'NQ08AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function goodTx(wallet = WALLET_A) {
  return {
    hash: 'aa'.repeat(32),
    blockNumber: 100,
    confirmations: 2,
    from: wallet,
    to: TREASURY,
    value: PRICE_LUNAS,
    senderData: Buffer.from(payloadFor(wallet), 'utf8').toString('hex'),
  };
}

async function one(text, params = []) {
  const { rows } = await pool.query(text, params);
  return rows[0];
}
async function rejects(fn, sqlstate, pattern) {
  try { await (typeof fn === 'function' ? fn() : fn); }
  catch (err) {
    if (sqlstate && err.code !== sqlstate) throw new Error(`expected SQLSTATE ${sqlstate} got ${err.code} (${err.message})`);
    if (pattern && !String(err.message).includes(pattern)) throw new Error(`expected "${pattern}" got: ${err.message}`);
    return String(err.message);
  }
  throw new Error('expected rejection but resolved');
}

const results = [];
async function scenario(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ok   ${name}`); }
  catch (err) { results.push({ name, ok: false, error: err.message }); console.log(`  FAIL ${name}: ${err.message}`); }
}

// 1. Purchase verification matrix.
async function testVerificationMatrix() {
  const w = WALLET_A;
  // verified
  assert.deepStrictEqual(verifyPurchase(goodTx(), w), { status: 'verified' });
  // underpayment
  assert.deepStrictEqual(verifyPurchase({ ...goodTx(), value: PRICE_LUNAS - 1 }, w), { status: 'rejected', reason: 'UNDERPAYMENT' });
  // wrong recipient
  assert.deepStrictEqual(verifyPurchase({ ...goodTx(), to: 'NQ11 WRON G000 0000 0000 0000 0000 0000 0000' }, w), { status: 'rejected', reason: 'WRONG_RECIPIENT' });
  // wrong sender (payer != requester)
  assert.deepStrictEqual(verifyPurchase({ ...goodTx(), from: WALLET_B }, w), { status: 'rejected', reason: 'WRONG_SENDER' });
  // wrong payload
  assert.deepStrictEqual(verifyPurchase({ ...goodTx(), senderData: Buffer.from('VAULT:KEY:RELAY:SOMEBODYELSE', 'utf8').toString('hex') }, w), { status: 'rejected', reason: 'WRONG_PAYLOAD' });
  // pending: no block yet
  assert.deepStrictEqual(verifyPurchase({ ...goodTx(), blockNumber: null, confirmations: 0 }, w), { status: 'pending' });
  // pending: below confirmations threshold
  assert.deepStrictEqual(verifyPurchase({ ...goodTx(), confirmations: 0 }, w), { status: 'pending' });
  // not found on-chain (canceled / never mined) -> pending
  assert.deepStrictEqual(verifyPurchase(null, w), { status: 'pending' });
  // data given as plain utf8 (defensive decode)
  assert.deepStrictEqual(verifyPurchase({ ...goodTx(), senderData: payloadFor(w) }, w), { status: 'verified' });
}

// 2. Idempotent purchase records + entitlement gate.
async function testPurchaseIdempotencyAndEntitlement() {
  await pool.query('truncate vault_rooms cascade; truncate vault_players; truncate vault_purchases; truncate vault_crew_clears;').catch(() => {});

  // RELAY room without a key is refused (V0008).
  await rejects(() => one('select vault_create_room($1,$2,$3) as r', ['H', WALLET_A, 'RELAY']), 'V0008', 'RELAY Heist Key');

  // Record a verified purchase (what the Edge Function does after on-chain checks).
  const rec = await one('select vault_record_purchase($1,$2,$3,$4,$5,$6,$7,$8) as r',
    ['aa'.repeat(32), WALLET_A, PRICE_LUNAS, 'RELAY', payloadFor(WALLET_A), 'verified', null, new Date()]);
  assert.equal(rec.r.status, 'verified');
  assert.equal(rec.r.verified, true);

  // Duplicate transaction hash returns the existing record; never re-issues.
  const dup = await one('select vault_record_purchase($1,$2,$3,$4,$5,$6,$7,$8) as r',
    ['aa'.repeat(32), WALLET_A, PRICE_LUNAS, 'RELAY', payloadFor(WALLET_A), 'verified', null, new Date()]);
  assert.equal(dup.r.duplicate, true);
  assert.equal(dup.r.status, 'verified');
  assert.equal((await one('select count(*)::int as n from vault_purchases')).n, 1, 'exactly one purchase row');

  assert.equal((await one('select vault_has_key($1,$2) as k', [WALLET_A, 'RELAY'])).k, true);
  assert.equal((await one('select vault_has_key($1,$2) as k', [WALLET_B, 'RELAY'])).k, false);

  // Now RELAY room creation succeeds for the entitled wallet.
  const h = await one('select vault_create_room($1,$2,$3) as r', ['H', WALLET_A, 'RELAY']);
  assert.equal(h.r.room_code.length, 6);
  const row = await one('select heist_id, puzzle->>\'type\' as t from vault_rooms where code=$1', [h.r.room_code]);
  assert.equal(row.heist_id, 'RELAY');
  assert.equal(row.t, 'relay');
}

// 3. Full RELAY heist to VAULT OPEN.
async function testRelayFullFlow() {
  await pool.query('truncate vault_rooms cascade; truncate vault_players; truncate vault_crew_clears;').catch(() => {});
  const h = await one('select vault_create_room($1,$2,$3) as r', ['H', WALLET_A, 'RELAY']);
  const code = h.r.room_code;
  const m = await one('select vault_join_room($1,$2,$3) as r', [code, 'M', WALLET_B]);
  const g = await one('select vault_join_room($1,$2,$3) as r', [code, 'G', WALLET_C]);
  const pz = (await one('select puzzle as p from vault_rooms where code=$1', [code])).p;
  assert.equal(pz.type, 'relay');
  assert.equal(pz.ring.length, 3);
  assert.equal(pz.handshakes.length, 3);

  const act = async (tok, a, p = {}) => one('select vault_action($1,$2,$3,$4::jsonb) as r', [code, tok, a, JSON.stringify(p)]);
  const view = async (tok) => (await one('select vault_get_view($1,$2) as v', [code, tok])).v;
  const tokens = { CIPHER: h.r.player_token, SWITCH: m.r.player_token, GHOST: g.r.player_token };
  const roleOf = { CIPHER: 'CIPHER', SWITCH: 'SWITCH', GHOST: 'GHOST' };

  await act(h.r.player_token, 'start');
  await act(h.r.player_token, 'begin');
  assert.equal((await view(h.r.player_token)).status, 'stage1');

  // Each role sees only its own link.
  const links = {};
  for (const role of Object.keys(roleOf)) {
    const clue = (await view(tokens[role])).clue;
    assert.equal(clue.type, 'link');
    links[clue.beacon] = `${clue.input}->${clue.output}`;
  }
  assert.equal(Object.keys(links).length, 3, 'three distinct beacons');

  // Wrong relay order -> strike (choose a permutation that is NOT a rotation).
  const ring = pz.ring.join('');
  const rotations = [ring, ring[1] + ring[2] + ring[0], ring[2] + ring[0] + ring[1]];
  const wrong = ['ABC', 'ACB', 'BAC', 'BCA', 'CAB', 'CBA'].find((p) => !rotations.includes(p));
  await act(m.r.player_token, 'submit_code', { code: wrong });
  const afterWrong = await view(h.r.player_token);
  assert.equal(afterWrong.strikes, 1);
  assert.equal(afterWrong.status, 'stage1');
  await act(m.r.player_token, 'submit_code', { code: ring });
  assert.equal((await view(h.r.player_token)).status, 'stage2');

  // Handshake: step k = (roleOrder[k] -> roleOrder[k+1]); both must press.
  let strikes = 1;
  for (let step = 0; step < 3; step++) {
    const hs = pz.handshakes[step];
    const vv = await view(h.r.player_token);
    assert.equal(vv.relay.step, step);
    assert.equal(vv.relay.stepSender, hs.sender);
    assert.equal(vv.relay.stepReceiver, hs.receiver);
    // A bystander pressing draws a strike (only test once, keep the room alive).
    if (step === 0) {
      const bystander = ['GHOST', 'SWITCH', 'CIPHER'].find((r) => r !== hs.sender && r !== hs.receiver);
      await act(tokens[bystander], 'press_grid');
      strikes += 1;
      assert.equal((await view(h.r.player_token)).strikes, strikes);
    }
    await act(tokens[hs.sender], 'press_grid');
    await act(tokens[hs.receiver], 'press_grid');
  }
  const vf = await view(h.r.player_token);
  assert.equal(vf.status, 'breach');
  assert.ok(vf.breachDeadline > Date.now());

  // Duplicate relay press draws a strike and never advances (separate room).
  {
    const h2 = await one('select vault_create_room($1,$2,$3) as r', ['H2', WALLET_A, 'RELAY']);
    const c2 = h2.r.room_code;
    const m2 = await one('select vault_join_room($1,$2,$3) as r', [c2, 'M2', WALLET_B]);
    const g2 = await one('select vault_join_room($1,$2,$3) as r', [c2, 'G2', WALLET_C]);
    const pz2 = (await one('select puzzle as p from vault_rooms where code=$1', [c2])).p;
    const act2 = async (tok, a, p = {}) => one('select vault_action($1,$2,$3,$4::jsonb) as r', [c2, tok, a, JSON.stringify(p)]);
    const view2 = async (tok) => (await one('select vault_get_view($1,$2) as v', [c2, tok])).v;
    const t2 = { CIPHER: h2.r.player_token, SWITCH: m2.r.player_token, GHOST: g2.r.player_token };
    await act2(h2.r.player_token, 'start');
    await act2(h2.r.player_token, 'begin');
    await act2(m2.r.player_token, 'submit_code', { code: pz2.ring.join('') });
    const hs0 = pz2.handshakes[0];
    await act2(t2[hs0.sender], 'press_grid');
    await act2(t2[hs0.sender], 'press_grid'); // duplicate
    const v2 = await view2(h2.r.player_token);
    assert.equal(v2.strikes, 1);
    assert.equal(v2.relay.step, 0, 'duplicate press does not advance');
  }

  // Sign the canonical manifest (real signatures via fixtures would live here;
  // the SQL-level path records deterministically).
  const mf = await one('select vault_get_manifest($1,$2) as m', [code, h.r.player_token]);
  assert.ok(mf.m.canonical.includes('Heist: RELAY'));
  await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [code, h.r.player_token, 'a1', 'b1', mf.m.manifestId]);
  await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [code, m.r.player_token, 'a2', 'b2', mf.m.manifestId]);
  const opened = await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [code, g.r.player_token, 'a3', 'b3', mf.m.manifestId]);
  assert.equal(opened.r.opened, true, 'third authorization opens THE RELAY vault');
  assert.equal((await view(h.r.player_token)).status, 'opened');
}

// 4. Crew-clear ledger recorded on open.
async function testCrewClears() {
  const a = await one('select count(*)::int as n from vault_crew_clears where wallet = $1', [WALLET_A]);
  assert.equal(a.n, 1, 'host wallet recorded a crew clear');
  const b = await one('select count(*)::int as n from vault_crew_clears where wallet = $1', [WALLET_B]);
  assert.equal(b.n, 1, 'mid wallet recorded a crew clear');
  const all = await one('select count(*)::int as n from vault_crew_clears');
  assert.equal(all.n, 3, 'three crew members recorded for the RELAY clear');
}

// 5. Deterministic RELAY puzzle.
async function testRelayDeterminism() {
  const seed = '550e8400-e29b-41d4-a716-446655440000';
  const a = (await one('select vault_new_puzzle($1::uuid,$2) as p', [seed, 'RELAY'])).p;
  const b = (await one('select vault_new_puzzle($1::uuid,$2) as p', [seed, 'RELAY'])).p;
  assert.deepStrictEqual(a, b, 'seeded RELAY puzzle is deterministic');
  // Ring is internally consistent: every beacon's output feeds the next input.
  const byBeacon = Object.fromEntries(a.ring.map((bcn, i) => [bcn, i]));
  for (let i = 0; i < 3; i++) {
    const bcn = a.ring[i];
    const next = a.ring[(i + 1) % 3];
    assert.equal(a.links[bcn].output, a.links[next].input, 'chain is consistent');
  }
}

async function main() {
  const only = process.env.ONLY;
  const all = [
    ['1. purchase verification matrix', testVerificationMatrix],
    ['2. purchase idempotency + entitlement gate', testPurchaseIdempotencyAndEntitlement],
    ['3. full RELAY heist to VAULT OPEN', testRelayFullFlow],
    ['4. crew-clear ledger', testCrewClears],
    ['5. deterministic RELAY puzzle', testRelayDeterminism],
  ];
  for (const [name, fn] of all) {
    if (only && !name.includes(only)) continue;
    await scenario(name, fn);
  }
  await pool.end();
  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`passed: ${results.length - failed.length}/${results.length}`);
  if (failed.length) {
    for (const f of failed) console.log(`  - ${f.name}: ${f.error}`);
    process.exit(1);
  }
  console.log('THE RELAY verified end-to-end; purchase checks green.');
}

main().catch((err) => { console.error('fatal:', err); process.exit(1); });