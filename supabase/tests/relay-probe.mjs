import pg from 'pg';
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL || `postgres://${process.env.USER}@localhost:5432/vault_test`, max: 4 });
const one = async (t,p=[]) => (await pool.query(t,p)).rows[0];
const act = async (code, tok, a, p={}) => { try { await one('select vault_action($1,$2,$3,$4::jsonb) as r',[code,tok,a,JSON.stringify(p)]); console.log('  ',a,'-> ok'); } catch(e){ console.log('  ',a,'-> ERR', e.code, e.message); } };

await pool.query('truncate vault_rooms cascade; truncate vault_players; truncate vault_purchases; truncate vault_crew_clears;').catch(()=>{});
const W = 'NQ01 HOST HOST HOST HOST HOST HOST HOST HOST';
const W2 = 'NQ02 MIDD MIDD MIDD MIDD MIDD MIDD MIDD MIDD';
const W3 = 'NQ03 GHOS GHOS GHOS GHOS GHOS GHOS GHOS GHOS';

// 1. seeded relay puzzle
const a = await one('select vault_new_puzzle($1::uuid,$2) as p',['550e8400-e29b-41d4-a716-446655440000','RELAY']);
const b = await one('select vault_new_puzzle($1::uuid,$2) as p',['550e8400-e29b-41d4-a716-446655440000','RELAY']);
console.log('relay puzzle deterministic:', JSON.stringify(a.p)===JSON.stringify(b.p));
console.log('relay puzzle:', JSON.stringify(a.p));

// 2. create RELAY without key -> V0008
try { await one('select vault_create_room($1,$2,$3) as r',['H',W,'RELAY']); console.log('create RELAY without key: NO ERROR (BUG)'); }
catch(e){ console.log('create RELAY without key -> ERR', e.code, e.message); }

// 3. record a verified purchase (as service role would) -> create works
const rec = await one('select vault_record_purchase($1,$2,$3,$4,$5,$6,$7,$8) as r',['ab'.repeat(32), W, 100000, 'RELAY', 'VAULT:KEY:RELAY:NQ01HOST', 'verified', null, new Date()]);
console.log('purchase recorded:', rec.r.status, 'verified:', rec.r.verified);
console.log('has key:', (await one('select vault_has_key($1,$2) as k',[W,'RELAY'])).k);
// idempotent duplicate
const dup = await one('select vault_record_purchase($1,$2,$3,$4,$5,$6,$7,$8) as r',['ab'.repeat(32), W, 100000, 'RELAY', 'VAULT:KEY:RELAY:NQ01HOST', 'verified', null, new Date()]);
console.log('duplicate purchase -> duplicate:', dup.r.duplicate, 'status:', dup.r.status);

// 4. full RELAY flow
const h = await one('select vault_create_room($1,$2,$3) as r',['H',W,'RELAY']);
const code = h.r.room_code;
const m = await one('select vault_join_room($1,$2,$3) as r',[code,'M',W2]);
const g = await one('select vault_join_room($1,$2,$3) as r',[code,'G',W3]);
console.log('room', code, 'heist:', (await one('select heist_id from vault_rooms where code=$1',[code])).heist_id);
const pz = (await one('select puzzle as p from vault_rooms where code=$1',[code])).p;
console.log('ring:', JSON.stringify(pz.ring), 'roleOrder:', JSON.stringify(pz.roleOrder), 'links:', JSON.stringify(pz.links));
await act(code,h.r.player_token,'start');
await act(code,h.r.player_token,'begin');
// clue per role
const view = async (t)=> (await one('select vault_get_view($1,$2) as v',[code,t])).v;
console.log('  host clue:', JSON.stringify((await view(h.r.player_token)).clue));
console.log('  mid  clue:', JSON.stringify((await view(m.r.player_token)).clue));
console.log('  gho  clue:', JSON.stringify((await view(g.r.player_token)).clue));
// wrong relay order -> strike
await act(code,m.r.player_token,'submit_code',{code:'ABC'}); // will be wrong unless rotation
// submit a valid rotation
const ring = pz.ring.join('');
const valid = (ring+ring).slice(0,3);
await act(code,m.r.player_token,'submit_code',{code:valid});
console.log('  stage after valid order:', (await view(h.r.player_token)).status);
// handshake presses: roleOrder = [r1,r2,r3]; step k = (r_k -> r_{k+1}); the 3 players
const roleOrder = pz.roleOrder; // e.g. ['GHOST','SWITCH','CIPHER']
const senderOf = { GHOST: h.r.player_token, SWITCH: m.r.player_token, CIPHER: h.r.player_token }; // wrong mapping; fix below
const tokens = { GHOST: g.r.player_token, SWITCH: m.r.player_token, CIPHER: h.r.player_token };
// press step 0: sender=roleOrder[0], receiver=roleOrder[1]
const press = async (role) => act(code, tokens[role], 'press_grid');
await press(roleOrder[0]);
await press(roleOrder[1]);
await press(roleOrder[1]); // duplicate -> strike
const v2 = await view(h.r.player_token);
console.log('  after step0: strikes', v2.strikes, 'step', v2.relay.step, 'status', v2.status);
await press(roleOrder[2]);
console.log('  step1 sender:', v2.relay.stepSender, 'receiver:', v2.relay.stepReceiver);
await press(roleOrder[0]); // step1 = (roleOrder[1]->roleOrder[2]); wait need correct roles
// Actually simpler: read step from view each time
for (let i=0;i<6;i++){
  const vv = await view(h.r.player_token);
  if (vv.status !== 'stage2') break;
  const s = vv.relay.stepSender, rr = vv.relay.stepReceiver;
  if (!s) break;
  await press(s); await press(rr);
}
const vf = await view(h.r.player_token);
console.log('  final status after handshakes:', vf.status, 'breachDeadline:', vf.breachDeadline);
await pool.end();
