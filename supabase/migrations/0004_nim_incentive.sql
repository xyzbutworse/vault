-- VAULT — NIM incentive layer: HEIST KEYS + THE RELAY.
-- Builds on 0001..0003.
--
-- Model (competition-safe, no wagering):
--   * THE BLACKBOX is and stays free.
--   * THE RELAY is a second, real heist unlocked with a NIM-purchased Heist Key.
--   * NIM flows one-way to the treasury as a purchase price. There are NO
--     player-funded pots, no pooled rewards, and game outcomes never affect
--     any payout.
--   * Entitlement is granted only after the backend verifies the payment
--     on-chain (see supabase/functions/verify-key-purchase). A client-side
--     "success" callback is never trusted alone.
--   * Purchases are idempotent (unique transaction hash). Duplicate,
--     canceled, pending, underpaid, wrong-recipient and wrong-payload
--     transactions are handled explicitly.
--   * Optional cosmetic crew-clear ledger (no value, no wagering).

-- Purchases -----------------------------------------------------------------
create table if not exists public.vault_purchases (
  id uuid primary key default gen_random_uuid(),
  tx_hash text not null unique,
  wallet text not null,
  amount_lunas bigint not null,
  pack text not null check (pack in ('RELAY')),
  payload text,
  status text not null check (status in ('pending','verified','rejected')),
  reject_reason text,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz
);
create index if not exists vault_purchases_wallet_idx on public.vault_purchases(wallet);
alter table public.vault_purchases enable row level security;
revoke all on public.vault_purchases from anon, authenticated;

-- Optional post-heist crew-clear ledger (free, cosmetic, no value).
create table if not exists public.vault_crew_clears (
  id uuid primary key default gen_random_uuid(),
  wallet text not null,
  heist text not null,
  room_code text not null,
  completed_at timestamptz not null default now()
);
create index if not exists vault_crew_clears_wallet_idx on public.vault_crew_clears(wallet);
alter table public.vault_crew_clears enable row level security;
revoke all on public.vault_crew_clears from anon, authenticated;

-- Entitlement check (addresses are public; this only reveals a verified key).
create or replace function public.vault_has_key(p_wallet text, p_pack text)
returns boolean language sql security definer set search_path = public as $$
  select exists(select 1 from vault_purchases
    where wallet = p_wallet and pack = p_pack and status = 'verified');
$$;

-- Idempotent purchase record. Service-role only (the Edge Function).
-- On a duplicate hash, a PENDING record may be upgraded to verified/rejected
-- (e.g. the payment confirmed later, or the stale pending was abandoned);
-- terminal states (verified/rejected) are never overwritten.
create or replace function public.vault_record_purchase(
  p_tx_hash text, p_wallet text, p_amount_lunas bigint, p_pack text, p_payload text,
  p_status text, p_reject_reason text default null, p_confirmed_at timestamptz default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare existing vault_purchases; p vault_purchases;
begin
  select * into existing from vault_purchases where tx_hash = p_tx_hash;
  if existing.id is not null then
    -- Duplicate hash: a PENDING record may resolve to verified/rejected; a
    -- terminal (verified/rejected) record is never overwritten.
    update vault_purchases set
      status = case when vault_purchases.status = 'pending' then p_status else vault_purchases.status end,
      reject_reason = case when vault_purchases.status = 'pending' then p_reject_reason else vault_purchases.reject_reason end,
      confirmed_at = case when vault_purchases.status = 'pending' then p_confirmed_at else vault_purchases.confirmed_at end
    where tx_hash = p_tx_hash;
    select * into p from vault_purchases where tx_hash = p_tx_hash;
    return jsonb_build_object('id', p.id, 'status', p.status, 'verified', p.status = 'verified', 'duplicate', true);
  end if;
  insert into vault_purchases(tx_hash, wallet, amount_lunas, pack, payload, status, reject_reason, confirmed_at)
  values(p_tx_hash, p_wallet, p_amount_lunas, p_pack, p_payload, p_status, p_reject_reason, p_confirmed_at)
  returning * into p;
  return jsonb_build_object('id', p.id, 'status', p.status, 'verified', p.status = 'verified', 'duplicate', false);
end $$;

-- THE RELAY puzzle generator ------------------------------------------------
-- Seeded deterministically like BLACKBOX. Shape:
--   ring    : the beacon order that forms the relay chain (accepts rotations)
--   values  : r1,r2,r3 — each beacon's OUTPUT in ring order
--   links   : beacon -> { input, output } (output feeds the next beacon)
--   roleOrder: which role operates ring position 1,2,3
--   handshakes: 3 steps, step k = (roleOrder[k] -> roleOrder[k+1])
drop function if exists public.vault_new_puzzle(uuid);
create or replace function public.vault_new_puzzle(p_seed uuid, p_heist text default 'BLACKBOX')
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  vals int[]; ring text[] := array['A','B','C']; role_order text[] := array['GHOST','SWITCH','CIPHER'];
  i int; j int; tmp text; prev int; links jsonb := '{}'::jsonb; hs jsonb := '[]'::jsonb;
begin
  if p_heist = 'RELAY' then
    vals := array(select x from generate_series(1,9) x order by vault_rand(p_seed, 62 + x) limit 3);
    for i in reverse 3..2 loop j := vault_rand_int(p_seed, 70+i, 1, i); tmp := ring[i]; ring[i] := ring[j]; ring[j] := tmp; end loop;
    for i in reverse 3..2 loop j := vault_rand_int(p_seed, 80+i, 1, i); tmp := role_order[i]; role_order[i] := role_order[j]; role_order[j] := tmp; end loop;
    for i in 1..3 loop
      prev := case when i = 1 then vals[3] else vals[i-1] end;
      links := links || jsonb_build_object(ring[i], jsonb_build_object('input', prev, 'output', vals[i]));
    end loop;
    for i in 1..3 loop
      hs := hs || jsonb_build_object('sender', role_order[i], 'receiver', role_order[case when i = 3 then 1 else i + 1 end]);
    end loop;
    return jsonb_build_object('type','relay',
      'ring', to_jsonb(ring),
      'values', jsonb_build_array(vals[1], vals[2], vals[3]),
      'links', links,
      'roleOrder', to_jsonb(role_order),
      'handshakes', hs);
  end if;

  -- BLACKBOX (unchanged)
  declare
    ghost_digits text[]; slots int[] := array[1,3,5]; offsets int[];
    k int; t int; letter_idx int := 0; cold_digit int; code text := '';
    nodes text[] := array['B2','C1','B1','A1','A2','C2'];
    roles text[] := array['GHOST','SWITCH','CIPHER','GHOST','SWITCH','CIPHER'];
  begin
    for i in 1..3 loop ghost_digits[i] := vault_rand_int(p_seed, 10+i, 0, 9)::text; end loop;
    for i in 1..3 loop offsets[i] := vault_rand_int(p_seed, 20+i, 1, 9); end loop;
    for i in reverse array_length(slots,1)..2 loop
      j := vault_rand_int(p_seed, 30+i, 1, i); t := slots[i]; slots[i] := slots[j]; slots[j] := t;
    end loop;
    for i in 1..6 loop
      letter_idx := 0;
      for k in 1..3 loop if slots[k] = i then letter_idx := k; end if; end loop;
      if letter_idx > 0 then
        code := code || ghost_digits[letter_idx];
      else
        letter_idx := 0;
        for k in 1..3 loop if slots[k] = i - 1 then letter_idx := k; end if; end loop;
        cold_digit := (ghost_digits[letter_idx]::int + offsets[i/2]) % 10;
        code := code || cold_digit::text;
      end if;
    end loop;
    for i in reverse array_length(nodes,1)..2 loop
      j := vault_rand_int(p_seed, 40+i, 1, i); tmp := nodes[i]; nodes[i] := nodes[j]; nodes[j] := tmp;
    end loop;
    for i in reverse array_length(roles,1)..2 loop
      j := vault_rand_int(p_seed, 50+i, 1, i); tmp := roles[i]; roles[i] := roles[j]; roles[j] := tmp;
    end loop;
    return jsonb_build_object('type','blackbox',
      'code', code, 'hot', jsonb_build_array(1,3,5), 'cold', jsonb_build_array(2,4,6),
      'offsets', to_jsonb(offsets),
      'letters', jsonb_build_object('A', slots[1], 'B', slots[2], 'C', slots[3]),
      'ghost', to_jsonb(ghost_digits),
      'grid', jsonb_build_object('nodes', to_jsonb(nodes), 'roles', to_jsonb(roles)));
  end;
end $$;

-- Room creation is heist-aware and enforces the entitlement ------------------
drop function if exists public.vault_create_room(text,text);
create or replace function public.vault_create_room(p_alias text, p_wallet text default null, p_heist text default 'BLACKBOX')
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; p vault_players; raw_token text := gen_random_uuid()::text; c text; rid uuid := gen_random_uuid(); pz jsonb;
begin
  if upper(p_heist) = 'RELAY' then
    if p_wallet is null or not vault_has_key(p_wallet, 'RELAY') then
      raise exception 'A verified RELAY Heist Key is required.' using errcode='V0008';
    end if;
  elsif upper(p_heist) <> 'BLACKBOX' then
    raise exception 'Unknown heist.' using errcode='V0009';
  end if;
  pz := vault_new_puzzle(rid, upper(p_heist));
  loop c := vault_random_code(); exit when not exists(select 1 from vault_rooms where code=c); end loop;
  insert into vault_rooms(id,code,puzzle,puzzle_hash,heist_id)
  values(rid,c,pz,vault_puzzle_hash(pz),upper(p_heist)) returning * into r;
  insert into vault_players(room_id,alias,role,token_hash,wallet,last_seen_at)
  values(r.id,left(trim(p_alias),24),'CIPHER',encode(digest(raw_token,'sha256'),'hex'),p_wallet,now()) returning * into p;
  return jsonb_build_object('room_code',r.code,'player_token',raw_token,'player_id',p.id,'resumed',false);
end $$;

-- Authoritative view (heist-aware) -------------------------------------------
create or replace function public.vault_get_view(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r vault_rooms; me vault_players; ps jsonb; stage_no int; idx int;
  pz jsonb; clue jsonb; my_tool text; my_nodes jsonb := '[]'::jsonb;
  i int; offs jsonb; cleared jsonb; armed text;
  my_send jsonb := '[]'::jsonb; my_recv jsonb := '[]'::jsonb; hs jsonb; presses jsonb;
  step_sender text; step_receiver text; my_beacon text; ring jsonb; role_order jsonb;
  objective text; crew_clears int := 0;
begin
  select * into r from vault_rooms where code=upper(p_code);
  if not found then raise exception 'Room not found.'; end if;

  if (r.status='lobby' and r.created_at < now() - interval '30 minutes')
     or (r.status in ('briefing','stage1','stage2') and r.started_at is not null and r.started_at < now() - interval '30 minutes')
  then
    update vault_rooms set status='expired', fail_reason='stale' where id=r.id;
    r.status := 'expired'; r.fail_reason := 'stale';
  elsif r.status='breach' and r.breach_deadline is not null and r.breach_deadline < now() then
    update vault_rooms set status='expired', fail_reason='breach_timeout' where id=r.id;
    r.status := 'expired'; r.fail_reason := 'breach_timeout';
  end if;
  if r.status in ('stage1','stage2') and exists(
      select 1 from vault_players where room_id=r.id and last_seen_at < now() - interval '90 seconds') then
    update vault_rooms set status='failed', fail_reason='crew_disconnected' where id=r.id;
    r.status := 'failed'; r.fail_reason := 'crew_disconnected';
  end if;

  me := vault_player_by_token(r.id,p_token);
  if me.id is null then raise exception 'Invalid crew token.'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id',id,'alias',alias,'role',role,'authorized',authorized,'wallet',wallet,
      'present', last_seen_at > now() - interval '15 seconds'
    ) order by joined_at), '[]'::jsonb)
    into ps from vault_players where room_id=r.id;

  pz := r.puzzle; idx := coalesce((r.state->>'sequenceIndex')::int, 0);
  stage_no := coalesce((r.state->>'stage')::int, 0);

  if r.heist_id = 'RELAY' then
    ring := pz->'ring'; role_order := pz->'roleOrder'; hs := pz->'handshakes';
    for i in 0..2 loop
      if role_order->>i = me.role then my_beacon := ring->>i; exit; end if;
    end loop;
    clue := jsonb_build_object('type','link','beacon',my_beacon,
      'input', pz->'links'->my_beacon->'input', 'output', pz->'links'->my_beacon->'output');
    for i in 0..2 loop
      if hs->i->>'sender' = me.role then my_send := my_send || jsonb_build_array(i+1); end if;
      if hs->i->>'receiver' = me.role then my_recv := my_recv || jsonb_build_array(i+1); end if;
    end loop;
    step_sender := case when idx < jsonb_array_length(hs) then hs->idx->>'sender' else null end;
    step_receiver := case when idx < jsonb_array_length(hs) then hs->idx->>'receiver' else null end;
    presses := coalesce(r.state->'relay'->'presses', '[]'::jsonb);
    objective := 'Match the relay chain, then pass the signal around the ring together.';
  else
    offs := pz->'offsets';
    if me.role = 'GHOST' then
      clue := jsonb_build_object('type','fragment','pairs',
        jsonb_build_array(jsonb_build_array('A', pz->'ghost'->>0), jsonb_build_array('B', pz->'ghost'->>1), jsonb_build_array('C', pz->'ghost'->>2)));
    elsif me.role = 'SWITCH' then
      clue := jsonb_build_object('type','routing',
        'map', jsonb_build_array(jsonb_build_array('A', 'slot ' || (pz->'letters'->>'A')), jsonb_build_array('B', 'slot ' || (pz->'letters'->>'B')), jsonb_build_array('C', 'slot ' || (pz->'letters'->>'C'))),
        'cold', pz->'cold');
    else
      clue := jsonb_build_object('type','key',
        'steps', jsonb_build_array(jsonb_build_array('slot 2','slot 1','+' || (offs->>0)), jsonb_build_array('slot 4','slot 3','+' || (offs->>1)), jsonb_build_array('slot 6','slot 5','+' || (offs->>2))),
        'order', 'Assemble slots 1 through 6.');
    end if;
    my_tool := case me.role when 'GHOST' then 'DECRYPT' when 'SWITCH' then 'REROUTE' else 'CALIBRATE' end;
    for i in 0..jsonb_array_length(pz->'grid'->'roles')-1 loop
      if pz->'grid'->'roles'->>i = me.role then my_nodes := my_nodes || jsonb_build_array(pz->'grid'->'nodes'->>i); end if;
    end loop;
    cleared := coalesce((select jsonb_agg(x) from jsonb_array_elements(pz->'grid'->'nodes') with ordinality as t(x, ord) where ord <= idx), '[]'::jsonb);
    armed := case when idx < jsonb_array_length(pz->'grid'->'roles') then pz->'grid'->'nodes'->>idx else null end;
    objective := 'Reconstruct the access code, clear the security grid, then authorize the breach together.';
  end if;

  if me.wallet is not null then
    select count(*) into crew_clears from vault_crew_clears where wallet = me.wallet;
  end if;

  return jsonb_build_object(
    'backend','supabase','roomCode',r.code,'status',r.status,'stage',stage_no,'requiredPlayers',r.required_players,
    'heistId',coalesce(r.heist_id,'BLACKBOX'),'failReason',r.fail_reason,
    'crewClears',crew_clears,
    'players',ps,
    'player',jsonb_build_object('id',me.id,'alias',me.alias,'role',me.role,'authorized',me.authorized,'wallet',me.wallet),
    'role',me.role,
    'roleMeta',case me.role when 'CIPHER' then jsonb_build_object('label','Cipher','symbol','△') when 'SWITCH' then jsonb_build_object('label','Switch','symbol','○') else jsonb_build_object('label','Ghost','symbol','□') end,
    'clue',clue,
    'grid',jsonb_build_object('nodes',case when r.heist_id='RELAY' then '[]'::jsonb else coalesce(pz->'grid'->'nodes','[]'::jsonb) end,
      'armedNode',armed,'armedIndex',idx,'cleared',coalesce(cleared,'[]'::jsonb)),
    'relay',case when r.heist_id='RELAY' then jsonb_build_object('step',idx,'sendSteps',my_send,'recvSteps',my_recv,'stepSender',step_sender,'stepReceiver',step_receiver,'presses',presses) else null end,
    'myTool',my_tool,'myNodes',my_nodes,
    'sequenceIndex',idx,
    'strikes',coalesce((r.state->>'strikes')::int,0),
    'mySymbol',case me.role when 'CIPHER' then '△' when 'SWITCH' then '○' else '□' end,
    'breachDeadline',case when r.breach_deadline is null then null else floor(extract(epoch from r.breach_deadline)*1000)::bigint end,
    'briefingDeadline',case when r.status='briefing' then floor(extract(epoch from (r.started_at + interval '3 seconds'))*1000)::bigint else null end,
    'objective',objective,
    'elapsedMs',case when r.started_at is null then 0 when r.opened_at is not null then floor(extract(epoch from (r.opened_at-r.started_at))*1000)::bigint else floor(extract(epoch from (now()-r.started_at))*1000)::bigint end,
    'message',case when r.status='breach' then r.manifest_text else '' end
  );
end $$;

-- Heist-aware actions ---------------------------------------------------------
create or replace function public.vault_action(p_code text, p_token text, p_action text, p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r vault_rooms; me vault_players; cnt int; idx int; strikes int;
  hs jsonb; sender text; receiver text; presses jsonb; ring_text text; mf jsonb;
begin
  select * into r from vault_rooms where code=upper(p_code) for update;
  if not found then raise exception 'Room not found.'; end if;
  me := vault_player_by_token(r.id,p_token);
  if me.id is null then raise exception 'Invalid crew token.'; end if;
  if r.status = 'expired' then raise exception 'Room expired.'; end if;
  if r.status = 'failed' then raise exception 'Mission already failed.'; end if;
  update vault_players set last_seen_at=now() where id=me.id;

  if p_action='start' then
    select count(*) into cnt from vault_players where room_id=r.id;
    if me.role <> 'CIPHER' then raise exception 'Only the host can start.'; end if;
    if cnt <> 3 then raise exception 'You need exactly three crew members.'; end if;
    if r.status <> 'lobby' then raise exception 'Heist already started.'; end if;
    if exists(select 1 from vault_players where room_id=r.id and last_seen_at < now() - interval '25 seconds') then
      raise exception 'A crew member is not connected.' using errcode='V0007';
    end if;
    update vault_rooms set status='briefing', started_at=now(), state=jsonb_build_object('stage',0,'sequenceIndex',0,'strikes',0) where id=r.id;

  elsif p_action='begin' then
    if r.status = 'briefing' then
      update vault_rooms set status='stage1', state=jsonb_set(state,'{stage}','1'::jsonb) where id=r.id;
    end if;

  elsif p_action='submit_code' then
    if r.status <> 'stage1' then raise exception 'Code layer is not active.'; end if;
    if r.heist_id = 'RELAY' then
      if not (p_payload->>'code' ~ '^[ABC]{3}$') then
        strikes := coalesce((r.state->>'strikes')::int,0)+1;
        update vault_rooms set state=jsonb_set(state,'{strikes}',to_jsonb(strikes)),
          status=case when strikes>=3 then 'failed' else status end,
          fail_reason=case when strikes>=3 then 'strikes' else fail_reason end where id=r.id;
      else
        select string_agg(x #>> '{}', '' order by ord) into ring_text from jsonb_array_elements(r.puzzle->'ring') with ordinality as t(x, ord);
        if strpos(ring_text || ring_text, p_payload->>'code') > 0 then
          update vault_rooms set status='stage2',
            state=jsonb_set(jsonb_set(jsonb_set(state,'{stage}','2'::jsonb),'{sequenceIndex}','0'::jsonb),'{relay}','{"presses":[]}'::jsonb)
            where id=r.id;
        else
          strikes := coalesce((r.state->>'strikes')::int,0)+1;
          update vault_rooms set state=jsonb_set(state,'{strikes}',to_jsonb(strikes)),
            status=case when strikes>=3 then 'failed' else status end,
            fail_reason=case when strikes>=3 then 'strikes' else fail_reason end where id=r.id;
        end if;
      end if;
    elsif p_payload->>'code' = r.puzzle->>'code' then
      update vault_rooms set status='stage2', state=jsonb_set(jsonb_set(state,'{stage}','2'::jsonb),'{sequenceIndex}','0'::jsonb) where id=r.id;
    else
      strikes := coalesce((r.state->>'strikes')::int,0)+1;
      update vault_rooms set state=jsonb_set(state,'{strikes}',to_jsonb(strikes)),
        status=case when strikes>=3 then 'failed' else status end,
        fail_reason=case when strikes>=3 then 'strikes' else fail_reason end where id=r.id;
    end if;

  elsif p_action='press_grid' then
    if r.status <> 'stage2' then raise exception 'Security grid is not active.'; end if;
    idx := coalesce((r.state->>'sequenceIndex')::int,0);

    if r.heist_id = 'RELAY' then
      hs := r.puzzle->'handshakes';
      if idx >= jsonb_array_length(hs) then raise exception 'Relay already complete.'; end if;
      sender := hs->idx->>'sender'; receiver := hs->idx->>'receiver';
      presses := coalesce(r.state->'relay'->'presses', '[]'::jsonb);
      if me.role <> sender and me.role <> receiver then
        strikes := coalesce((r.state->>'strikes')::int,0)+1;
        update vault_rooms set state=jsonb_set(state,'{strikes}',to_jsonb(strikes)),
          status=case when strikes>=3 then 'failed' else status end,
          fail_reason=case when strikes>=3 then 'strikes' else fail_reason end where id=r.id;
      elsif exists(select 1 from jsonb_array_elements_text(presses) x where x = me.role) then
        strikes := coalesce((r.state->>'strikes')::int,0)+1;
        update vault_rooms set state=jsonb_set(state,'{strikes}',to_jsonb(strikes)),
          status=case when strikes>=3 then 'failed' else status end,
          fail_reason=case when strikes>=3 then 'strikes' else fail_reason end where id=r.id;
      else
        presses := presses || to_jsonb(me.role);
        if jsonb_array_length(presses) >= 2 then
          idx := idx + 1;
          if idx >= jsonb_array_length(hs) then
            if exists(select 1 from vault_players where room_id=r.id and last_seen_at < now() - interval '25 seconds') then
              raise exception 'Crew member not connected.' using errcode='V0007';
            end if;
            mf := vault_build_manifest(r);
            update vault_rooms set status='breach', breach_deadline=(mf->>'expiresAt')::timestamptz,
              manifest=mf->'manifest', manifest_text=mf->>'text', manifest_hash=mf->>'hash',
              breach_nonce=(mf->>'nonce')::uuid,
              state=jsonb_set(jsonb_set(jsonb_set(state,'{stage}','3'::jsonb),'{sequenceIndex}',to_jsonb(idx)),'{relay}','{"presses":[]}'::jsonb)
              where id=r.id;
          else
            update vault_rooms set state=jsonb_set(jsonb_set(state,'{sequenceIndex}',to_jsonb(idx)),'{relay}','{"presses":[]}'::jsonb) where id=r.id;
          end if;
        else
          update vault_rooms set state=jsonb_set(state,'{relay,presses}',presses) where id=r.id;
        end if;
      end if;
    else
      if idx >= jsonb_array_length(r.puzzle->'grid'->'roles') then raise exception 'Grid already cleared.'; end if;
      if r.puzzle->'grid'->'roles'->>idx <> me.role then
        strikes := coalesce((r.state->>'strikes')::int,0)+1;
        update vault_rooms set state=jsonb_set(state,'{strikes}',to_jsonb(strikes)),
          status=case when strikes>=3 then 'failed' else status end,
          fail_reason=case when strikes>=3 then 'strikes' else fail_reason end where id=r.id;
      else
        idx := idx + 1;
        if idx >= jsonb_array_length(r.puzzle->'grid'->'roles') then
          if exists(select 1 from vault_players where room_id=r.id and last_seen_at < now() - interval '25 seconds') then
            raise exception 'Crew member not connected.' using errcode='V0007';
          end if;
          mf := vault_build_manifest(r);
          update vault_rooms set status='breach', breach_deadline=(mf->>'expiresAt')::timestamptz,
            manifest=mf->'manifest', manifest_text=mf->>'text', manifest_hash=mf->>'hash',
            breach_nonce=(mf->>'nonce')::uuid,
            state=jsonb_set(jsonb_set(state,'{stage}','3'::jsonb),'{sequenceIndex}',to_jsonb(idx)) where id=r.id;
        else
          update vault_rooms set state=jsonb_set(state,'{sequenceIndex}',to_jsonb(idx)) where id=r.id;
        end if;
      end if;
    end if;

  else
    raise exception 'Unknown action.';
  end if;

  return jsonb_build_object('ok',true);
end $$;

-- Record a crew-clear when the vault opens (free, cosmetic). ------------------
create or replace function public.vault_record_breach(p_code text, p_token text, p_public_key text, p_signature text, p_manifest_hash text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; me vault_players; cnt int;
begin
  select * into r from vault_rooms where code=upper(p_code) for update;
  if not found then raise exception 'Room not found.' using errcode='V0006'; end if;
  me := vault_player_by_token(r.id,p_token);
  if me.id is null then raise exception 'Invalid crew token.' using errcode='V0006'; end if;
  if r.breach_deadline is not null and r.breach_deadline < now() then raise exception 'Breach window expired.' using errcode='V0002'; end if;
  if r.status = 'expired' then raise exception 'Room expired.' using errcode='V0004'; end if;
  if r.status <> 'breach' then raise exception 'The breach has not started.' using errcode='V0004'; end if;
  if r.manifest_hash is null then raise exception 'Crew wallets are required.' using errcode='V0005'; end if;
  if p_manifest_hash is null or p_manifest_hash <> r.manifest_hash then raise exception 'Manifest mismatch.' using errcode='V0003'; end if;
  if me.authorized then raise exception 'Already authorized.' using errcode='V0001'; end if;
  update vault_players set last_seen_at=now(), authorized=true,
    auth_data=jsonb_build_object('publicKey',p_public_key,'signature',p_signature,'manifestHash',p_manifest_hash,'at',now())
    where id=me.id;
  select count(*) into cnt from vault_players where room_id=r.id and authorized=true;
  if cnt=3 then
    update vault_rooms set status='opened',opened_at=now() where id=r.id;
    insert into vault_crew_clears(wallet, heist, room_code)
    select wallet, coalesce(r.heist_id,'BLACKBOX'), r.code from vault_players where room_id=r.id and wallet is not null;
  end if;
  return jsonb_build_object('ok',true,'authorized',cnt,'opened',cnt=3);
end $$;

-- Grants ----------------------------------------------------------------------
revoke all on function public.vault_record_purchase(text,text,bigint,text,text,text,text,timestamptz) from public, anon, authenticated;
revoke all on function public.vault_new_puzzle(uuid,text) from public, anon, authenticated;
revoke all on function public.vault_record_breach(text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.vault_has_key(text,text) to anon, authenticated;
grant execute on function public.vault_create_room(text,text,text) to anon, authenticated;
grant execute on function public.vault_get_view(text,text) to anon, authenticated;
grant execute on function public.vault_action(text,text,text,jsonb) to anon, authenticated;
grant execute on function public.vault_get_manifest(text,text) to anon, authenticated;