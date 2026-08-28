-- VAULT breach-manifest & wallet-authorization layer.
-- Builds on 0001_init.sql. Adds:
--   * a puzzle commitment hash computed at room creation
--   * ONE canonical breach manifest, generated server-side at breach entry
--     and stored verbatim (room id, heist id, ordered crew wallets, stage,
--     puzzle commitment, strikes, nonce, issued/expiry timestamps)
--   * vault_get_manifest: the exact text every crew member must sign
--   * a hardened vault_record_breach: atomic, replay-safe, duplicate-safe,
--     with structured error codes
--
-- Structured error codes (custom SQLSTATE):
--   V0001 = ALREADY_AUTHORIZED
--   V0002 = BREACH_EXPIRED
--   V0003 = MANIFEST_MISMATCH
--   V0004 = ROOM_NOT_READY
--   V0005 = WALLET_REQUIRED
--   V0006 = INVALID_SESSION / ROOM_NOT_FOUND

-- Manifest storage --------------------------------------------------------
alter table public.vault_rooms add column if not exists puzzle_hash text;
alter table public.vault_rooms add column if not exists heist_id text not null default 'VAULT-1';
alter table public.vault_rooms add column if not exists manifest jsonb;
alter table public.vault_rooms add column if not exists manifest_text text;
alter table public.vault_rooms add column if not exists manifest_hash text;
alter table public.vault_rooms add column if not exists breach_nonce uuid;

-- Puzzle commitment -------------------------------------------------------
-- SHA-256 over the canonical JSON serialization of the puzzle (deterministic
-- key order in Postgres jsonb), computed once at creation. Proves the solved
-- puzzle is the one issued, without leaking the secret mid-heist.
create or replace function public.vault_puzzle_hash(puzzle jsonb)
returns text language sql immutable set search_path = public as $$
  select encode(digest(convert_to(puzzle::text,'UTF8'),'sha256'),'hex');
$$;

-- Canonical manifest builder ----------------------------------------------
-- Returns { manifest, text, hash, nonce, expiresAt }. Raises V0005
-- (WALLET_REQUIRED) if any crew member joined without a wallet address.
create or replace function public.vault_build_manifest(r vault_rooms)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  crew text; wallets jsonb; nonce uuid := gen_random_uuid();
  issued timestamptz := now(); expires timestamptz := now() + interval '25 seconds';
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
      || 'Room: ' || r.code || E'\n'
      || 'RoomId: ' || r.id::text || E'\n'
      || 'Heist: ' || coalesce(r.heist_id,'VAULT-1') || E'\n'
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
      'heistId', coalesce(r.heist_id,'VAULT-1'),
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

-- Room creation now pins the puzzle commitment ----------------------------
create or replace function public.vault_create_room(p_alias text, p_wallet text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; p vault_players; raw_token text := gen_random_uuid()::text; c text; pz jsonb := vault_new_puzzle();
begin
  loop c := vault_random_code(); exit when not exists(select 1 from vault_rooms where code=c); end loop;
  insert into vault_rooms(code,puzzle,puzzle_hash) values(c,pz,vault_puzzle_hash(pz)) returning * into r;
  insert into vault_players(room_id,alias,role,token_hash,wallet,last_seen_at)
  values(r.id,left(trim(p_alias),24),'CIPHER',encode(digest(raw_token,'sha256'),'hex'),p_wallet,now()) returning * into p;
  return jsonb_build_object('room_code',r.code,'player_token',raw_token,'player_id',p.id,'resumed',false);
end $$;

-- Breach entry now mints and stores the canonical manifest -----------------
-- (replaces the press_symbol branch that entered breach in 0001)
create or replace function public.vault_action(p_code text, p_token text, p_action text, p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; me vault_players; cnt int; expected text; idx int; strikes int; seq jsonb; mf jsonb;
begin
  select * into r from vault_rooms where code=upper(p_code) for update;
  if not found then raise exception 'Room not found.'; end if;
  me := vault_player_by_token(r.id,p_token);
  if me.id is null then raise exception 'Invalid crew token.'; end if;
  if r.status = 'expired' then raise exception 'Room expired.'; end if;
  update vault_players set last_seen_at=now() where id=me.id;

  if p_action='start' then
    select count(*) into cnt from vault_players where room_id=r.id;
    if me.role <> 'CIPHER' then raise exception 'Only the host can start.'; end if;
    if cnt <> 3 then raise exception 'You need exactly three crew members.'; end if;
    if r.status <> 'lobby' then raise exception 'Heist already started.'; end if;
    update vault_rooms set status='stage1',started_at=now(),state=jsonb_build_object('stage',1,'sequenceIndex',0,'strikes',0) where id=r.id;

  elsif p_action='submit_code' then
    if r.status <> 'stage1' then raise exception 'Code layer is not active.'; end if;
    if p_payload->>'code' = r.puzzle->>'code' then
      update vault_rooms set status='stage2',state=jsonb_set(jsonb_set(state,'{stage}','2'::jsonb),'{sequenceIndex}','0'::jsonb) where id=r.id;
    else
      strikes := coalesce((r.state->>'strikes')::int,0)+1;
      update vault_rooms set state=jsonb_set(state,'{strikes}',to_jsonb(strikes)),status=case when strikes>=3 then 'failed' else status end where id=r.id;
    end if;

  elsif p_action='press_symbol' then
    if r.status <> 'stage2' then raise exception 'Circuit layer is not active.'; end if;
    idx := coalesce((r.state->>'sequenceIndex')::int,0);
    seq := r.puzzle->'sequence';
    expected := seq->>idx;
    if expected = me.role then
      idx := idx + 1;
      if idx >= jsonb_array_length(seq) then
        mf := vault_build_manifest(r);
        update vault_rooms set status='breach', breach_deadline=(mf->>'expiresAt')::timestamptz,
          manifest=mf->'manifest', manifest_text=mf->>'text', manifest_hash=mf->>'hash',
          breach_nonce=(mf->>'nonce')::uuid,
          state=jsonb_set(jsonb_set(state,'{stage}','3'::jsonb),'{sequenceIndex}',to_jsonb(idx))
          where id=r.id;
      else
        update vault_rooms set state=jsonb_set(state,'{sequenceIndex}',to_jsonb(idx)) where id=r.id;
      end if;
    else
      strikes := coalesce((r.state->>'strikes')::int,0)+1;
      update vault_rooms set state=jsonb_set(state,'{strikes}',to_jsonb(strikes)),status=case when strikes>=3 then 'failed' else status end where id=r.id;
    end if;

  else
    raise exception 'Unknown action.';
  end if;

  return jsonb_build_object('ok',true);
end $$;

-- Fetch the canonical manifest a crew member must sign ---------------------
create or replace function public.vault_get_manifest(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; me vault_players;
begin
  select * into r from vault_rooms where code=upper(p_code);
  if not found then raise exception 'Room not found.' using errcode='V0006'; end if;
  if r.status='breach' and r.breach_deadline is not null and r.breach_deadline < now() then
    update vault_rooms set status='expired' where id=r.id;
    r.status := 'expired';
  end if;
  me := vault_player_by_token(r.id,p_token);
  if me.id is null then raise exception 'Invalid crew token.' using errcode='V0006'; end if;
  if r.status <> 'breach' then raise exception 'The breach has not started.' using errcode='V0004'; end if;
  if r.manifest_text is null then raise exception 'Crew wallets are required.' using errcode='V0005'; end if;
  return jsonb_build_object(
    'manifestId', r.manifest_hash,
    'canonical', r.manifest_text,
    'manifest', r.manifest,
    'summary', 'Authorize the breach for room ' || r.code || '. Crew of ' || jsonb_array_length(r.manifest->'crew') || '. Strikes: ' || (r.manifest->>'strikes') || '. Expires in ' || greatest(0, ceil(extract(epoch from (r.breach_deadline - now()))))::int || 's.'
  );
end $$;

-- Atomic, replay-safe, duplicate-safe authorization recording --------------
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
  if cnt=3 then update vault_rooms set status='opened',opened_at=now() where id=r.id; end if;
  return jsonb_build_object('ok',true,'authorized',cnt,'opened',cnt=3);
end $$;

-- Grants -------------------------------------------------------------------
revoke all on function public.vault_record_breach(text,text,text,text,text) from public, anon, authenticated;
revoke all on function public.vault_build_manifest(public.vault_rooms) from public, anon, authenticated;
revoke all on function public.vault_puzzle_hash(jsonb) from public, anon, authenticated;
grant execute on function public.vault_get_manifest(text,text) to anon, authenticated;
grant execute on function public.vault_action(text,text,text,jsonb) to anon, authenticated;
grant execute on function public.vault_create_room(text,text) to anon, authenticated;