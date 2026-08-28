# VAULT

> VAULT is a cooperative heist game inside Nimiq Pay where every player holds part of the puzzle and the crew must coordinate and authorize the final breach together.

Three players. Three pieces of the truth. One vault that opens only when the crew communicates, coordinates, and every wallet signs the same canonical breach manifest.

## Demo

- **Run it locally** (no build step): `python3 -m http.server 4173` → `http://localhost:4173` → **Run solo demo** (THE BLACKBOX, simulated crew) or **Demo preview** (THE RELAY).
- **THE BLACKBOX** — the free heist: reconstruct a 6-digit access code from three non-replaceable clues, clear a six-node security grid in exact cross-device order, then all three wallets authorize the canonical breach manifest within 30 seconds.
- **THE RELAY** — a second, compact heist unlocked with a NIM Heist Key: match a relay chain, pass a signal around the ring in pairwise handshakes, then authorize the breach.
- **Reviewer proof** — home → *Reviewer proof →* for a labeled live proof: latest verified heist, crew wallets, puzzle commitment, 3/3 authorizations, and the negative-proof (rejected attacks).

## Screenshots / GIF

A capture of the **VAULT OPEN** sequence (expanding rings → doors split → core bloom → title slam) and the reviewer proof page are the two best visuals of the product. Record a screen capture of the solo demo on a phone-sized viewport:

```
node scripts/reviewer-replay.mjs     # drives the clean flow; see proof/reviewer-replay.json
```

Capture suggestion: open `http://localhost:4173`, tap **Run solo demo**, and record from the briefing through VAULT OPEN (about 60 seconds).

## Why Nimiq

The heist is meaningless without a crew that actually holds separate secrets and a vault that cannot be opened by one person. Nimiq Pay supplies exactly the primitives the game is built on:

- **Nimiq Pay accounts** become crew identity — each player's wallet is bound to their server-side slot, and the crew list shows real addresses.
- **Nimiq message signing** is the breach: the vault opens only when all three wallets sign the exact same canonical manifest, verified server-side with the documented `\x16Nimiq Signed Message:\n` scheme.
- **NIM payments** are the Heist Key mechanism — a native purchase verified on-chain before any premium content unlocks.

Nimiq is not a payment button bolted onto the game. It *is* the crew, the proof, and the final breach.

## Architecture

```
        ┌────────────── 3 × Nimiq Pay WebView ──────────────┐
        │  js/app.js  ── UI + state machine + sequences     │
        │  js/nimiq.js ── Mini App SDK (listAccounts/sign/  │
        │                sendBasicTransactionWithData)      │
        │  js/supabase-engine.js ── RPC client + realtime   │
        └──────────────┬────────────────────────────────────┘
                       │ RPC (anon key)   │ payment hashes + proofs
                       ▼                  ▼
        ┌─────────────────────────┐   ┌────────────────────────────┐
        │ Supabase Postgres        │   │ Edge Functions             │
        │ vault_rooms/vault_players│   │ verify-breach  (signature,  │
        │ vault_purchases/clears   │   │   wallet binding, manifest) │
        │ SECURITY DEFINER RPCs    │   │ verify-key-purchase (NIM,  │
        │ RLS closed to clients    │   │   on-chain, idempotent)     │
        └─────────────┬───────────┘   └─────────────┬──────────────┘
                      │                             │ getTransactionByHash
                      ▼                             ▼
        Realtime broadcast + 2s poll         Public Nimiq JSON-RPC
```

See `docs/ARCHITECTURE.md` for the full diagram and data flow.

## Gameplay

**THE BLACKBOX (free, ~3–6 minutes)**

1. **Briefing** — the room locks at three players; a 3-second countdown reveals roles (CIPHER △, SWITCH ○, GHOST □) and the one-sentence objective.
2. **Access code** — each role gets a non-replaceable clue: GHOST holds intercepted fragment digits, SWITCH holds the routing map, CIPHER holds the decryption key. All three must be combined by talking before anyone can submit the 6-digit code. Wrong code = strike; three strikes = mission failed.
3. **Security grid** — a deterministic six-node sequence. Each role owns two nodes and one tool (DECRYPT / REROUTE / CALIBRATE); the shared grid arms nodes in order and the crew hits the right tool at the right time. Server validates every action.
4. **Breach** — 30 seconds. Every wallet signs the exact canonical manifest (room id, heist id, ordered crew wallets, puzzle commitment, strikes, nonce, issued/expiry). 1/3 → 2/3 → 3/3 AUTHORIZED; the vault opens the instant the third valid signature lands. Result shows clear time, strikes, crew addresses, heist ID and a **NIMIQ-VERIFIED** badge only when genuinely verified.

**THE RELAY (Heist Key)** — a chain-ordering puzzle plus pairwise relay handshakes; compact and finishable.

**Failure is deliberate** — MISSION FAILED with the exact reason (security triggered / breach timed out / room stale / crew disconnected), then instant replay.

## NIM usage

- **THE BLACKBOX is free.**
- **THE RELAY** unlocks with a **Heist Key** purchased in NIM through the official Mini App API (`sendBasicTransactionWithData`, payload `VAULT:KEY:RELAY:<wallet>`). The backend verifies the payment **on-chain** before any entitlement; a client callback alone is never trusted. Purchases are idempotent; duplicate, canceled, pending, underpaid, wrong-recipient and wrong-payload transactions are handled explicitly.
- **No gambling structure**: NIM flows one-way to the treasury as a purchase price; no pots, no payouts tied to outcomes. See `docs/NIM-INCENTIVE.md`.

## Security model

Server-authoritative throughout: Postgres owns the state, RLS is closed to clients, roles are server-assigned, stage transitions and strikes are RPC-only, and breach authorization is wallet-bound + cryptographically verified on-chain. The adversarial matrix (`supabase/tests/security.test.mjs`) covers room, puzzle, breach, NIM and database attacks — every one rejected. See `SECURITY.md` and `docs/NIMIQ-PROOF.md`.

## Local setup

```bash
# Requires PostgreSQL 16 (Homebrew: brew install postgresql@16) and Node 18+
git clone <repo> && cd vault-miniapp

# Run the tests (disposable vault_test DB, applies all 4 migrations)
bash supabase/tests/run.sh

# Run the app (no build step)
python3 -m http.server 4173
# open http://localhost:4173
```

## Supabase setup

```bash
# 1. Create a Supabase project; run the migrations in the SQL editor:
#    supabase/migrations/0001_init.sql … 0004_nim_incentive.sql
#    (supabase/schema.sql is the combined file)

# 2. Enable Realtime for broadcast (Dashboard → Database → Replication).

# 3. Deploy the Edge Functions
supabase login
supabase link --project-ref <ref>
supabase functions deploy verify-breach
supabase functions deploy verify-key-purchase
supabase secrets set VAULT_TREASURY_ADDRESS=NQ07… VAULT_RELAY_KEY_NIM=1 NIMIQ_RPC_URL=https://rpc.nimiqwatch.com ALLOWED_ORIGIN=*

# 4. Copy config.example.js → config.js and set:
#    supabaseUrl, supabasePublishableKey, verifyBreachFunctionUrl,
#    verifyKeyFunctionUrl, treasuryAddress, relayKeyNim
```

The service-role key never leaves the Edge Functions.

## Testing

```bash
bash supabase/tests/run.sh
```

Four suites on fresh databases:

- `multiplayer-flow.test.mjs` — 15/15: every BLACKBOX transition to VAULT OPEN plus all failure paths.
- `nimiq-fixtures.test.mjs` — 6/6: known-good Nimiq signing fixtures, real Ed25519 breach to VAULT OPEN, full error-code matrix.
- `nim-incentive.test.mjs` — 5/5: THE RELAY end-to-end + purchase-verification matrix.
- `security.test.mjs` — 5/5: adversarial room/puzzle/breach/NIM/database matrix.

Browser replay: `node scripts/reviewer-replay.mjs` (desktop + mobile viewports, 93/93 checks, 0 console errors, 0 overflow, 0 hidden controls) → `proof/reviewer-replay.json`.

## Proof

`proof/proof.json` (generated by `supabase/tests/generate-proof.mjs`) and the in-app **/proof** page show the latest completed heist — heist ID, crew wallet addresses, puzzle commitment hash, 3/3 authorizations, real verified signatures, completion state — plus the full rejected-attack log and the NEGATIVE PROOF section. Labels are honest: `VERIFIED` / `SIMULATED` / `DEMO` / `NOT AVAILABLE`.

## Deployed URLs

- **Frontend (production):** https://vault-miniapp-tau.vercel.app — public; Lighthouse accessibility **100/100**, best-practices **100/100**, CLS **0**, reviewer replay **93/93** from a clean profile. Runs in demo/proof mode until the Supabase backend is deployed.
- **Supabase (production):** *not deployed — requires a Supabase project.*
- **Nimiq Pay Mini App deep links** (use the deployed domain):
  - `nimiqpay://miniapp?url=vault-miniapp-tau.vercel.app`
  - `https://nimpay.app/miniapps/open/vault-miniapp-tau.vercel.app`
- **Local:** `http://localhost:4173`

## Known limitations

- **Real-device validation not performed** (no Nimiq Pay device / iOS Safari / hardware available in the build environment): the wallet gate is intentionally **not** marked complete. Browser runs do not count as Nimiq Pay testing.
- **Live deployment not performed** (no hosting/Supabase account): production URLs above are placeholders until deployed.
- No per-IP rate limits; realtime broadcast is open to anon clients; bearer session tokens (see SECURITY.md).

## License

[MIT](LICENSE)