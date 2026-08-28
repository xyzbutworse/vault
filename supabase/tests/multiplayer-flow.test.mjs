// VAULT — THE BLACKBOX: deterministic three-player integration test.
//
// Drives the backend exactly as three devices would, through the SECURITY
// DEFINER RPCs, covering every game transition of the BLACKBOX heist:
//   lobby -> briefing -> stage1 (access code) -> stage2 (security grid)
//   -> breach (canonical manifest) -> opened
// plus every failure path and negative scenario.
//
// The puzzle is pinned to a fixed BLACKBOX puzzle (tests/blackbox-puzzle.js)
// so code/sequence assertions are exact and reproducible.

import pg from 'pg';
import assert from 'node:assert';
import { FIXED_PUZZLE_JSON, FIXED_PUZZLE, GRID_STEPS, GRID_NODE_BY_ROLE } from './blackbox-puzzle.js';

const DATABASE_URL =
  process.env.DATABASE_URL ||
  `postgres://${process.env.USER || 'postgres'}@localhost:5432/vault_test`;
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 6 });

async function one(text, params = []) {
  const { rows } = await pool.query(text, params);
  return rows[0];
}

async function rejects(fn, pattern, code) {
  try {
    await (typeof fn === 'function' ? fn() : fn);
  } catch (err) {
    if (code && err.code !== code) throw new Error(`expected SQLSTATE ${code} but got ${err.code} (${err.message})`);
    if (pattern && !String(err.message).includes(pattern)) throw new Error(`expected "${pattern}" but got: ${err.message}`);
    return String(err.message);
  }
  throw new Error('expected the RPC to reject but it resolved');
}

class Player {
  constructor(alias, token, code, role) {
    this.alias = alias;
    this.token = token;
    this.code = code;
    this.role = role;
  }
  view() { return one('select vault_get_view($1,$2) as v', [this.code, this.token]).then((r) => r.v); }
  action(type, payload = {}) {
    return one('select vault_action($1,$2,$3,$4::jsonb) as r', [this.code, this.token, type, JSON.stringify(payload)]).then((r) => r.r);
  }
  begin() { return this.action('begin'); }
  submit(code) { return this.action('submit_code', { code }); }
  press() { return this.action('press_grid'); }
  ping() { return one('select vault_ping($1,$2) as r', [this.code, this.token]).then((r) => r.r); }
}

async function fixPuzzle(code) {
  await pool.query('update vault_rooms set puzzle=$1::jsonb, puzzle_hash=vault_puzzle_hash($1::jsonb) where code=$2', [FIXED_PUZZLE_JSON, code]);
}

// Create a room and join two more players with distinct wallets, pinning the
// deterministic BLACKBOX puzzle. Roles: host=CIPHER, mid=SWITCH, gho=GHOST.
async function freshRoom({ wallets = true } = {}) {
  const hostRow = await one('select vault_create_room($1,$2) as r', ['Host', wallets ? 'NQ01 HOST HOST HOST HOST HOST HOST HOST HOST' : null]);
  const code = hostRow.r.room_code;
  const host = new Player('Host', hostRow.r.player_token, code, 'CIPHER');
  const midRow = await one('select vault_join_room($1,$2,$3) as r', [code, 'Mid', wallets ? 'NQ02 MIDD MIDD MIDD MIDD MIDD MIDD MIDD MIDD' : null]);
  const mid = new Player('Mid', midRow.r.player_token, code, 'SWITCH');
  const ghoRow = await one('select vault_join_room($1,$2,$3) as r', [code, 'Ghost', wallets ? 'NQ03 GHOS GHOS GHOS GHOS GHOS GHOS GHOS GHOS' : null]);
  const gho = new Player('Ghost', ghoRow.r.player_token, code, 'GHOST');
  await fixPuzzle(code);
  return { code, host, mid, gho };
}

// lobby -> briefing -> stage1 -> stage2 (code solved, grid intact at 0).
async function startToStage2(crew) {
  await crew.host.action('start');
  assert.equal((await crew.host.view()).status, 'briefing');
  await crew.host.begin();
  assert.equal((await crew.host.view()).status, 'stage1');
  await crew.host.submit(FIXED_PUZZLE.code);
  assert.equal((await crew.host.view()).status, 'stage2');
}

// Drive the full 6-step grid in the correct role order to breach.
async function clearGrid(crew) {
  for (const who of GRID_STEPS) await crew[who].press();
  assert.equal((await crew.host.view()).status, 'breach');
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

// 1. Full flow to VAULT OPEN.
async function testFullFlow() {
  const crew = await freshRoom();
  assert.equal((await crew.host.view()).status, 'lobby');
  assert.equal((await crew.mid.view()).role, 'SWITCH');
  assert.equal((await crew.gho.view()).role, 'GHOST');

  await startToStage2(crew);
  await clearGrid(crew);

  const mf = await one('select vault_get_manifest($1,$2) as m', [crew.code, crew.host.token]);
  assert.ok(mf.m.canonical.startsWith('VAULT BREACH v1'), 'canonical manifest present');
  assert.ok(/^[0-9a-f]{64}$/.test(mf.m.manifestId), 'manifest id is a sha256 hex digest');

  const r2 = await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.host.token, 'aa11', 'bb11', mf.m.manifestId]);
  const r3 = await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.gho.token, 'cc11', 'dd11', mf.m.manifestId]);
  const r1 = await one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.mid.token, 'ee11', 'ff11', mf.m.manifestId]);
  assert.equal(r1.r.opened, true, 'third authorization opens the vault');
  assert.equal(r2.r.authorized, 1);
  assert.equal(r3.r.authorized, 2);

  const opened = await crew.host.view();
  assert.equal(opened.status, 'opened');
  assert.ok(opened.elapsedMs > 0, 'elapsed time recorded');
  assert.equal(opened.heistId, 'BLACKBOX');
  assert.ok(opened.players.every((p) => p.authorized), 'all crew authorized');
}

// 2. Briefing: room locks at 3, host-only start, begin is idempotent.
async function testBriefing() {
  const crew = await freshRoom();
  await rejects(() => crew.mid.action('start'), 'Only the host can start');
  // Room locks at 3 players.
  await rejects(() => one('select vault_join_room($1,$2,$3) as r', [crew.code, 'Fourth', 'NQ04 FOUR FOUR FOUR FOUR FOUR FOUR FOUR FOUR']), 'Crew is full');
  // 2-player room cannot start.
  const hostRow = await one('select vault_create_room($1,$2) as r', ['Host2', 'NQ05 H2H2 H2H2 H2H2 H2H2 H2H2 H2H2']);
  const code2 = hostRow.r.room_code;
  await one('select vault_join_room($1,$2,$3) as r', [code2, 'P2', 'NQ06 P2P2 P2P2 P2P2 P2P2 P2P2 P2P2']);
  await rejects(() => one('select vault_action($1,$2,$3,$4::jsonb) as r', [code2, hostRow.r.player_token, 'start', '{}']), 'exactly three crew members');

  await crew.host.action('start');
  const b = await crew.host.view();
  assert.equal(b.status, 'briefing');
  assert.ok(b.briefingDeadline > Date.now(), 'briefing countdown present');
  assert.ok(b.objective.includes('access code'), 'one-sentence objective');
  assert.ok(b.players.length === 3 && b.players.every((p) => p.role), 'crew reveal with roles');
  // begin -> stage1, and begin is idempotent (no double-advance).
  await crew.host.begin();
  await crew.host.begin();
  assert.equal((await crew.host.view()).status, 'stage1');
}

// 3. Access-code clue secrecy: each role only sees its own piece.
async function testClueSecrecy() {
  const crew = await freshRoom();
  await startToStage2(crew);

  const ghost = (await crew.gho.view()).clue;
  const swtch = (await crew.mid.view()).clue;
  const cipher = (await crew.host.view()).clue;

  assert.equal(ghost.type, 'fragment');
  assert.deepStrictEqual(ghost.pairs, [['A', '7'], ['B', '1'], ['C', '4']]);
  assert.equal(swtch.type, 'routing');
  assert.deepStrictEqual(swtch.map, [['A', 'slot 1'], ['B', 'slot 5'], ['C', 'slot 3']]);
  assert.deepStrictEqual(swtch.cold, [2, 4, 6]);
  assert.equal(cipher.type, 'key');
  assert.deepStrictEqual(cipher.steps, [['slot 2', 'slot 1', '+5'], ['slot 4', 'slot 3', '+8'], ['slot 6', 'slot 5', '+2']]);

  // No cross-leaks.
  const gs = JSON.stringify(ghost), ss = JSON.stringify(swtch), cs = JSON.stringify(cipher);
  assert.ok(!ss.includes('"7"') && !ss.includes('"1"') && !ss.includes('"4"'), 'switch sees no fragment digits');
  assert.ok(!cs.includes('"7"') && !cs.includes('"1"') && !cs.includes('"4"'), 'cipher sees no fragment digits');
  assert.ok(!gs.includes('offset') && !gs.includes('slot 1') && !gs.includes('slot 5'), 'ghost sees no layout or key');
  // Correct code is reconstructable from the three pieces.
  const letters = Object.fromEntries(swtch.map.map(([l, s]) => [l, Number(s.replace('slot ', ''))]));
  const code = [0, 0, 0, 0, 0, 0];
  for (const [letter, digit] of ghost.pairs) {
    code[letters[letter] - 1] = Number(digit);
  }
  for (const [cold, hot, off] of cipher.steps) {
    const hotPos = Number(hot.replace('slot ', ''));
    const coldPos = Number(cold.replace('slot ', ''));
    code[coldPos - 1] = (code[hotPos - 1] + Number(off)) % 10;
  }
  assert.equal(code.join(''), FIXED_PUZZLE.code, 'the three pieces reconstruct the code');
}

// 4. Wrong code -> strike; 3 strikes -> failed('strikes').
async function testWrongCodeAndStrikes() {
  const crew = await freshRoom();
  await crew.host.action('start');
  await crew.host.begin();
  await crew.host.submit('000000');
  assert.equal((await crew.host.view()).strikes, 1);
  await crew.host.submit('111111');
  assert.equal((await crew.host.view()).strikes, 2);
  await crew.host.submit('222222');
  const v = await crew.host.view();
  assert.equal(v.status, 'failed');
  assert.equal(v.failReason, 'strikes');
  await rejects(() => crew.host.action('start'), 'already failed');
}

// 5. Security grid: wrong role / duplicate press -> strike; correct order -> breach.
async function testGridStrikes() {
  const crew = await freshRoom();
  await startToStage2(crew);

  // Wrong role presses first -> strike, no advance.
  await crew.host.press(); // expects GHOST at step 0
  let v = await crew.host.view();
  assert.equal(v.strikes, 1);
  assert.equal(v.grid.armedIndex, 0);
  assert.deepStrictEqual(v.grid.cleared, []);

  // Correct GHOST press advances the shared grid.
  await crew.gho.press();
  v = await crew.host.view();
  assert.equal(v.grid.armedIndex, 1);
  assert.deepStrictEqual(v.grid.cleared, ['B2']);
  assert.equal(v.grid.armedNode, 'C1');

  // Duplicate press by the same (wrong now) role -> strike, no double advance.
  await crew.gho.press(); // step 1 expects SWITCH
  v = await crew.host.view();
  assert.equal(v.strikes, 2);
  assert.equal(v.grid.armedIndex, 1);

  // Complete the grid correctly.
  await crew.mid.press(); // C1
  await crew.host.press(); // B1
  await crew.gho.press(); // A1
  await crew.mid.press(); // A2
  await crew.host.press(); // C2
  v = await crew.host.view();
  assert.equal(v.status, 'breach');
  assert.deepStrictEqual(v.grid.cleared, FIXED_PUZZLE.grid.nodes);

  // Per-role node instructions match the server sequence.
  const myNodes = (await crew.gho.view()).myNodes;
  assert.deepStrictEqual(myNodes, GRID_NODE_BY_ROLE.GHOST);
  assert.equal((await crew.mid.view()).myTool, 'REROUTE');
  assert.equal((await crew.host.view()).myTool, 'CALIBRATE');
}

// 6. Breach timeout -> expired('breach_timeout').
async function testBreachTimeout() {
  const crew = await freshRoom();
  await startToStage2(crew);
  await clearGrid(crew);
  await pool.query('update vault_rooms set breach_deadline = now() - interval \'1 second\' where code=$1', [crew.code]);
  const v = await crew.host.view();
  assert.equal(v.status, 'expired');
  assert.equal(v.failReason, 'breach_timeout');
  await rejects(() => one('select vault_record_breach($1,$2,$3,$4,$5) as r', [crew.code, crew.host.token, 'aa', 'bb', 'x']), 'Breach window expired');
}

// 7. Stale lobby -> expired('stale').
async function testStaleLobby() {
  const crew = await freshRoom();
  await pool.query('update vault_rooms set created_at = now() - interval \'31 minutes\' where code=$1', [crew.code]);
  const v = await crew.host.view();
  assert.equal(v.status, 'expired');
  assert.equal(v.failReason, 'stale');
}

// 8. Crew disconnected: start gate and mid-game lazy detection.
async function testCrewDisconnected() {
  // Start gate: a stale player blocks the briefing start.
  const crew = await freshRoom();
  await pool.query('update vault_players set last_seen_at = now() - interval \'1 minute\' where alias = \'Ghost\'');
  await rejects(() => crew.host.action('start'), 'A crew member is not connected');
  assert.equal((await crew.host.view()).status, 'lobby', 'start gate does not corrupt state');

  // Mid-game lazy detection (stage2).
  const crew2 = await freshRoom();
  await startToStage2(crew2);
  await pool.query('update vault_players set last_seen_at = now() - interval \'120 seconds\' where alias = \'Mid\'');
  const v = await crew2.host.view();
  assert.equal(v.status, 'failed');
  assert.equal(v.failReason, 'crew_disconnected');
}

// 9. Deterministic seeded puzzle: reproducible and reconstructable from room id.
async function testDeterministicPuzzle() {
  const seed = '550e8400-e29b-41d4-a716-446655440000';
  const a = (await one('select vault_new_puzzle($1::uuid) as p', [seed])).p;
  const b = (await one('select vault_new_puzzle($1::uuid) as p', [seed])).p;
  assert.deepStrictEqual(a, b, 'same seed -> same puzzle');

  // A room that kept its own seeded puzzle must be reconstructable from its id.
  const seeded = await one('select vault_create_room($1,$2) as r', ['SeedCheck', 'NQ07 SEED SEED SEED SEED SEED SEED SEED SEED']);
  const seededRoom = await one('select id, puzzle as p from vault_rooms where code=$1', [seeded.r.room_code]);
  const seededReconstructed = (await one('select vault_new_puzzle($1::uuid) as p', [seededRoom.id])).p;
  assert.deepStrictEqual(seededReconstructed, seededRoom.p, 'server can reconstruct the puzzle from the room id');

  // Puzzle shape is the BLACKBOX contract.
  const shape = await one('select vault_new_puzzle($1::uuid) as p', [seed]);
  assert.equal(shape.p.code.length, 6);
  assert.equal(shape.p.grid.nodes.length, 6);
  assert.equal(shape.p.grid.roles.length, 6);
  assert.ok(shape.p.letters && shape.p.ghost && shape.p.offsets);
}

// 10. Unauthorized player + invalid sessions.
async function testUnauthorizedAndSessions() {
  const crewA = await freshRoom();
  const crewB = await freshRoom();
  await rejects(() => one('select vault_get_view($1,$2) as v', [crewA.code, 'bogus']), 'Invalid crew token');
  await rejects(() => one('select vault_action($1,$2,$3,$4::jsonb) as r', [crewA.code, 'bogus', 'start', '{}']), 'Invalid crew token');
  await rejects(() => one('select vault_action($1,$2,$3,$4::jsonb) as r', [crewA.code, crewB.mid.token, 'start', '{}']), 'Invalid crew token');
  await rejects(() => crewA.mid.action('start'), 'Only the host can start');
}

// 11. Reconnect / resume restores role, clue, strikes, grid position.
async function testReconnect() {
  const crew = await freshRoom();
  await crew.host.action('start');
  await crew.host.begin();
  await crew.host.submit(FIXED_PUZZLE.code);
  await crew.gho.press(); // B2 -> index 1
  await crew.mid.press(); // C1 -> index 2
  const v = await crew.host.view();
  assert.equal(v.grid.armedIndex, 2);

  // Device reload: fresh client objects with the same tokens.
  const reloadedMid = new Player('Mid', crew.mid.token, crew.code, 'SWITCH');
  const vm = await reloadedMid.view();
  assert.equal(vm.role, 'SWITCH');
  assert.equal(vm.grid.armedIndex, 2);
  assert.deepStrictEqual(vm.myNodes, GRID_NODE_BY_ROLE.SWITCH);
  assert.equal(vm.clue.type, 'routing');

  // Rejoin with the same wallet resumes the same player (capture id first —
  // the resume rotates the session token).
  const midPlayerId = (await crew.mid.view()).player.id;
  const rejoin = await one('select vault_join_room($1,$2,$3) as r', [crew.code, 'Mid-again', 'NQ02 MIDD MIDD MIDD MIDD MIDD MIDD MIDD MIDD']);
  assert.equal(rejoin.r.resumed, true);
  assert.equal(rejoin.r.player_id, midPlayerId);
  assert.equal((await pool.query('select count(*)::int as n from vault_players where room_id in (select id from vault_rooms where code=$1)', [crew.code])).rows[0].n, 3);
}

// 12. Presence heartbeat.
async function testPresence() {
  const crew = await freshRoom();
  const allOnline = (v) => v.players.every((p) => p.present === true);
  assert.ok(allOnline(await crew.host.view()), 'all online after join');
  await pool.query('update vault_players set last_seen_at = now() - interval \'1 minute\' where alias = \'Mid\'');
  assert.equal((await crew.host.view()).players.find((p) => p.alias === 'Mid').present, false, 'absent player marked away');
  await crew.mid.ping();
  assert.equal((await crew.host.view()).players.find((p) => p.alias === 'Mid').present, true, 'ping restores presence');
}

// 13. Stage-advance prevention + RLS/grants.
async function testStageAdvancePrevention() {
  const crew = await freshRoom();
  await rejects(() => crew.host.submit(FIXED_PUZZLE.code), 'Code layer is not active');
  await rejects(() => crew.host.press(), 'Security grid is not active');
  await rejects(() => crew.host.action('set_authorized', { authorized: true }), 'Unknown action');
  await rejects(() => crew.host.action('open'), 'Unknown action');

  const exec = async (fn, role) => (await one('select has_function_privilege($1, $2::regprocedure, \'EXECUTE\') as ok', [role, fn])).ok;
  assert.equal(await exec('public.vault_get_view(text,text)', 'anon'), true);
  assert.equal(await exec('public.vault_action(text,text,text,jsonb)', 'anon'), true);
  assert.equal(await exec('public.vault_get_manifest(text,text)', 'anon'), true);
  assert.equal(await exec('public.vault_record_breach(text,text,text,text,text)', 'anon'), false, 'record_breach is service-role only');
  assert.equal((await one('select has_table_privilege(\'anon\', \'public.vault_rooms\', \'SELECT\') as ok')).ok, false, 'anon cannot read rooms');
  assert.equal((await one('select has_table_privilege(\'anon\', \'public.vault_players\', \'SELECT\') as ok')).ok, false, 'anon cannot read players');
}

// 14. Expiry sweep with failure reasons.
async function testExpireSweep() {
  const c1 = await freshRoom();
  const c2 = await freshRoom();
  await pool.query('update vault_rooms set created_at = now() - interval \'31 minutes\' where code in ($1,$2)', [c1.code, c2.code]);
  const n = (await one('select vault_expire_stale_rooms() as n')).n;
  assert.equal(n, 2, 'sweep expired the two stale rooms');
  assert.equal((await c1.host.view()).status, 'expired');
}

// 15. Duplicate/unknown actions are safe and idempotent.
async function testRepeatedRpc() {
  const crew = await freshRoom();
  await crew.host.action('start');
  await rejects(() => crew.host.action('start'), 'Heist already started');
  await crew.host.begin();
  await crew.host.submit(FIXED_PUZZLE.code);
  await rejects(() => crew.host.submit(FIXED_PUZZLE.code), 'Code layer is not active');
  assert.equal((await crew.host.view()).strikes, 0, 'repeated submit adds no strikes');
  await crew.gho.press();
  await crew.gho.press(); // now wrong role -> strike, no double advance
  assert.equal((await crew.host.view()).grid.armedIndex, 1);
  assert.equal((await crew.host.view()).strikes, 1);
}

async function main() {
  const only = process.env.ONLY;
  const all = [
    ['1. full flow reaches VAULT OPEN', testFullFlow],
    ['2. briefing: room locks, host start, begin idempotent', testBriefing],
    ['3. access-code clue secrecy + reconstruction', testClueSecrecy],
    ['4. wrong code -> strike, 3 strikes -> failed(strikes)', testWrongCodeAndStrikes],
    ['5. security grid strikes + correct order -> breach', testGridStrikes],
    ['6. breach timeout -> expired(breach_timeout)', testBreachTimeout],
    ['7. stale lobby -> expired(stale)', testStaleLobby],
    ['8. crew disconnected (start gate + lazy)', testCrewDisconnected],
    ['9. deterministic seeded puzzle + reconstructable', testDeterministicPuzzle],
    ['10. unauthorized player + invalid sessions', testUnauthorizedAndSessions],
    ['11. reconnect/resume restores state', testReconnect],
    ['12. presence heartbeat', testPresence],
    ['13. stage-advance prevention + RLS grants', testStageAdvancePrevention],
    ['14. expiry sweep', testExpireSweep],
    ['15. repeated RPCs are safe', testRepeatedRpc],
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
  console.log('VAULT OPEN reached. All BLACKBOX transitions green.');
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});