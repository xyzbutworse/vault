-- VAULT multiplayer state machine — production hardening.
-- Postgres 15+ / Supabase. Requires pgcrypto (enabled by default on Supabase).
--
-- Authority model
--   The database is the single source of truth. The public NEVER touches the
--   base tables: RLS is enabled and no table policy grants any access, and
--   every privilege on the tables is revoked from anon/authenticated. All
--   client interaction flows through SECURITY DEFINER RPCs below, which
--   validate role, status, tokens and strikes before mutating anything.
--
--   - roles are assigned by the server (first-available role at join)
--   - stage transitions happen only inside vault_action / vault_record_breach
--   - strikes can only be incremented by vault_action
--   - authorized can only be set by vault_record_breach (service-role only)
--   - the vault can only open when all three players are authorized

create extension if not exists pgcrypto;

-- Rooms -----------------------------------------------------------------
create table if not exists public.vault_rooms (
  id uuid primary key default gen_random_uuid(),
  code text unique not null check (code ~ '^[A-HJ-NP-Z2-9]{6}$'),
  status text not null default 'lobby' check (status in ('lobby','stage1','stage2','breach','opened','failed','expired')),
  required_players int not null default 3 check (required_players = 3),
  puzzle jsonb not null,
  state jsonb not null default '{"stage":0,"sequenceIndex":0,"strikes":0}'::jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  breach_deadline timestamptz,
  opened_at timestamptz
);

-- Players ---------------------------------------------------------------
create table if not exists public.vault_players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.vault_rooms(id) on delete cascade,
  alias text not null check (char_length(alias) between 1 and 24),
  role text not null check (role in ('CIPHER','SWITCH','GHOST')),
  token_hash text not null unique,
  wallet text,
  authorized boolean not null default false,
  auth_data jsonb,
  last_seen_at timestamptz not null default now(),
  joined_at timestamptz not null default now(),
  unique(room_id, role)
);

create index if not exists vault_players_room_idx on public.vault_players(room_id);

-- RLS: tables are closed. The public only talks to the RPCs below.
alter table public.vault_rooms enable row level security;
alter table public.vault_players enable row level security;
revoke all on public.vault_rooms from anon, authenticated;
revoke all on public.vault_players from anon, authenticated;

-- Room code: 6 chars, unambiguous (no I, O, 0, 1) ------------------------
create or replace function public.vault_random_code()
returns text language plpgsql volatile as $$
declare chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; out text := '';
begin
  for i in 1..6 loop out := out || substr(chars, 1 + floor(random()*length(chars))::int, 1); end loop;
  return out;
end $$;

create or replace function public.vault_new_puzzle()
returns jsonb language plpgsql volatile as $$
declare
  digits text := ''; roles text[] := array['CIPHER','SWITCH','GHOST']; seq jsonb := '[]'::jsonb;
begin
  for i in 1..6 loop digits := digits || floor(random()*10)::int::text; end loop;
  for i in 1..4 loop seq := seq || to_jsonb(roles[1 + floor(random()*3)::int]); end loop;
  return jsonb_build_object('code', digits, 'sequence', seq);
end $$;

-- Internal lookup: a player by their hashed session token -----------------
create or replace function public.vault_player_by_token(p_room uuid, p_token text)
returns public.vault_players language sql security definer set search_path = public as $$
  select * from public.vault_players
  where room_id = p_room and token_hash = encode(digest(p_token, 'sha256'), 'hex')
  limit 1
$$;

-- Lobby / room lifecycle --------------------------------------------------
create or replace function public.vault_create_room(p_alias text, p_wallet text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; p vault_players; raw_token text := gen_random_uuid()::text; c text;
begin
  loop c := vault_random_code(); exit when not exists(select 1 from vault_rooms where code=c); end loop;
  insert into vault_rooms(code,puzzle) values(c,vault_new_puzzle()) returning * into r;
  insert into vault_players(room_id,alias,role,token_hash,wallet,last_seen_at)
  values(r.id,left(trim(p_alias),24),'CIPHER',encode(digest(raw_token,'sha256'),'hex'),p_wallet,now()) returning * into p;
  return jsonb_build_object('room_code',r.code,'player_token',raw_token,'player_id',p.id,'resumed',false);
end $$;

-- Join is idempotent for a returning crew member: joining with the same
-- wallet (or, without a wallet, the same alias) resumes that player instead
-- of creating a duplicate, and hands back a fresh session token.
--
-- The role is chosen and the row inserted in ONE atomic statement, so the
-- choice can never race a concurrent join on the same room (same-room joins
-- are serialized by the FOR UPDATE on the room row). Returns NULL when every
-- role is taken, which is reported as a full crew.
create or replace function public.vault_join_room(p_code text, p_alias text, p_wallet text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; p vault_players; existing vault_players; raw_token text := gen_random_uuid()::text;
begin
  select * into r from vault_rooms where code=upper(p_code) for update;
  if not found then raise exception 'Room not found.'; end if;

  if p_wallet is not null then
    select * into existing from vault_players where room_id=r.id and wallet=p_wallet limit 1;
  else
    select * into existing from vault_players where room_id=r.id and alias=left(trim(p_alias),24) limit 1;
  end if;
  if existing.id is not null then
    update vault_players set token_hash=encode(digest(raw_token,'sha256'),'hex'), last_seen_at=now() where id=existing.id;
    return jsonb_build_object('room_code',r.code,'player_token',raw_token,'player_id',existing.id,'resumed',true);
  end if;

  if r.status = 'expired' then raise exception 'Room expired.'; end if;
  if r.status <> 'lobby' then raise exception 'This heist already started.'; end if;

  insert into vault_players(room_id,alias,role,token_hash,wallet,last_seen_at)
  select r.id, left(trim(p_alias),24), x, encode(digest(raw_token,'sha256'),'hex'), p_wallet, now()
  from unnest(array['CIPHER','SWITCH','GHOST']) x
  where not exists(select 1 from vault_players vp where vp.room_id=r.id and vp.role=x)
  order by array_position(array['CIPHER','SWITCH','GHOST'], x)
  limit 1
  returning * into p;
  if p.id is null then raise exception 'Crew is full.'; end if;

  return jsonb_build_object('room_code',r.code,'player_token',raw_token,'player_id',p.id,'resumed',false);
end $$;

-- Presence heartbeat -----------------------------------------------------
create or replace function public.vault_ping(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; me vault_players;
begin
  select * into r from vault_rooms where code=upper(p_code);
  if not found then raise exception 'Room not found.'; end if;
  me := vault_player_by_token(r.id,p_token);
  if me.id is null then raise exception 'Invalid crew token.'; end if;
  update vault_players set last_seen_at=now() where id=me.id;
  return jsonb_build_object('ok',true,'status',r.status);
end $$;

-- Stale-room cleanup -----------------------------------------------------
-- Lobby: 30 min. In progress: 30 min from start. Breach: hard 25 s window.
-- Expiring here is safe because every action and view also expires lazily.
create or replace function public.vault_expire_stale_rooms()
returns int language plpgsql security definer set search_path = public as $$
declare n int := 0;
begin
  update vault_rooms set status='expired'
  where status <> 'expired' and (
    (status='lobby' and created_at < now() - interval '30 minutes')
    or (status in ('stage1','stage2') and started_at is not null and started_at < now() - interval '30 minutes')
    or (status='breach' and breach_deadline is not null and breach_deadline < now())
  );
  get diagnostics n = row_count;
  return n;
end $$;

-- The authoritative per-player view --------------------------------------
create or replace function public.vault_get_view(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; me vault_players; ps jsonb; frag jsonb := '[]'::jsonb; fullcode text; positions int[]; seq jsonb; stage_no int;
begin
  select * into r from vault_rooms where code=upper(p_code);
  if not found then raise exception 'Room not found.'; end if;

  -- Lazy expiry (breach window is authoritative; others are generous TTLs).
  if (r.status='lobby' and r.created_at < now() - interval '30 minutes')
     or (r.status in ('stage1','stage2') and r.started_at is not null and r.started_at < now() - interval '30 minutes')
     or (r.status='breach' and r.breach_deadline is not null and r.breach_deadline < now())
  then
    update vault_rooms set status='expired' where id=r.id;
    r.status := 'expired';
  end if;

  me := vault_player_by_token(r.id,p_token);
  if me.id is null then raise exception 'Invalid crew token.'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id',id,'alias',alias,'role',role,'authorized',authorized,'wallet',wallet,
      'present', last_seen_at > now() - interval '15 seconds'
    ) order by joined_at), '[]'::jsonb)
    into ps from vault_players where room_id=r.id;

  fullcode := r.puzzle->>'code';
  positions := case me.role when 'CIPHER' then array[1,4] when 'SWITCH' then array[2,5] else array[3,6] end;
  for i in 1..6 loop frag := frag || case when i=any(positions) then to_jsonb(substr(fullcode,i,1)) else 'null'::jsonb end; end loop;
  seq := r.puzzle->'sequence';
  stage_no := coalesce((r.state->>'stage')::int,0);

  return jsonb_build_object(
    'backend','supabase','roomCode',r.code,'status',r.status,'stage',stage_no,'requiredPlayers',r.required_players,
    'players',ps,
    'player',jsonb_build_object('id',me.id,'alias',me.alias,'role',me.role,'authorized',me.authorized,'wallet',me.wallet),
    'role',me.role,
    'roleMeta',case me.role when 'CIPHER' then jsonb_build_object('label','Cipher','symbol','△') when 'SWITCH' then jsonb_build_object('label','Switch','symbol','○') else jsonb_build_object('label','Ghost','symbol','□') end,
    'fragment',frag,
    'sequence',(select jsonb_agg(case value#>>'{}' when 'CIPHER' then '△' when 'SWITCH' then '○' else '□' end) from jsonb_array_elements(seq)),
    'sequenceIndex',coalesce((r.state->>'sequenceIndex')::int,0),
    'strikes',coalesce((r.state->>'strikes')::int,0),
    'mySymbol',case me.role when 'CIPHER' then '△' when 'SWITCH' then '○' else '□' end,
    'breachDeadline',case when r.breach_deadline is null then null else floor(extract(epoch from r.breach_deadline)*1000)::bigint end,
    'elapsedMs',case when r.started_at is null then 0 when r.opened_at is not null then floor(extract(epoch from (r.opened_at-r.started_at))*1000)::bigint else floor(extract(epoch from (now()-r.started_at))*1000)::bigint end,
    'message',case when r.status='breach' then 'VAULT BREACH' || E'\nRoom: ' || r.code || E'\nNonce: ' || r.id::text || E'\nStage: 3\nCrew: ' || (select string_agg(id::text,',' order by id::text) from vault_players where room_id=r.id) else '' end
  );
end $$;

-- The only action surface. Every transition is validated against the locked
-- room row, so concurrent requests serialize and cannot double-apply.
create or replace function public.vault_action(p_code text, p_token text, p_action text, p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; me vault_players; cnt int; expected text; idx int; strikes int; seq jsonb;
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
        update vault_rooms set status='breach',breach_deadline=now()+interval '25 seconds',state=jsonb_set(jsonb_set(state,'{stage}','3'::jsonb),'{sequenceIndex}',to_jsonb(idx)) where id=r.id;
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

-- Called only from the signature-verifying Edge Function with service_role.
-- Idempotent: re-authorizing an already-authorized player re-records their
-- proof but never double-counts, and the room only opens once.
create or replace function public.vault_record_breach(p_code text, p_token text, p_public_key text, p_signature text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r vault_rooms; me vault_players; cnt int;
begin
  select * into r from vault_rooms where code=upper(p_code) for update;
  if not found then raise exception 'Room not found.'; end if;
  me := vault_player_by_token(r.id,p_token);
  if me.id is null then raise exception 'Invalid crew token.'; end if;
  if r.status = 'expired' then raise exception 'Room expired.'; end if;
  if r.status <> 'breach' then raise exception 'Breach is not active.'; end if;
  if r.breach_deadline < now() then raise exception 'Breach window expired.'; end if;
  update vault_players set last_seen_at=now(),
    authorized=true,
    auth_data=jsonb_build_object('publicKey',p_public_key,'signature',p_signature,'at',now())
    where id=me.id;
  select count(*) into cnt from vault_players where room_id=r.id and authorized=true;
  if cnt=3 then update vault_rooms set status='opened',opened_at=now() where id=r.id; end if;
  return jsonb_build_object('ok',true,'authorized',cnt,'opened',cnt=3);
end $$;

-- Grants: only the RPCs are reachable. record_breach is service-role only.
revoke all on function public.vault_record_breach(text,text,text,text) from public, anon, authenticated;
revoke all on function public.vault_player_by_token(uuid,text) from public, anon, authenticated;
revoke all on function public.vault_random_code() from public, anon, authenticated;
revoke all on function public.vault_new_puzzle() from public, anon, authenticated;

grant execute on function public.vault_create_room(text,text) to anon, authenticated;
grant execute on function public.vault_join_room(text,text,text) to anon, authenticated;
grant execute on function public.vault_get_view(text,text) to anon, authenticated;
grant execute on function public.vault_action(text,text,text,jsonb) to anon, authenticated;
grant execute on function public.vault_ping(text,text) to anon, authenticated;
grant execute on function public.vault_expire_stale_rooms() to anon, authenticated;