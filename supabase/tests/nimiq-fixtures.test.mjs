// Known-good Nimiq signing fixtures + the full breach-authorization flow.
//
// This test uses deterministic Nimiq keys/signatures (see
// fixtures/nimiq-signing-fixtures.json and generate-fixtures.mjs) and mirrors
// the Edge Function's verification code byte-for-byte (docs/NIMIQ-PROOF.md).
// It drives a real room to breach, signs the server-generated canonical
// manifest with an actual Ed25519 key, verifies with the exact Nimiq scheme,
// and records authorizations until the vault opens.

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
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 6 });

// ---- mirrors of supabase/functions/verify-breach/index.ts -----------------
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
  } catch {
    return false;
  }
}
// ---------------------------------------------------------------------------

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

async function rejects(fn, sqlstate, pattern, label = '?') {
  if (process.env.DEBUG) console.log('[rejects]', label);
  try {
    await (typeof fn === 'function' ? fn() : fn);
  } catch (err) {
    if (sqlstate && err.code !== sqlstate) {
      throw new Error(`expected SQLSTATE ${sqlstate} but got ${err.code} (${err.message})`);
    }
    if (pattern && !String(err.message).includes(pattern)) {
      throw new Error(`expected error containing "${pattern}" but got: ${err.message}`);
    }
    return String(err.message);
  }
  throw new Error(`expected the RPC to reject but it resolved [${label}]`);
}

async function freshRoom() {
  const hostRow = await one('select vault_create_room($1,$2) as r', ['Host', FIXTURE.players[0].address]);
  const code = hostRow.r.room_code;
  const midRow = await one('select vault_join_room($1,$2,$3) as r', [code, 'Mid', FIXTURE.players[1].address]);
  const ghoRow = await one('select vault_join_room($1,$2,$3) as r', [code, 'Ghost', FIXTURE.players[2].address]);
  await pool.query('update vault_rooms set puzzle=$1::jsonb, puzzle_hash=vault_puzzle_hash($1::jsonb) where code=$2', [FIXED_PUZZLE_JSON, code]);
  return {
    code,
    host: { token: hostRow.r.player_token },
    mid: { token: midRow.r.player_token },
    gho: { token: ghoRow.r.player_token },
  };
}

// host=CIPHER, mid=SWITCH, gho=GHOST against the fixed grid role order.
async function driveToBreach(crew) {
  await one('select vault_action($1,$2,$3,$4::jsonb) as r', [crew.code, crew.host.token, 'start', '{}']);
  await one('select vault_action($1,$2,$3,$4::jsonb) as r', [crew.code, crew.host.token, 'begin', '{}']);
  await one('select vault_action($1,$2,$3,$4::jsonb) as r', [crew.code, crew.host.token, 'submit_code', JSON.stringify({ code: FIXED_PUZZLE.code })]);
  for (const who of GRID_STEPS) {
    await one('select vault_action($1,$2,$3,$4::jsonb) as r', [crew.code, crew[who].token, 'press_grid', '{}']);
  }
}

const results = [];
async function scenario(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok   ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  FAIL ${name}: ${err.message}`);
  }
}

// 1. The committed fixture is self-consistent and reproducible.
async function testFixtureSelfConsistent() {
  assert.strictEqual(FIXTURE.players.length, 3);
  FIXTURE.players.forEach((p, i) => {
    const k = KEYS[i];
    assert.strictEqual(k.pubHex, p.publicKey, `${p.id}: public key matches fixture`);
    assert.strictEqual(k.address, p.address, `${p.id}: address matches fixture`);
    const recomputed = signMessage(FIXTURE.sampleMessage, k.priv, k.pub);
    assert.strictEqual(recomputed, p.signatureOfSample, `${p.id}: signature matches fixture`);
  });
  // The fixture signature verifies with the exact Nimiq scheme.
  const p0 = FIXTURE.players[0];
  assert.strictEqual(verifySignedMessage(FIXTURE.sampleMessage, p0.signatureOfSample, p0.publicKey), true);
}

// 2. Known-good verification matrix (edge logic mirrors).
async function testVerificationMatrix() {
  const p0 = FIXTURE.players[0];
  const k0 = KEYS[0];
  const k1 = KEYS[1];

  // Tampered message rejects.
  assert.strictEqual(verifySignedMessage(FIXTURE.sampleMessage + 'X', p0.signatureOfSample, p0.publicKey), false);
  // Signature from another key rejects.
  assert.strictEqual(verifySignedMessage(FIXTURE.sampleMessage, signMessage(FIXTURE.sampleMessage, k1.priv, k1.pub), p0.publicKey), false);
  // Malformed signature throws (edge maps to INVALID_SIGNATURE).
  assert.throws(() => verifySignedMessage(FIXTURE.sampleMessage, 'zz', p0.publicKey));
  // Signer binding: pubkey derives to the recorded wallet, and only it.
  assert.strictEqual(signingKeyMatchesWallet(k0.pubHex, p0.address), true);
  assert.strictEqual(signingKeyMatchesWallet(k1.pubHex, p0.address), false);
  assert.strictEqual(signingKeyMatchesWallet(k0.pubHex, 'NQ00 0000 0000 0000 0000 0000 0000 0000 0000'), false);
}

// 3. Full breach authorization to VAULT OPEN with real Nimiq signatures.
async function testVaultOpen() {
  const crew = await freshRoom();
  await driveToBreach(crew);

  const mf = await one('select vault_get_manifest($1,$2) as m', [crew.code, crew.host.token]);
  const canonical = mf.m.canonical;

  // Canonical manifest carries every required field (30s window).
  assert.match(canonical, /^VAULT BREACH v1\nHeist: BLACKBOX\nRoom: [A-Z0-9]{6}\nRoomId: [0-9a-f-]{36}\nCrew: NQ\d\d [A-Z0-9 ]+\|NQ\d\d [A-Z0-9 ]+\|NQ\d\d [A-Z0-9 ]+\nStage: 3\nPuzzle: [0-9a-f]{64}\nStrikes: \d+\nNonce: [0-9a-f-]{36}\nIssued: \d+\nExpires: \d+$/);
  assert.match(mf.m.manifestId, /^[0-9a-f]{64}$/);
  const issued = Number(canonical.match(/Issued: (\d+)/)[1]);
  const expires = Number(canonical.match(/Expires: (\d+)/)[1]);
  assert.ok(expires - issued === 30000, 'manifest validity window is 30s');
  assert.ok(expires > Date.now(), 'manifest not yet expired');

  // Every crew member signs the exact canonical representation.
  const [sig0, sig1, sig2] = [0, 1, 2].map((i) => signMessage(canonical, KEYS[i].priv, KEYS[i].pub));
  for (const [i, sig] of [sig0, sig1, sig2].entries()) {
    assert.strictEqual(verifySignedMessage(canonical, sig, KEYS[i].pubHex), true, `player ${i} signature verifies`);
    assert.strictEqual(signingKeyMatchesWallet(KEYS[i].pubHex, FIXTURE.players[i].address), true, `player ${i} signer binding`);
  }

  // Record authorizations in a mixed order; the vault opens only on the third.
  const recMid = await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.mid.token, KEYS[1].pubHex, sig1, mf.m.manifestId]);
  assert.strictEqual(recMid.r.authorized, 1);
  assert.strictEqual(recMid.r.opened, false);
  const recGho = await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.gho.token, KEYS[2].pubHex, sig2, mf.m.manifestId]);
  assert.strictEqual(recGho.r.authorized, 2);
  assert.strictEqual(recGho.r.opened, false);
  const recHost = await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.host.token, KEYS[0].pubHex, sig0, mf.m.manifestId]);
  assert.strictEqual(recHost.r.authorized, 3);
  assert.strictEqual(recHost.r.opened, true, 'third valid authorization opens the vault');

  const v = await one('select vault_get_view($1,$2) as v', [crew.code, crew.host.token]);
  assert.strictEqual(v.v.status, 'opened');
  assert.ok(v.v.players.every((p) => p.authorized), 'all crew authorized');
}

// 4. Structured error codes.
async function testErrorCodes() {
  // MANIFEST_MISMATCH (V0003): wrong manifest id.
  {
    const crew = await freshRoom();
    await driveToBreach(crew);
    const mf = await one('select vault_get_manifest($1,$2) as m', [crew.code, crew.host.token]);
    const sig = signMessage(mf.m.canonical, KEYS[0].priv, KEYS[0].pub);
    await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.host.token, KEYS[0].pubHex, sig, 'deadbeef'.repeat(8)]), 'V0003', 'Manifest mismatch', 'MANIFEST_MISMATCH');
  }
  // ALREADY_AUTHORIZED (V0001): duplicate authorization.
  {
    const crew = await freshRoom();
    await driveToBreach(crew);
    const mf = await one('select vault_get_manifest($1,$2) as m', [crew.code, crew.host.token]);
    const sig = signMessage(mf.m.canonical, KEYS[0].priv, KEYS[0].pub);
    await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.host.token, KEYS[0].pubHex, sig, mf.m.manifestId]);
    await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.host.token, KEYS[0].pubHex, sig, mf.m.manifestId]), 'V0001', 'Already authorized', 'ALREADY_AUTHORIZED');
  }
  // BREACH_EXPIRED (V0002).
  {
    const crew = await freshRoom();
    await driveToBreach(crew);
    const mf = await one('select vault_get_manifest($1,$2) as m', [crew.code, crew.host.token]);
    await pool.query('update vault_rooms set breach_deadline = now() - interval \'1 second\' where code=$1', [crew.code]);
    const sig = signMessage(mf.m.canonical, KEYS[0].priv, KEYS[0].pub);
    await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.host.token, KEYS[0].pubHex, sig, mf.m.manifestId]), 'V0002', 'Breach window expired', 'BREACH_EXPIRED');
  }
  // ROOM_NOT_READY (V0004): not in breach.
  {
    const crew = await freshRoom();
    await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.host.token, KEYS[0].pubHex, 'ab'.repeat(64), 'x'.repeat(64)]), 'V0004', 'The breach has not started', 'ROOM_NOT_READY');
  }
  // INVALID_SESSION (V0006).
  {
    const crew = await freshRoom();
    await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, 'deadbeef', KEYS[0].pubHex, 'ab'.repeat(64), 'x'.repeat(64)]), 'V0006', 'Invalid crew token', 'INVALID_SESSION');
  }
  // WALLET_REQUIRED (V0005): a crew member without a wallet cannot enter breach.
  {
    const hostRow = await one('select vault_create_room($1,$2) as r', ['Host', null]);
    const code = hostRow.r.room_code;
    const midRow = await one('select vault_join_room($1,$2,$3) as r', [code, 'Mid', null]);
    const ghoRow = await one('select vault_join_room($1,$2,$3) as r', [code, 'Ghost', null]);
    await pool.query('update vault_rooms set puzzle=$1::jsonb, puzzle_hash=vault_puzzle_hash($1::jsonb) where code=$2', [FIXED_PUZZLE_JSON, code]);
    await one('select vault_action($1,$2,$3,$4::jsonb) as r', [code, hostRow.r.player_token, 'start', '{}']);
    await one('select vault_action($1,$2,$3,$4::jsonb) as r', [code, hostRow.r.player_token, 'begin', '{}']);
    await one('select vault_action($1,$2,$3,$4::jsonb) as r', [code, hostRow.r.player_token, 'submit_code', JSON.stringify({ code: FIXED_PUZZLE.code })]);
    for (let i = 0; i < GRID_STEPS.length; i++) {
      const who = GRID_STEPS[i];
      const token = who === 'host' ? hostRow.r.player_token : who === 'mid' ? midRow.r.player_token : ghoRow.r.player_token;
      if (i < GRID_STEPS.length - 1) {
        await one('select vault_action($1,$2,$3,$4::jsonb) as r', [code, token, 'press_grid', '{}']);
      } else {
        await rejects(() => one('select vault_action($1,$2,$3,$4::jsonb) as r', [code, token, 'press_grid', '{}']), 'V0005', 'Every crew member must connect a wallet', 'WALLET_REQUIRED');
      }
    }
  }
  // WRONG_SIGNER + INVALID_SIGNATURE (edge-level mirrors).
  {
    const crew = await freshRoom();
    await driveToBreach(crew);
    const mf = await one('select vault_get_manifest($1,$2) as m', [crew.code, crew.host.token]);
    // Sign with player 1's key under player 0's token -> binding fails (WRONG_SIGNER).
    const wrongSignerSig = signMessage(mf.m.canonical, KEYS[1].priv, KEYS[1].pub);
    assert.strictEqual(signingKeyMatchesWallet(KEYS[1].pubHex, FIXTURE.players[0].address), false, 'WRONG_SIGNER condition');
    // Signature over a tampered canonical -> INVALID_SIGNATURE.
    const tamperedSig = signMessage(mf.m.canonical + 'X', KEYS[0].priv, KEYS[0].pub);
    assert.strictEqual(verifySignedMessage(mf.m.canonical, tamperedSig, KEYS[0].pubHex), false, 'INVALID_SIGNATURE condition');
  }
}

// 5. Puzzle commitment is pinned at creation and stable.
async function testPuzzleCommitment() {
  const crew = await freshRoom();
  const row = await one('select puzzle_hash as h from vault_rooms where code=$1', [crew.code]);
  const expected = (await one('select vault_puzzle_hash($1::jsonb) as h', [FIXED_PUZZLE_JSON])).h;
  assert.strictEqual(row.h, expected, 'puzzle commitment matches canonical json hash');
  assert.match(row.h, /^[0-9a-f]{64}$/);
  // The commitment is inside the breach manifest.
  await driveToBreach(crew);
  const mf = await one('select vault_get_manifest($1,$2) as m', [crew.code, crew.host.token]);
  assert.ok(mf.m.canonical.includes(`Puzzle: ${row.h}`), 'manifest commits to the issued puzzle');
}

// 6. The manifest id is the sha256 of the canonical text (alteration proof).
async function testManifestIdIsHash() {
  const crew = await freshRoom();
  await driveToBreach(crew);
  const mf = await one('select vault_get_manifest($1,$2) as m', [crew.code, crew.host.token]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(mf.m.canonical));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  assert.strictEqual(mf.m.manifestId, hex, 'manifestId is the canonical text hash');
}

async function main() {
  const only = process.env.ONLY;
  const all = [
    ['1. fixture self-consistent + reproducible', testFixtureSelfConsistent],
    ['2. known-good verification matrix', testVerificationMatrix],
    ['3. breach authorization with real signatures -> VAULT OPEN', testVaultOpen],
    ['4. structured error codes (SQL + edge mirrors)', testErrorCodes],
    ['5. puzzle commitment pinned and stable', testPuzzleCommitment],
    ['6. manifest id is canonical hash', testManifestIdIsHash],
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
  console.log('Breach authorization verified end-to-end with known-good Nimiq signatures.');
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});