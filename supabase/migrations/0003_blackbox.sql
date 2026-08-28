-- VAULT — THE BLACKBOX heist (core game redesign).
-- Builds on 0001 + 0002. Implements:
--   * deterministic, seed-derived puzzle generation (seeded by the room id)
--   * STAGE 0 BRIEFING (room locks at 3, crew reveal, 3s countdown)
--   * STAGE 1 ACCESS CODE — three non-replaceable clue pieces that must be
--     combined by communication (GHOST fragment, SWITCH routing, CIPHER key)
--   * STAGE 2 SECURITY GRID — a deterministic 6-step cross-device sequence
--     with unique per-role node instructions and a shared, visibly-advancing grid
--   * STAGE 3 BREACH — 30s window, canonical manifest (see 0002)
--   * explicit failure reasons (strikes / breach_timeout / stale / crew_disconnected)
--   * presence gates at briefing start and at breach entry

-- Status machine now includes a BRIEFING beat between start and stage 1.
alter table public.vault_rooms drop constraint if exists vault_rooms_status_check;
alter table public.vault_rooms add constraint vault_rooms_status_check
  check (status in ('lobby','briefing','stage1','stage2','breach','opened','failed','expired'));

alter table public.vault_rooms add column if not exists fail_reason text;
alter table public.vault_rooms alter column heist_id set default 'BLACKBOX';

-- Deterministic seeded PRNG -------------------------------------------------
-- hash-based: md5(seed || ':' || index) -> [0,1). Fully deterministic and
-- session-independent, so the server can reconstruct the puzzle from the room id.
create or replace function public.vault_rand(p_seed uuid, p_idx int)
returns double precision language sql immutable set search_path = public as $$
  select (('x' || left(md5(p_seed::text || ':' || p_idx::text), 8))::bit(32)::bigint)::double precision / 4294967296.0;
$$;

create or replace function public.vault_rand_int(p_seed uuid, p_idx int, p_lo int, p_hi int)
returns int language sql immutable set search_path = public as $$
  select p_lo + floor(vault_rand(p_seed, p_idx) * (p_hi - p_lo + 1))::int;
$$;

-- BLACKBOX puzzle generator -------------------------------------------------
-- Puzzle shape:
--   code     : the 6-digit access code
--   ghost    : 3 intercepted digits, one per letter slot A,B,C
--   letters  : which slot each letter occupies (A,B,C -> one of 1,3,5)
--   offsets  : cipher key, cold(2k) = hot(2k-1) + offsets[k] (mod 10)
--   grid     : { nodes:[6 node names], roles:[6 roles] } for the security grid
-- Slots 1,3,5 hold the fragment digits; slots 2,4,6 are derived.
create or replace function public.vault_new_puzzle(p_seed uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  ghost_digits text[]; slots int[] := array[1,3,5]; offsets int[];
  i int; k int; j int; t int; tmp text; letter_idx int := 0; cold_digit int; code text := '';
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

  return jsonb_build_object(
    'code', code,
    'hot', jsonb_build_array(1,3,5),
    'cold', jsonb_build_array(2,4,6),
    'offsets', to_jsonb(offsets),
    'letters', jsonb_build_object('A', slots[1], 'B', slots[2], 'C', slots[3]),
    'ghost', to_jsonb(ghost_digits),
    'grid', jsonb_build_object('nodes', to_jsonb(nodes), 'roles', to_jsonb(roles))
  );
end $$;

-- Room creation pins the seeded puzzle (seeded by the room id itself) -------
create or replace function public.vault_create_room(p_alias text, p_wallet text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; p vault_players; raw_token text := gen_random_uuid()::text; c text; rid uuid := gen_random_uuid(); pz jsonb := vault_new_puzzle(rid);
begin
  loop c := vault_random_code(); exit when not exists(select 1 from vault_rooms where code=c); end loop;
  insert into vault_rooms(id,code,puzzle,puzzle_hash,heist_id) values(rid,c,pz,vault_puzzle_hash(pz),'BLACKBOX') returning * into r;
  insert into vault_players(room_id,alias,role,token_hash,wallet,last_seen_at)
  values(r.id,left(trim(p_alias),24),'CIPHER',encode(digest(raw_token,'sha256'),'hex'),p_wallet,now()) returning * into p;
  return jsonb_build_object('room_code',r.code,'player_token',raw_token,'player_id',p.id,'resumed',false);
end $$;

-- The authoritative per-player view -----------------------------------------
create or replace function public.vault_get_view(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r vault_rooms; me vault_players; ps jsonb; stage_no int; idx int;
  pz jsonb; nodes jsonb; roles_arr jsonb; clue jsonb; my_nodes jsonb := '[]'::jsonb; my_tool text;
  i int; n int; offs jsonb; cleared jsonb; armed text;
begin
  select * into r from vault_rooms where code=upper(p_code);
  if not found then raise exception 'Room not found.'; end if;

  -- Lazy expiry + explicit failure reasons.
  if (r.status='lobby' and r.created_at < now() - interval '30 minutes')
     or (r.status in ('briefing','stage1','stage2') and r.started_at is not null and r.started_at < now() - interval '30 minutes')
  then
    update vault_rooms set status='expired', fail_reason='stale' where id=r.id;
    r.status := 'expired'; r.fail_reason := 'stale';
  elsif r.status='breach' and r.breach_deadline is not null and r.breach_deadline < now() then
    update vault_rooms set status='expired', fail_reason='breach_timeout' where id=r.id;
    r.status := 'expired'; r.fail_reason := 'breach_timeout';
  end if;

  -- Mid-game crew disconnect (no presence for 90s while the grid/code is live).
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

  pz := r.puzzle;
  idx := coalesce((r.state->>'sequenceIndex')::int, 0);
  stage_no := coalesce((r.state->>'stage')::int, 0);
  offs := pz->'offsets';

  -- STAGE 1 clue: three non-replaceable pieces.
  if me.role = 'GHOST' then
    clue := jsonb_build_object('type','fragment','pairs',
      jsonb_build_array(
        jsonb_build_array('A', pz->'ghost'->>0),
        jsonb_build_array('B', pz->'ghost'->>1),
        jsonb_build_array('C', pz->'ghost'->>2)));
  elsif me.role = 'SWITCH' then
    clue := jsonb_build_object('type','routing',
      'map', jsonb_build_array(
        jsonb_build_array('A', 'slot ' || (pz->'letters'->>'A')),
        jsonb_build_array('B', 'slot ' || (pz->'letters'->>'B')),
        jsonb_build_array('C', 'slot ' || (pz->'letters'->>'C'))),
      'cold', pz->'cold');
  else
    clue := jsonb_build_object('type','key',
      'steps', jsonb_build_array(
        jsonb_build_array('slot 2','slot 1','+' || (offs->>0)),
        jsonb_build_array('slot 4','slot 3','+' || (offs->>1)),
        jsonb_build_array('slot 6','slot 5','+' || (offs->>2))),
      'order', 'Assemble slots 1 through 6.');
  end if;

  -- STAGE 2 security grid data.
  nodes := pz->'grid'->'nodes';
  roles_arr := pz->'grid'->'roles';
  my_tool := case me.role when 'GHOST' then 'DECRYPT' when 'SWITCH' then 'REROUTE' else 'CALIBRATE' end;
  for i in 0..jsonb_array_length(roles_arr)-1 loop
    if roles_arr->>i = me.role then my_nodes := my_nodes || jsonb_build_array(nodes->>i); end if;
  end loop;
  cleared := coalesce((select jsonb_agg(x) from jsonb_array_elements(nodes) with ordinality as t(x, ord) where ord <= idx), '[]'::jsonb);
  armed := case when idx < jsonb_array_length(roles_arr) then nodes->>idx else null end;

  return jsonb_build_object(
    'backend','supabase','roomCode',r.code,'status',r.status,'stage',stage_no,'requiredPlayers',r.required_players,
    'heistId',coalesce(r.heist_id,'BLACKBOX'),'failReason',r.fail_reason,
    'players',ps,
    'player',jsonb_build_object('id',me.id,'alias',me.alias,'role',me.role,'authorized',me.authorized,'wallet',me.wallet),
    'role',me.role,
    'roleMeta',case me.role when 'CIPHER' then jsonb_build_object('label','Cipher','symbol','△') when 'SWITCH' then jsonb_build_object('label','Switch','symbol','○') else jsonb_build_object('label','Ghost','symbol','□') end,
    'clue',clue,
    'grid',jsonb_build_object('nodes',nodes,'armedNode',armed,'armedIndex',idx,'cleared',cleared),
    'myTool',my_tool,'myNodes',my_nodes,
    'sequenceIndex',idx,
    'strikes',coalesce((r.state->>'strikes')::int,0),
    'mySymbol',case me.role when 'CIPHER' then '△' when 'SWITCH' then '○' else '□' end,
    'breachDeadline',case when r.breach_deadline is null then null else floor(extract(epoch from r.breach_deadline)*1000)::bigint end,
    'briefingDeadline',case when r.status='briefing' then floor(extract(epoch from (r.started_at + interval '3 seconds'))*1000)::bigint else null end,
    'objective','Reconstruct the access code, clear the security grid, then authorize the breach together.',
    'elapsedMs',case when r.started_at is null then 0 when r.opened_at is not null then floor(extract(epoch from (r.opened_at-r.started_at))*1000)::bigint else floor(extract(epoch from (now()-r.started_at))*1000)::bigint end,
    'message',case when r.status='breach' then r.manifest_text else '' end
  );
end $$;

-- Action surface for the BLACKBOX flow --------------------------------------
create or replace function public.vault_action(p_code text, p_token text, p_action text, p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r vault_rooms; me vault_players; cnt int; idx int; strikes int; roles_arr jsonb; mf jsonb;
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
    if p_payload->>'code' = r.puzzle->>'code' then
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
    roles_arr := r.puzzle->'grid'->'roles';
    if idx >= jsonb_array_length(roles_arr) then raise exception 'Grid already cleared.'; end if;
    if roles_arr->>idx <> me.role then
      strikes := coalesce((r.state->>'strikes')::int,0)+1;
      update vault_rooms set state=jsonb_set(state,'{strikes}',to_jsonb(strikes)),
        status=case when strikes>=3 then 'failed' else status end,
        fail_reason=case when strikes>=3 then 'strikes' else fail_reason end where id=r.id;
    else
      idx := idx + 1;
      if idx >= jsonb_array_length(roles_arr) then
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

  else
    raise exception 'Unknown action.';
  end if;

  return jsonb_build_object('ok',true);
end $$;

-- Breach window is now 30 seconds -------------------------------------------
create or replace function public.vault_build_manifest(r vault_rooms)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  crew text; wallets jsonb; nonce uuid := gen_random_uuid();
  issued timestamptz := now(); expires timestamptz := now() + interval '30 seconds';
  txt text; strikes int := coalesce((r.state->>'strikes')::int, 0);
  ph text := coalesce(r.puzzle_hash, vault_puzzle_hash(r.puzzle));
begin
  if exists(select 1 from vault_players where room_id = r.id and (wallet is null or btrim(wallet) = '')) then
    raise exception 'Every crew member must connect a wallet before the breach.' using errcode = 'V0005';
  end if;
  select string_agg(wallet, '|' order by joined_at),
         jsonb_agg(jsonb_build_object('wallet', wallet, 'alias', alias, 'role', role) order by joined_at)
    into crew, wallets
    from vault_players where room_id = r.id;
  if crew is null then raise exception 'No crew.' using errcode = 'V0004'; end if;

  txt := 'VAULT BREACH v1' || E'\n'
      || 'Heist: ' || coalesce(r.heist_id,'BLACKBOX') || E'\n'
      || 'Room: ' || r.code || E'\n'
      || 'RoomId: ' || r.id::text || E'\n'
      || 'Crew: ' || crew || E'\n'
      || 'Stage: 3' || E'\n'
      || 'Puzzle: ' || ph || E'\n'
      || 'Strikes: ' || strikes || E'\n'
      || 'Nonce: ' || nonce::text || E'\n'
      || 'Issued: ' || floor(extract(epoch from issued)*1000)::bigint || E'\n'
      || 'Expires: ' || floor(extract(epoch from expires)*1000)::bigint;

  return jsonb_build_object(
    'manifest', jsonb_build_object(
      'version', 1,
      'heistId', coalesce(r.heist_id,'BLACKBOX'),
      'roomId', r.id::text,
      'roomCode', r.code,
      'stage', 3,
      'strikes', strikes,
      'puzzleHash', ph,
      'nonce', nonce::text,
      'issuedAtMs', floor(extract(epoch from issued)*1000)::bigint,
      'expiresAtMs', floor(extract(epoch from expires)*1000)::bigint,
      'crew', wallets
    ),
    'text', txt,
    'hash', encode(digest(convert_to(txt,'UTF8'),'sha256'),'hex'),
    'nonce', nonce,
    'expiresAt', expires
  );
end $$;

-- Grants (new/overridden functions) -----------------------------------------
grant execute on function public.vault_new_puzzle(uuid) to anon, authenticated;
grant execute on function public.vault_get_view(text,text) to anon, authenticated;
grant execute on function public.vault_action(text,text,text,jsonb) to anon, authenticated;
grant execute on function public.vault_create_room(text,text) to anon, authenticated;
revoke all on function public.vault_rand(uuid,int) from public, anon, authenticated;
revoke all on function public.vault_rand_int(uuid,int,int,int) from public, anon, authenticated;