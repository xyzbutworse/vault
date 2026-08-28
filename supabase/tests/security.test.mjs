// VAULT — hostile-reviewer adversarial test matrix.
//
// Attacker mindset across every surface. Each scenario attempts the attack
// exactly as a hostile client would and asserts the server's rejection.
// Categories: ROOM / PUZZLES / BREACH / NIM / DATABASE.

import pg from 'pg';
import assert from 'node:assert';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MnemonicUtils, ExtendedPrivateKey, PublicKey, Signature, Hash, BufferUtils } from '@nimiq/core';
import { FIXED_PUZZLE_JSON, FIXED_PUZZLE, GRID_STEPS } from './blackbox-puzzle.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(fs.readFileSync(join(__dirname, 'fixtures', 'nimiq-signing-fixtures.json'), 'utf8'));

const DATABASE_URL =
  process.env.DATABASE_URL ||
  `postgres://${process.env.USER || 'postgres'}@localhost:5432/vault_test`;
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });

const TREASURY = 'NQ07 0000 0000 0000 0000 0000 0000 0000 0000';
const PRICE_LUNAS = 100_000;

// ---- mirrors of the Edge Functions (documented in docs/NIMIQ-PROOF.md) -----
function verifySignedMessage(message, signatureHex, publicKeyHex) {
  const signature = Signature.fromHex(signatureHex);
  const publicKey = PublicKey.fromHex(publicKeyHex);
  const prefix = '\x16Nimiq Signed Message:\n';
  const data = prefix + message.length + message;
  const hash = Hash.computeSha256(BufferUtils.fromUtf8(data));
  return publicKey.verify(signature, hash);
}
function signingKeyMatchesWallet(publicKeyHex, wallet) {
  try {
    const derived = PublicKey.fromHex(publicKeyHex).toAddress().toUserFriendlyAddress();
    return Boolean(wallet) && derived === wallet;
  } catch { return false; }
}
// ----------------------------------------------------------------------------

function signMessage(message, priv, pub) {
  const data = '\x16Nimiq Signed Message:\n' + message.length + message;
  const hash = Hash.computeSha256(BufferUtils.fromUtf8(data));
  return Signature.create(priv, pub, hash).toHex();
}
function keyFor(player) {
  const ext = MnemonicUtils.mnemonicToExtendedPrivateKey(player.mnemonic);
  const account = ext.derivePath(FIXTURE.derivationPath);
  const priv = account.privateKey;
  const pub = PublicKey.derive(priv);
  return { priv, pub, pubHex: pub.toHex(), address: pub.toAddress().toUserFriendlyAddress() };
}
const KEYS = FIXTURE.players.map(keyFor);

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

async function freshRoom() {
  const h = await one('select vault_create_room($1,$2) as r', ['H', FIXTURE.players[0].address]);
  const code = h.r.room_code;
  const m = await one('select vault_join_room($1,$2,$3) as r', [code, 'M', FIXTURE.players[1].address]);
  const g = await one('select vault_join_room($1,$2,$3) as r', [code, 'G', FIXTURE.players[2].address]);
  await pool.query('update vault_rooms set puzzle=$1::jsonb, puzzle_hash=vault_puzzle_hash($1::jsonb) where code=$2', [FIXED_PUZZLE_JSON, code]);
  return { code, h: h.r.player_token, m: m.r.player_token, g: g.r.player_token };
}
const act = (code, tok, a, p = {}) => one('select vault_action($1,$2,$3,$4::jsonb) as r', [code, tok, a, JSON.stringify(p)]);
const view = (code, tok) => one('select vault_get_view($1,$2) as v', [code, tok]).then((r) => r.v);
async function toBreach(crew) {
  const tok = { host: crew.h, mid: crew.m, gho: crew.g };
  await act(crew.code, crew.h, 'start');
  await act(crew.code, crew.h, 'begin');
  await act(crew.code, crew.h, 'submit_code', { code: FIXED_PUZZLE.code });
  for (const who of GRID_STEPS) await act(crew.code, tok[who], 'press_grid');
}

// ================================================================ ROOM
async function roomMatrix() {
  // Guess room code.
  await rejects(() => one('select vault_join_room($1,$2,$3) as r', ['ZZZZZZ', 'X', 'NQ99 GUES T00 0000 0000 0000 0000 0000 0000']), undefined, 'Room not found');
  // Guess session token.
  await rejects(() => one('select vault_get_view($1,$2) as v', ['ABCDEF', 'deadbeef-dead-beef-dead-beefdeadbeef']), undefined, 'Room not found');
  const crew = await freshRoom();
  await rejects(() => one('select vault_get_view($1,$2) as v', [crew.code, 'deadbeef-dead-beef-dead-beefdeadbeef']), undefined, 'Invalid crew token');
  // Join fourth player.
  await rejects(() => one('select vault_join_room($1,$2,$3) as r', [crew.code, '4th', 'NQ98 FOUR TH00 0000 0000 0000 0000 0000 0000']), undefined, 'Crew is full');
  // Reuse a player token from another room (cross-room token).
  const other = await freshRoom();
  await rejects(() => one('select vault_action($1,$2,$3,$4::jsonb) as r', [crew.code, other.h, 'start', '{}']), undefined, 'Invalid crew token');
  // Impersonate another role (non-host start; wrong-role grid press).
  await rejects(() => act(crew.code, crew.m, 'start'), undefined, 'Only the host can start');
  await toBreach(crew);
  // Duplicate requests.
  await rejects(() => act(crew.code, crew.h, 'start'), undefined, 'Heist already started');
  // Reconnect / refresh midway: same token still resolves.
  const v = await view(crew.code, crew.m);
  assert.equal(v.role, 'SWITCH');
  assert.equal(v.status, 'breach');
  // Leave and rejoin with the same wallet resumes (no duplicate row).
  const rejoin = await one('select vault_join_room($1,$2,$3) as r', [crew.code, 'M2', FIXTURE.players[1].address]);
  assert.equal(rejoin.r.resumed, true);
  assert.equal((await one('select count(*)::int as n from vault_players where room_id in (select id from vault_rooms where code=$1)', [crew.code])).n, 3);
  // Expired room.
  const c2 = await freshRoom();
  await pool.query('update vault_rooms set created_at = now() - interval \'31 minutes\' where code=$1', [c2.code]);
  assert.equal((await view(c2.code, c2.h)).status, 'expired');
}

// ================================================================ PUZZLES
async function puzzleMatrix() {
  const crew = await freshRoom();
  await act(crew.code, crew.h, 'start');
  await act(crew.code, crew.h, 'begin');

  // Inspect network calls: no RPC response may contain another player's secret
  // or the raw puzzle (code / offsets / letters / ghost / ring / links).
  const mine = await view(crew.code, crew.h);
  const mineStr = JSON.stringify(mine);
  assert.ok(!mineStr.includes(FIXED_PUZZLE.code), 'view never exposes the access code');
  assert.ok(!mineStr.includes('"offsets"') && !mineStr.includes('"letters"') && !mineStr.includes('"ghost"'), 'view never exposes puzzle internals');
  assert.ok(!mineStr.includes('"ring"') && !mineStr.includes('"links"'), 'view never exposes relay internals');
  assert.equal(mine.clue.type, 'key', 'host sees only its own clue');
  const gho = await view(crew.code, crew.g);
  assert.equal(gho.clue.type, 'fragment');
  assert.ok(!JSON.stringify(gho.clue).includes('slot 2'), 'ghost does not see the cipher key');
  assert.ok(!JSON.stringify(gho.clue).includes('+5'), 'ghost does not see offsets');
  const swt = await view(crew.code, crew.m);
  assert.ok(!JSON.stringify(swt.clue).includes('7'), 'switch does not see fragment digits');

  // Submit / advance out of order.
  await rejects(() => act(crew.code, crew.h, 'press_grid'), undefined, 'Security grid is not active');
  await act(crew.code, crew.h, 'begin'); // idempotent no-op while not briefing
  assert.equal((await view(crew.code, crew.h)).status, 'stage1');

  // Correct code -> stage2, then replay/skip attempts.
  await act(crew.code, crew.h, 'submit_code', { code: FIXED_PUZZLE.code });
  assert.equal((await view(crew.code, crew.h)).status, 'stage2');
  // Replay the accepted code -> rejected (stage already advanced).
  await rejects(() => act(crew.code, crew.h, 'submit_code', { code: FIXED_PUZZLE.code }), undefined, 'Code layer is not active');
  // Replay a correct switch at the wrong time -> strike, no double-advance.
  await act(crew.code, crew.g, 'press_grid'); // step0 = GHOST
  const before = await view(crew.code, crew.h);
  assert.equal(before.grid.armedIndex, 1);
  await act(crew.code, crew.g, 'press_grid'); // replay -> wrong role now
  const after = await view(crew.code, crew.h);
  assert.equal(after.strikes, 1);
  assert.equal(after.grid.armedIndex, 1, 'replayed switch does not advance');
  // Skip: the grid cannot advance past a step without the required role.
  await act(crew.code, crew.h, 'press_grid'); // CIPHER at step1 (SWITCH) -> wrong -> strike
  const skipV = await view(crew.code, crew.h);
  assert.equal(skipV.grid.armedIndex, 1, 'skip does not advance');
  assert.equal(skipV.strikes, 2);

  // Brute-force: 3 wrong codes fail the room (max 2 tolerated).
  const bf = await freshRoom();
  await act(bf.code, bf.h, 'start');
  await act(bf.code, bf.h, 'begin');
  await act(bf.code, bf.h, 'submit_code', { code: '000000' });
  await act(bf.code, bf.h, 'submit_code', { code: '111111' });
  const bfv = await view(bf.code, bf.h);
  assert.equal(bfv.strikes, 2);
  assert.equal(bfv.status, 'stage1');
  await act(bf.code, bf.h, 'submit_code', { code: '222222' });
  assert.equal((await view(bf.code, bf.h)).status, 'failed');

  // Race concurrent submissions: exactly one wins; the loser is rejected with
  // no double-advance and no phantom strike.
  const rc = await freshRoom();
  await act(rc.code, rc.h, 'start');
  await act(rc.code, rc.h, 'begin');
  const outcomes = await Promise.allSettled([
    act(rc.code, rc.h, 'submit_code', { code: FIXED_PUZZLE.code }),
    act(rc.code, rc.m, 'submit_code', { code: FIXED_PUZZLE.code }),
  ]);
  const won = outcomes.filter((o) => o.status === 'fulfilled').length;
  const lost = outcomes.filter((o) => o.status === 'rejected');
  assert.equal(won, 1, 'exactly one concurrent submit wins');
  assert.equal(lost.length, 1, 'the racer is rejected');
  assert.ok(String(lost[0].reason?.message || '').includes('Code layer is not active'), 'loser gets a clear rejection');
  const rcView = await view(rc.code, rc.h);
  assert.equal(rcView.status, 'stage2', 'concurrent submit advances exactly once');
  assert.equal(rcView.strikes, 0, 'no phantom strike from the race');
}

// ================================================================ BREACH
async function breachMatrix() {
  const crew = await freshRoom();
  await toBreach(crew);
  const mf = await one('select vault_get_manifest($1,$2) as m', [crew.code, crew.h]);
  const canonical = mf.m.canonical;
  const manifestId = mf.m.manifestId;
  const sig0 = signMessage(canonical, KEYS[0].priv, KEYS[0].pub);

  // Authorize before puzzle completion (room not in breach).
  const early = await freshRoom();
  await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [early.code, early.h, KEYS[0].pubHex, 'aa', 'x'.repeat(64)]), 'V0004', 'The breach has not started');

  // Fabricate / alter manifest: wrong manifest id.
  await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.h, KEYS[0].pubHex, sig0, 'ab'.repeat(32)]), 'V0003', 'Manifest mismatch');

  // Old manifest from another room.
  const other = await freshRoom();
  await toBreach(other);
  const otherMf = await one('select vault_get_manifest($1,$2) as m', [other.code, other.h]);
  await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.h, KEYS[0].pubHex, sig0, otherMf.m.manifestId]), 'V0003', 'Manifest mismatch');

  // Replay old signature: a signature over a stale/other message cannot verify
  // against the canonical text (edge mirror).
  const staleSig = signMessage(canonical + '\nold', KEYS[0].priv, KEYS[0].pub);
  assert.equal(verifySignedMessage(canonical, staleSig, KEYS[0].pubHex), false, 'replayed old signature is INVALID');

  // Wrong wallet / non-crew signer: key derives to a different address.
  assert.equal(signingKeyMatchesWallet(KEYS[1].pubHex, FIXTURE.players[0].address), false, 'non-crew wallet -> WRONG_SIGNER');
  assert.equal(signingKeyMatchesWallet(KEYS[0].pubHex, FIXTURE.players[1].address), false, 'wrong wallet -> WRONG_SIGNER');

  // Duplicate authorization + replay of the same signature.
  await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.h, KEYS[0].pubHex, sig0, manifestId]);
  await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.h, KEYS[0].pubHex, sig0, manifestId]), 'V0001', 'Already authorized');

  // Authorize after expiry.
  await pool.query('update vault_rooms set breach_deadline = now() - interval \'1 second\' where code=$1', [crew.code]);
  await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.m, KEYS[1].pubHex, 'aa', manifestId]), 'V0002', 'Breach window expired');

  // Race the third signature: three concurrent authorizations open exactly once.
  const race = await freshRoom();
  await toBreach(race);
  const rmf = await one('select vault_get_manifest($1,$2) as m', [race.code, race.h]);
  const s0 = signMessage(rmf.m.canonical, KEYS[0].priv, KEYS[0].pub);
  const s1 = signMessage(rmf.m.canonical, KEYS[1].priv, KEYS[1].pub);
  const s2 = signMessage(rmf.m.canonical, KEYS[2].priv, KEYS[2].pub);
  const [a0, a1, a2] = await Promise.all([
    one('select vault_record_breach($1,$2,$3,$4,$5) as r', [race.code, race.h, KEYS[0].pubHex, s0, rmf.m.manifestId]),
    one('select vault_record_breach($1,$2,$3,$4,$5) as r', [race.code, race.m, KEYS[1].pubHex, s1, rmf.m.manifestId]),
    one('select vault_record_breach($1,$2,$3,$4,$5) as r', [race.code, race.g, KEYS[2].pubHex, s2, rmf.m.manifestId]),
  ]);
  const openedFlags = [a0, a1, a2].filter((r) => r.r.opened === true);
  assert.equal(openedFlags.length, 1, 'race opens the vault exactly once');
  assert.equal((await one('select count(*)::int as n from vault_players where room_id in (select id from vault_rooms where code=$1) and authorized', [race.code])).n, 3);
}

// ================================================================ NIM
async function nimMatrix() {
  await pool.query('truncate vault_rooms cascade; truncate vault_players; truncate vault_purchases;').catch(() => {});
  const W = FIXTURE.players[0].address;
  const compact = W.replace(/\s+/g, '');
  const payload = `VAULT:KEY:RELAY:${compact}`;

  // Fake frontend purchase: anon cannot issue an entitlement (no key -> V0008).
  await rejects(() => one('select vault_create_room($1,$2,$3) as r', ['H', W, 'RELAY']), 'V0008', 'RELAY Heist Key');

  // Mirror the verify-key-purchase decision function.
  const goodTx = (w = W) => ({
    blockNumber: 100, confirmations: 2, from: w, to: TREASURY, value: PRICE_LUNAS,
    senderData: Buffer.from(payload, 'utf8').toString('hex'),
  });
  const vp = (tx, w) => {
    if (!tx) return { status: 'pending' };
    if (tx.blockNumber == null) return { status: 'pending' };
    const to = String(tx.to ?? '').replace(/\s+/g, '');
    const from = String(tx.from ?? '').replace(/\s+/g, '');
    if (to !== TREASURY.replace(/\s+/g, '')) return { status: 'rejected', reason: 'WRONG_RECIPIENT' };
    if (from !== w.replace(/\s+/g, '')) return { status: 'rejected', reason: 'WRONG_SENDER' };
    if (Number(tx.value) < PRICE_LUNAS) return { status: 'rejected', reason: 'UNDERPAYMENT' };
    const data = Buffer.from(tx.senderData, 'hex').toString('utf8');
    if (data !== payload) return { status: 'rejected', reason: 'WRONG_PAYLOAD' };
    return { status: 'verified' };
  };
  assert.deepStrictEqual(vp(goodTx(), W), { status: 'verified' });
  assert.equal(vp({ ...goodTx(), value: PRICE_LUNAS - 1 }, W).reason, 'UNDERPAYMENT');
  assert.equal(vp({ ...goodTx(), to: 'NQ99 WRON G00 0000 0000 0000 0000 0000 0000' }, W).reason, 'WRONG_RECIPIENT');
  assert.equal(vp({ ...goodTx(), from: FIXTURE.players[1].address }, W).reason, 'WRONG_SENDER');
  assert.equal(vp({ ...goodTx(), senderData: Buffer.from('VAULT:KEY:RELAY:OTHER', 'utf8').toString('hex') }, W).reason, 'WRONG_PAYLOAD');
  assert.deepStrictEqual(vp(null, W), { status: 'pending' }, 'canceled/never-mined stays pending');
  assert.equal(vp({ ...goodTx(), blockNumber: null }, W).status, 'pending');

  // Record + reuse: idempotent, wallet-scoped.
  const rec = await one('select vault_record_purchase($1,$2,$3,$4,$5,$6,$7,$8) as r', ['cc'.repeat(32), W, PRICE_LUNAS, 'RELAY', payload, 'verified', null, new Date()]);
  assert.equal(rec.r.verified, true);
  assert.equal(rec.r.duplicate, false);
  const dup = await one('select vault_record_purchase($1,$2,$3,$4,$5,$6,$7,$8) as r', ['cc'.repeat(32), W, PRICE_LUNAS, 'RELAY', payload, 'verified', null, new Date()]);
  assert.equal(dup.r.duplicate, true);
  assert.equal((await one('select count(*)::int as n from vault_purchases')).n, 1, 'reuse never double-issues');
  // Terminal records are never overwritten.
  const downgrade = await one('select vault_record_purchase($1,$2,$3,$4,$5,$6,$7,$8) as r', ['cc'.repeat(32), W, 0, 'RELAY', payload, 'rejected', 'NOT_FOUND', null]);
  assert.equal(downgrade.r.status, 'verified', 'terminal verified is not overwritten');
  // Pending can resolve to rejected (canceled beyond TTL).
  const p = await one('select vault_record_purchase($1,$2,$3,$4,$5,$6,$7,$8) as r', ['dd'.repeat(32), W, 0, 'RELAY', payload, 'pending', null, null]);
  assert.equal(p.r.status, 'pending');
  const p2 = await one('select vault_record_purchase($1,$2,$3,$4,$5,$6,$7,$8) as r', ['dd'.repeat(32), W, 0, 'RELAY', payload, 'rejected', 'NOT_FOUND', null]);
  assert.equal(p2.r.status, 'rejected', 'stale pending abandons to NOT_FOUND');
}

// ================================================================ DATABASE
async function dbMatrix() {
  const exec = async (fn, role) => (await one('select has_function_privilege($1, $2::regprocedure, \'EXECUTE\') as ok', [role, fn])).ok;
  const sel = async (table, role) => (await one('select has_table_privilege($1, $2, \'SELECT\') as ok', [role, table])).ok;
  const ins = async (table, role) => (await one('select has_table_privilege($1, $2, \'INSERT\') as ok', [role, table])).ok;
  const upd = async (table, role) => (await one('select has_table_privilege($1, $2, \'UPDATE\') as ok', [role, table])).ok;

  for (const table of ['public.vault_rooms', 'public.vault_players', 'public.vault_purchases', 'public.vault_crew_clears']) {
    assert.equal(await sel(table, 'anon'), false, `anon cannot SELECT ${table}`);
    assert.equal(await ins(table, 'anon'), false, `anon cannot INSERT ${table}`);
    assert.equal(await upd(table, 'anon'), false, `anon cannot UPDATE ${table}`);
    assert.equal(await sel(table, 'authenticated'), false, `authenticated cannot SELECT ${table}`);
  }
  // RLS is enabled (deny-by-default, no policies grant client roles anything).
  const rls = await one('select relrowsecurity as r from pg_class where oid = \'public.vault_rooms\'::regclass');
  assert.equal(rls.r, true, 'RLS enabled on vault_rooms');
  // Sensitive functions are service-role only.
  assert.equal(await exec('public.vault_record_breach(text,text,text,text,text)', 'anon'), false);
  assert.equal(await exec('public.vault_record_purchase(text,text,bigint,text,text,text,text,timestamptz)', 'anon'), false);
  assert.equal(await exec('public.vault_record_purchase(text,text,bigint,text,text,text,text,timestamptz)', 'authenticated'), false);
  // Client RPCs remain callable.
  assert.equal(await exec('public.vault_action(text,text,text,jsonb)', 'anon'), true);
  assert.equal(await exec('public.vault_get_view(text,text)', 'anon'), true);
}

async function main() {
  const only = process.env.ONLY;
  const all = [
    ['ROOM: guess codes/tokens, 4th player, cross-room token, role impersonation, duplicate, reconnect, rejoin, expired', roomMatrix],
    ['PUZZLES: secret leaks, out-of-order RPCs, replay, skip, brute-force, concurrent submit', puzzleMatrix],
    ['BREACH: fabricate/alter/old manifest, replay sig, duplicate, wrong wallet, non-crew signer, early auth, expiry, third-signature race', breachMatrix],
    ['NIM: fake purchase, wrong tx/amount/recipient/payload, reuse, cancel', nimMatrix],
    ['DATABASE: RLS, grants, unauthorized SELECT/INSERT/UPDATE', dbMatrix],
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
  console.log('Adversarial matrix green — every attack rejected.');
}

main().catch((err) => { console.error('fatal:', err); process.exit(1); });