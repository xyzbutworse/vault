# VAULT — Architecture

## System diagram

```
┌─────────────────────────────────────────────────────────────────────────────┐
│  NIMIQ PAY MINI APP WEBVIEW  × 3 (CIPHER / SWITCH / GHOST)                  │
│                                                                             │
│   js/app.js  ─────────────── UI, state machine, sequences, proof page       │
│   js/local-engine.js ─────── seeded solo demo (browser mode, DEMO labelled) │
│   js/nimiq.js  ───────────── Mini App SDK: listAccounts / sign /            │
│                              sendBasicTransactionWithData                   │
│   js/supabase-engine.js ──── RPC client, realtime poll, presence, resume    │
│   js/sound.js / haptics.js ─ UI feedback                                    │
└──────────────┬───────────────────────────────────────────┬──────────────────┘
               │ RPC (anon publishable key)                 │ payment hash +
               │                                            │ {pubkey, sig,    │
               ▼                                            │  manifestId}     ▼
┌───────────────────────────────┐            ┌──────────────────────────────────┐
│  SUPABASE POSTGRES (authority) │            │  EDGE FUNCTIONS (service role)   │
│                               │            │                                  │
│  vault_rooms   (puzzle,state, │            │  verify-breach                   │
│    manifest, heist, presence) │            │   • reload stored canonical      │
│  vault_players (role,token,   │            │     manifest (never client msg)  │
│    wallet, authorized)        │            │   • expiry / state / id checks   │
│  vault_purchases (NIM keys)   │            │   • token → crew member          │
│  vault_crew_clears (reward)   │            │   • pubkey → wallet binding      │
│                               │            │   • Ed25519 verify over stored   │
│  RLS ON, no client policies   │            │     text (INVALID_SIGNATURE,     │
│  SECURITY DEFINER RPCs:       │            │     WRONG_SIGNER, REPLAY, ...)   │
│   create/join/get_view/action │            │   • atomic record → opens vault  │
│   ping/expire/get_manifest    │            │                                  │
│   record_breach/record_purchase│           │  verify-key-purchase             │
└──────────────┬────────────────┘            │   • reload tx from chain         │
               │ realtime broadcast + 2s     │   • recipient/sender/value/      │
               │ poll (presence last_seen)   │     payload checks (NIM)         │
               │                             │   • idempotent by tx hash        │
               │                             └──────────────┬───────────────────┘
               │                                            │ getTransactionByHash
               ▼                                            ▼
        ┌────────────────────────────────────────────────────────────┐
        │  PUBLIC NIMIQ JSON-RPC  (rpc.nimiqwatch.com)               │
        └────────────────────────────────────────────────────────────┘
```

## Data flow

### Room lifecycle
1. **Create** → `vault_create_room(alias, wallet, heist)` — server mints a 6-char code, assigns the host CIPHER, stores a **seeded puzzle** (`vault_new_puzzle(room_id, heist)`) plus its commitment hash, and issues a one-time session token (stored as SHA-256).
2. **Join** → `vault_join_room(code, alias, wallet)` — atomic first-free-role pick; re-joining with the same wallet resumes (idempotent). Room locks at 3.
3. **Presence** — `vault_ping` heartbeats update `last_seen_at`; the view exposes `present`; stale members expire rooms (`stale` / `crew_disconnected`).

### Heist stages (server-authoritative)
`start` → `briefing` → `begin` → `stage1` → `submit_code` → `stage2` → `press_grid`/`press_relay` → `breach` → 3× `verify-breach`+`record_breach` → `opened`. Every transition is validated inside `vault_action` on a `FOR UPDATE`-locked room row; strikes can only be incremented there; concurrent submits/authorizations serialize.

### Breach
1. Breach entry mints **one canonical manifest** (room id, heist id, ordered crew wallets, stage, puzzle commitment, strikes, nonce, issued/expiry) stored verbatim.
2. Each client fetches it (`vault_get_manifest`), signs the exact text in Nimiq Pay, and posts `{roomCode, playerToken, publicKey, signature, manifestId}`.
3. `verify-breach` reloads the stored text, checks expiry/state/id, resolves the crew member, binds pubkey→wallet, verifies the Ed25519 signature, then calls `vault_record_breach` (row-locked, duplicate/expiry-safe). The vault opens only when all three authorizations are valid.

### NIM Heist Keys
1. Client calls `sendBasicTransactionWithData({ recipient: treasury, value, data: 'VAULT:KEY:RELAY:<wallet>' })` → tx hash.
2. `verify-key-purchase` reloads the tx from the chain and checks recipient, sender, amount and payload before recording `verified`/`rejected`/`pending` (idempotent by hash).
3. `vault_create_room(..., 'RELAY')` requires a verified key for the wallet.

## Determinism

Puzzles are generated from a hash-based PRNG seeded by the room id (`vault_rand`/`vault_rand_int`), so the server can reconstruct any room's puzzle from its id. Puzzle commitments are `sha256` of the canonical puzzle JSON, pinned at creation and included in the breach manifest.

## Security boundaries

- Clients touch **only** RPCs; tables have RLS on and zero client grants (verified in `security.test.mjs`).
- No client-supplied message is ever used as the signed payload (server reloads its own stored manifest).
- No client-side signature verification; the Edge Functions are the only writers of `authorized`/`verified`.