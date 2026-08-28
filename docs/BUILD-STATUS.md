# VAULT — Build Status (FORGE 1.0)

Status of every subsystem, mechanically verified on 2026-08-27.

Legend: **WORKING** = verified by running it · **PARTIAL** = correct by construction / verified in isolation, not end-to-end · **MISSING** = does not exist yet · **BLOCKED** = cannot work without an external step or device.

---

## WORKING (verified by execution)

### Browser app shell
- `index.html` + `styles.css` + all ES modules serve over a plain static server (HTTP 200 for every asset). No build step needed.
- App boots without errors and renders the home screen in browser-demo mode.
- UI navigation works through the real event wiring: home → **Run solo demo** → stage 1 renders (fragment tiles, keypad, stage/strike bar, timer).
- Keypad entry renders live in the code display, and submitting a wrong 6-digit code shows the toast "Wrong code. Security noticed." and renders 1 active strike. (Node DOM-shim interaction test against `js/app.js`.)

### Solo demo game loop (`js/local-engine.js`)
Full state machine verified by driving the engine in Node:
- create (lobby) → add bots → start (stage1) → wrong code adds a strike → correct code (stage2) → correct-role human + bot switch presses → breach → mock authorize → **opened**.
- 3 wrong codes → **failed**.
- Leaving the game now clears bot timers (`destroy()`), so the UI no longer jumps back into a running demo (fixed; was a real bug).

### Supabase backend (`supabase/migrations/0001_init.sql`, mirrored in `supabase/schema.sql`) — on real PostgreSQL 16
Server-authoritative multiplayer engine, verified with a **deterministic three-player integration test** (`supabase/tests/multiplayer-flow.test.mjs`, runner `supabase/tests/run.sh`). 6 consecutive full-suite runs: **15/15 scenarios green**, ending in **VAULT OPEN**.

- Full 3-device happy path via the real RPCs: create → join ×2 → unique roles (CIPHER/SWITCH/GHOST) → distinct clue fragments → start → wrong-code strike → correct code → wrong-role strike → correct 4-press switch sequence → breach → three authorizations → **opened**.
- Presence: `last_seen_at` heartbeats (`vault_ping`) surface `present` flags; away players are marked offline.
- Reconnect/resume: a fresh client with the stored session token restores role, fragment, strikes and stage; re-joining with the same wallet resumes the same player (`resumed:true`, no duplicate row).
- Room expiry: lazy + sweep (`vault_expire_stale_rooms`) — stale lobby, stalled heists and expired breach windows all converge on status `expired` (distinct from `failed`).
- Idempotency: repeated `start` / `submit_code` / `press_symbol` never double-apply; re-authorizing an already-authorized player never double-counts and the vault opens exactly once.
- Negative paths all raise the intended errors: invalid/cross-room session tokens, non-host start, room full, join-after-start, expired room, breach-window timeout.
- RLS/grants verified: anon/authenticated can execute only the client RPCs; `vault_record_breach` is service-role only; no direct table access for anon; base tables revoked.
- Fixed a latent role-assignment bug: the `LIMIT 1` role pick depended on the planner's join order (Merge Anti-Join could hand GHOST to the second player on small tables). Now ordered canonically via `array_position` and atomic `INSERT…SELECT`.

### Submission freeze (deployment + docs)
**Frontend deployed live**: https://vault-miniapp-tau.vercel.app — public, Lighthouse accessibility **100/100**, best-practices **100/100**, CLS **0**, TBT **0ms**, security headers (HSTS, nosniff, referrer-policy, permissions-policy), reviewer replay **93/93** from a clean profile against the live URL.

- **Mini App config**: `nimiq-miniapp.json` + the current official deep-link formats (`nimiqpay://miniapp?url=…` and `https://nimpay.app/miniapps/open/…`).
- **Deployables prepared**: `supabase/config.toml`, `vercel.json`, `.env.example`, CORS configurable per Edge Function via `ALLOWED_ORIGIN` (default `*`).
- **Repo sanitized + committed** (`cbe6d67`, 63 files): LICENSE (MIT), SECURITY.md, production README, `docs/ARCHITECTURE.md` (diagram), `docs/FORGE-FINAL.md` (rubric audit), `docs/DEMO-SCRIPT.md` (60s script), `docs/SUBMISSION.md` (pitches/rubric/launch). No secrets; the service-role key is never committed.
- **Still blocked** (external): Supabase backend deployment (no project) and real Nimiq Pay device testing (no device). The deployed frontend therefore runs in demo/proof mode. Final decision in `docs/FORGE-FINAL.md` → **SHIP STATUS: BLOCKED** with exactly two remaining external blockers.

### Reviewer replay & resilience (judge environment)
Clean replay from a fresh profile across **desktop Chrome (real)** and **mobile viewports 375×667 / 360×800 (emulated)** — full flow to VAULT OPEN, MISSION FAILED, RELAY, and /proof — with assertions at every step: **0 console exceptions, 0 horizontal overflow, 0 hidden/clipped controls** (93/93 checks green; `scripts/reviewer-replay.mjs` → `proof/reviewer-replay.json`).

- **Fixed blockers found by the replay**: `navigator.vibrate` console error when called without transient activation (now gated on `userActivation.isActive`, graceful); missing favicon 404 (inline SVG); a stale click in the harness.
- **Added**: ErrorBoundary (global `error`/`unhandledrejection` + a recoverable overlay), structured logging (`js/log.js`), safe analytics (`js/events.js` — token/signature/secret keys and long blobs are dropped), `health.json` + `version.json`, environment validation (config notice, Nimiq treasury format check), version/commit identifier shown on /proof.
- **No secrets logged**: tokens, signatures and wallet secrets are never logged or sent to analytics; /proof shows only public data.
- **Honest status**: iOS Safari, the Nimiq Pay Mini App WebView and real Android/iPhone are **NOT AVAILABLE** here. Per `docs/REVIEWER-REPLAY.md`, browser simulation does not count as Nimiq Pay testing.

### Hostile-reviewer pass, /proof, FORGE gate report
Adversarial matrix across ROOM / PUZZLES / BREACH / NIM / DATABASE — all attacks rejected (see `docs/FORGE-GATE-REPORT.md` and the live `proof/proof.json`).

- **Fixed in this pass**: NIM duplicate entitlement is wallet-scoped (a different wallet re-using a hash is never entitled); canceled/never-mined payments are abandoned as `rejected (NOT_FOUND)` after the validity window; `vault_record_purchase` resolves `pending` → verified/rejected without overwriting terminal records.
- **Concurrency proven safe**: concurrent submits, duplicate authorizations and the third-signature race are row-locked and tested (open exactly once).
- **/proof page** (home → Reviewer proof): honest labels (`VERIFIED` / `SIMULATED` / `DEMO` / `NOT AVAILABLE`), latest completed heist (heist ID, crew wallet addresses, puzzle commitment hash, 3/3 authorizations, verified signatures, completion state, clear time), NIM status, the full attack log, and a **NEGATIVE PROOF** section (INVALID SIGNATURE → REJECTED, WRONG SWITCH → STRIKE, REPLAY → REJECTED, EXPIRED MANIFEST → REJECTED). No secrets included.
- **Proof generator**: `supabase/tests/generate-proof.mjs` runs a real heist with real Ed25519 signatures against local Postgres, executes every attack, FAILS on any unexpected success, and writes `proof/proof.json` (wired into `run.sh`).
- **Tests**: new `security.test.mjs` (5 scenarios) — total now 15+6+5+5 across four suites, all green on fresh databases.

### Visual / motion / sound / interaction polish
Cinematic spy/heist presentation on a black–graphite–gunmetal foundation, restrained warm-white text, minimal signal-green accent lighting (no neon gradient soup).

- **Motion system**: GPU-cheap transform/opacity animations only. Screen-enter transitions on stage change, staggered role-reveal cards, strike flash + dot pop, armed/cleared/wrong node feedback, breach-countdown urgency (red pulse <10s), authorization rows lighting up, a choreographed **VAULT OPEN** sequence (expanding rings → doors sliding apart → core bloom → title slam → stats/badges/actions fade up), and a dimmed-red **MISSION FAILED** wash. `prefers-reduced-motion` disables all animation.
- **Audio**: original, synthesized UI sounds (`scripts/generate-sounds.mjs` → `assets/sounds/*.wav`, ~176 KB total, no samples/licenses) for join, role reveal, correct, strike, breach countdown, authorization, vault opening, and failure. `js/sound.js` is autoplay-safe (AudioContext unlocked on first gesture), lazy, gracefully silent on suspended contexts/silent switch, with a persisted mute toggle in the topbar.
- **Haptics**: `js/haptics.js` uses `navigator.vibrate` where genuinely available (Android WebView); iOS degrades to no-op. Restrained patterns on key events.
- **Interaction fixes**: keypad entry no longer resets during 2s room polling (hoisted entry state); immediate first paint (boot no longer blocks on the CDN SDK import); Supabase refresh only re-renders on real state change (less churn).
- **States**: offline/reconnecting banner, loading skeletons (boot + breach manifest), connection-loss awareness via engine status.
- **Responsive/safe-area**: Dynamic Island/notch + Android cutout insets, bottom-nav safety, 320px resilience tweaks, larger touch targets on large devices, AA contrast for muted text, no external fonts.
- **Performance**: Lighthouse (Chrome headless): performance 89, accessibility 100, best-practices 96, CLS 0, TBT 0ms. Removed render/network overhead: no fonts, lazy sounds, change-detection polling, GPU-only animations.
- **Real-browser verification**: full BLACKBOX demo driven to **VAULT OPEN** in headless Chrome (parsed the three clues → submitted code → grid → breach → authorize → OPEN sequence) and a 3-strike **MISSION FAILED** sequence, with the keypad/strike/sequence classes asserted in the live DOM.

### NIM incentive layer (`supabase/migrations/0004_nim_incentive.sql`, `supabase/functions/verify-key-purchase`)
Competition-safe Heist Keys. THE BLACKBOX stays free; **THE RELAY** (a real second heist) is unlocked by a NIM purchase verified on-chain.

- **THE RELAY**: a distinct, compact heist — stage 1 is a relay-chain ordering puzzle (each beacon's OUTPUT feeds the next beacon's INPUT; submit the beacon order, rotations accepted) and stage 2 is a pairwise handshake (sender + receiver both press each step; wrong/duplicate presses strike). Deterministic, seeded like BLACKBOX. Full flow verified: entitlement gate → create → briefing → chain → handshake → breach → **opened**.
- **Purchase flow**: `provider.sendBasicTransactionWithData({ data: 'VAULT:KEY:RELAY:<wallet>' })` → returns tx hash → `verify-key-purchase` Edge Function reloads the tx from the chain and checks recipient (`WRONG_RECIPIENT`), sender (`WRONG_SENDER`), value (`UNDERPAYMENT`), and decoded payload (`WRONG_PAYLOAD`); pending/not-found stays `pending` (covers canceled payments); confirmed+valid → `verified` entitlement.
- **Idempotent by `tx_hash`** (unique); duplicate submissions return the existing record, never double-issue. Entitlement enforced in `vault_create_room('RELAY')` (`V0008`).
- **Stored**: transaction hash, wallet, amount (Lunas), pack, payload, status, reject reason, created/confirmed timestamps.
- **Crew reward**: free cosmetic "crew clear" ledger recorded when a vault opens (no value, no wagering). Result screen shows `CREW CLEAR × n`.
- **No gambling structure**: one-way purchase price to treasury; no pots, no payouts tied to outcomes; the free game is unchanged. See `docs/NIM-INCENTIVE.md`.
- **Tests**: `nim-incentive.test.mjs` — purchase verification matrix (verified/underpay/wrong recipient/wrong sender/wrong payload/pending/not-found), idempotency, entitlement gate, full RELAY flow to VAULT OPEN, duplicate relay press, crew-clear ledger, deterministic RELAY puzzle. All three suites green on repeated fresh databases.

### THE BLACKBOX heist (`supabase/migrations/0003_blackbox.sql`)
One complete, deterministic 3–6 minute heist, understandable by watching ten seconds of play.

- **STAGE 0 BRIEFING**: room locks at 3; `start` → `briefing` (crew reveal + one-sentence objective + 3s countdown) → `begin` → `stage1` (idempotent). Presence gate: a stale crew member blocks start.
- **STAGE 1 ACCESS CODE**: three non-replaceable clue pieces that must be combined by communication — GHOST holds intercepted fragment digits (A/B/C), SWITCH holds the routing map (letter→slot), CIPHER holds the decryption key (cold slot = hot slot + offset, mod 10). All three are required to reconstruct the code; the test literally reassembles the code from the three clues. Wrong submission → strike.
- **STAGE 2 SECURITY GRID**: a deterministic 6-step cross-device sequence. Each role owns two nodes and a tool (DECRYPT / REROUTE / CALIBRATE); the shared grid visibly arms the next node and clears completed ones. Server validates every press; wrong-role press → strike.
- **STAGE 3 BREACH**: 30s window, canonical manifest (0002), 1/3 → 2/3 → 3/3 AUTHORIZED, vault opens the instant the third valid signature lands.
- **Deterministic seeded puzzles**: `vault_new_puzzle(room_id)` uses a hash-based PRNG (`vault_rand`/`vault_rand_int`) so the server can reconstruct any room's puzzle from its id (asserted in tests).
- **Explicit failure reasons**: `strikes` (security triggered), `breach_timeout`, `stale`, `crew_disconnected` (start gate + mid-game 90s presence). Result screens show MISSION FAILED + the exact reason, with instant replay.
- **Result screen**: completion time, strikes, crew addresses, heist ID (`BLACKBOX`), and a **Nimiq-verified badge only when the room was actually opened through verified signatures** (Supabase path); the local demo shows a DEMO badge instead.
- **Tests**: `multiplayer-flow.test.mjs` rewritten for the BLACKBOX flow — 15 scenarios covering every transition (`lobby→briefing→stage1→stage2→breach→opened` plus all failure paths). Repeated fresh-DB runs: **15/15 + 6/6 green**.

### Breach manifest & wallet authorization (`supabase/migrations/0002_breach_manifest.sql`, `supabase/functions/verify-breach/index.ts`)
Server-minted canonical breach manifest + Nimiq-native authorization. See `docs/NIMIQ-PROOF.md` for the exact proof model.

- **Canonical manifest**: one manifest per breach, stored verbatim (room id, heist id/version, ordered crew wallet addresses, stage, puzzle commitment `sha256(puzzle json)`, strikes, nonce, issued/expiry timestamps). Clients sign the exact stored text; they never construct or modify it.
- **Puzzle commitment** pinned at room creation (`vault_rooms.puzzle_hash`).
- **Authorization pipeline** (Edge Function): reloads the stored manifest, rejects expired (`BREACH_EXPIRED`/`MANIFEST_EXPIRED`), rejects altered ids (`MANIFEST_MISMATCH`), resolves the crew member by token, binds the signing public key to the player's wallet (`WRONG_SIGNER`), cryptographically verifies the signature over the stored text (`INVALID_SIGNATURE`), rejects duplicates (`ALREADY_AUTHORIZED`), and records atomically via the service-role-only `vault_record_breach` — the vault opens only on the third valid authorization.
- **Structured error codes** returned as `{ error: { code, message } }`: `INVALID_SIGNATURE`, `WRONG_SIGNER`, `MANIFEST_MISMATCH`, `MANIFEST_EXPIRED`, `BREACH_EXPIRED`, `ALREADY_AUTHORIZED`, `ROOM_NOT_READY`, `INVALID_SESSION`, `ROOM_NOT_FOUND`, `MISSING_PROOF` (SQL raises use custom SQLSTATE `V0001..V0006`).
- **Client**: `sign()` requires a real Nimiq Pay provider and never fabricates; demo mode is explicit (`demoSign` labeled `mock:true`, DEMO badges in the UI, never sent to the backend). Wallet errors are typed (`PERMISSION_DENIED`, `UNSUPPORTED_ENVIRONMENT`, `NO_ACCOUNT`, `CANCELLED`, `DISCONNECTED`, `WALLET_CHANGED`) with friendly copy. Crew UI shows shortened addresses.
- **Tests**: `nimiq-fixtures.test.mjs` — 6 scenarios with known-good deterministic Nimiq signing fixtures (committed JSON), a complete breach to `VAULT OPEN` with real Ed25519 signatures, the full verification matrix, and every error code. Both suites green repeatedly on fresh databases.

### Breach-verification Edge Function (`supabase/functions/verify-breach/index.ts`)
- Typechecks cleanly under Deno 2.9.6.
- Signature logic validated against `@nimiq/core@2.20.0`: a signature produced exactly the way Nimiq Pay signs (`SHA-256("\x16Nimiq Signed Message:\n" + len + message)`) verifies; a tampered message, a wrong public key, and a malformed signature are all rejected. No fake success is possible through this function — a browser-demo "mock" signature also fails verification.
- **Wallet binding**: the signing public key must derive to the wallet address the crew member shared at join (`PublicKey.toAddress().toUserFriendlyAddress() === player.wallet`), so a client cannot authorize the breach with a key it controls but never revealed. Validated empirically for accept/wrong-wallet/other-key/mock cases.
- **Wallet gate is NOT complete**: no real Nimiq Pay signature has been produced and verified end-to-end. Requires real-device validation (see `docs/NIMIQ-PROOF.md` §6).

### SDK / wallet integration surface (`js/nimiq.js`)
- `@nimiq/mini-app-sdk@0.1.0` is real, resolves on esm.sh, and exports exactly what the code uses: `init({ timeout })`, `provider.listAccounts()`, `provider.sign(message)` → `{ publicKey, signature }` (hex), `isConsensusEstablished()`, `getBlockNumber()`. `@supabase/supabase-js@2` also resolves on esm.sh.

---

## PARTIAL (correct by construction, not proven end-to-end)

| Area | State |
|---|---|
| Real Nimiq Pay interaction | Code path matches the official SDK, but `listAccounts()` / `sign()` have **not** been executed on a physical Nimiq Pay device. |
| Real 3-device multiplayer | Server logic verified on Postgres, but no three-device client+Supabase+Realtime run has happened. Realtime broadcast must be enabled on the Supabase project (not yet configured). |
| Edge Function ↔ real wallet signature | Verified against `@nimiq/core` and Nimiq's documented prefix scheme, not against actual Mini App SDK output on a device. |
| Vercel deployment | `vercel.json` present; nothing deployed. |
| Solo demo | Works, but stage-2 requires the human to press their own switch (bots only fill bot roles) — correct game design, but a judge doing a quick solo pass may stall if they don't realize they must press their symbol. |
| Local "join" (`joinMock`) | Ignoring the entered room code and always building a fresh room — acceptable demo behavior, not real. |

---

## MISSING

- **No automated tests at all** (no package.json, no test runner, no SQL/RPC tests, no unit tests). The verification for this report was done with ad-hoc scripts.
- **No Supabase project / config values.** `config.js` has empty `supabaseUrl`, `supabasePublishableKey`, `verifyBreachFunctionUrl`. Real multiplayer is impossible until these are filled.
- **No deployment automation** for the Edge Function or schema, and no documentation of the Realtime broadcast toggle.
- **No Nimiq Pay device checklist** (test script, expected prompts, replay steps).
- **No rate / abuse limits**, **no room TTL cleanup**, **no per-device anti-abuse** (noted as hardening; fine for a judge demo).
- **`crewIntel` is local-only**: the "crew transmitted intel" strip renders in the solo demo but is not part of the Supabase view — remote players never see transmitted intel. Cosmetic gap, not blocking.

---

## BLOCKED

- **Three-device real multiplayer demo**: blocked until (a) a Supabase project exists with the schema + Realtime, (b) the Edge Function is deployed, (c) `config.js` is filled, and (d) three Nimiq Pay devices are available. Cannot be completed or verified from this repository alone.
- **Real wallet end-to-end**: blocked on a physical Nimiq Pay device (iPhone/Android).
- These two are the difference between "server logic works" and "the FORGE demo works".

---

## FORGE 1.0 release gates

From `docs/FORGE-1.0.md`. Status as of this audit:

1. **Test inside Nimiq Pay WebView on real iPhone and Android** — NOT DONE (no device available).
2. **Bottom safe-area and keyboard behavior** — CSS uses `env(safe-area-inset-*)`; not device-tested.
3. **Three physical devices complete the same room** — NOT DONE (backend proven on Postgres; client+realtime unproven).
4. **Signature verification confirmed against Mini App SDK output** — PARTIAL. Verified against `@nimiq/core` + documented prefix via known-good fixtures; **needs a real `sign()` capture** — the wallet gate is explicitly NOT complete.
5. **Clean browser/device replay** — Browser replay works locally; device replay not proven.
6. **Public repo and deployment have no security warnings** — PARTIAL. Wallet↔signing-key binding enforced, grants/RLS locked down and tested, canonical-manifest backend hardened. Remaining: Edge Function CORS is `*`, realtime anon broadcast is open, no rate limits.

---

## Changed files (this pass)

| File | Change |
|---|---|
| `supabase/migrations/0002_breach_manifest.sql` | **New**: puzzle commitment, canonical manifest storage, `vault_get_manifest`, hardened `vault_record_breach` with structured error codes |
| `supabase/functions/verify-breach/index.ts` | Rewritten: reloads canonical manifest, checks expiry/state/alteration, signer binding, signature verification, error-code mapping |
| `js/nimiq.js` | Rewritten: safe detection, typed `WalletError`s, real-`sign`-only, explicit `demoSign`, `shortAddress` |
| `js/app.js` | Manifest summary in breach view, DEMO labels, shortened addresses, error-code UX, new authorize flow |
| `js/supabase-engine.js` | `fetchManifest()`, authorize by `manifestId`, `ALREADY_AUTHORIZED` benign retry |
| `js/local-engine.js` | Simulated authorizations labeled `demo` |
| `styles.css` | `.manifest-summary`, `.auth-wallet` |
| `supabase/tests/` | `nimiq-fixtures.test.mjs` (known-good fixture suite), `generate-fixtures.mjs`, `fixtures/nimiq-signing-fixtures.json`, `@nimiq/core` dep, `run.sh` runs both suites |
| `docs/NIMIQ-PROOF.md` | **New**: exact security & proof model, error codes, verification status |
| `supabase/migrations/0004_nim_incentive.sql` | **New**: `vault_purchases` + `vault_crew_clears`, `vault_has_key`, idempotent `vault_record_purchase`, heist-aware `vault_create_room`/`vault_new_puzzle`/`vault_get_view`/`vault_action` (THE RELAY), entitlement gate |
| `supabase/functions/verify-key-purchase/index.ts` | **New Edge Function**: on-chain payment verification, idempotent entitlements, structured rejections |
| `supabase/schema.sql` | Regenerated as 0001+0002+0003+0004 |
| `supabase/tests/` | `nim-incentive.test.mjs`, `run.sh` runs all three suites |
| `js/nimiq.js` | `buyHeistKey` returns tx hash + builds `VAULT:KEY:PACK:id` payload |
| `js/supabase-engine.js` | heist-aware `create`, `hasKey`, `verifyKeyPurchase` |
| `js/local-engine.js` | THE RELAY demo (seeded, handshakes) |
| `js/app.js` | home heist selection, purchase flow, RELAY stage views, crew-clear stamp |
| `styles.css` | RELAY views, heist card, crew-clear |
| `docs/NIM-INCENTIVE.md`, `README.md`, `config.js`/`config.example.js` | Documented the NIM model + config |
| `scripts/generate-sounds.mjs`, `assets/sounds/*.wav` | **New**: original synthesized UI sounds (join/reveal/correct/strike/countdown/auth/open/fail) |
| `js/sound.js`, `js/haptics.js` | **New**: autoplay-safe sound engine + graceful haptics |
| `js/app.js`, `js/supabase-engine.js`, `styles.css`, `index.html` | Motion/sequence system, VAULT OPEN centerpiece, connection/offline states, skeletons, safe-area/320px/large-device, reduced-motion, immediate first paint, change-detection polling, keypad persistence |
| `supabase/functions/verify-key-purchase/index.ts` | Wallet-scoped entitlement on duplicates; canceled-tx TTL → NOT_FOUND |
| `supabase/migrations/0004_nim_incentive.sql` | `vault_record_purchase` pending→verified/rejected upsert (terminal never overwritten) |
| `supabase/tests/security.test.mjs` | **New**: adversarial ROOM/PUZZLES/BREACH/NIM/DATABASE matrix |
| `supabase/tests/generate-proof.mjs`, `proof/proof.json` | **New**: live verified heist + rejected-attack capture → reviewer proof |
| `js/app.js` (proof route), `styles.css`, `docs/FORGE-GATE-REPORT.md` | `/proof` reviewer page, honest labels, NEGATIVE PROOF, gate report |
| `js/log.js`, `js/events.js` | **New**: structured logger + sanitized analytics (no secrets) |
| `js/app.js`, `index.html` | ErrorBoundary, environment validation, version/commit identifier |
| `js/haptics.js` | Gate `navigator.vibrate` on transient user activation (no console error) |
| `health.json`, `version.json` | **New**: health + version/commit endpoints |
| `scripts/reviewer-replay.mjs`, `proof/reviewer-replay.json` | **New**: clean replay harness + results (desktop + mobile viewports, 93/93) |
| `docs/REVIEWER-REPLAY.md` | **New**: honest replay report (Nimiq Pay WebView NOT AVAILABLE) |
| `docs/BUILD-STATUS.md`, `README.md` | Updated |

Earlier fixes carried forward: `authorization`→`auth_data`, lazy breach expiry, planner-safe atomic role pick, `LocalEngine.destroy()`.

---

## Prioritized implementation checklist (by actual repo state)

**P0 — makes the three-device demo possible**
1. Create Supabase project; run all four migrations; **enable Realtime** for the project.
2. Deploy `supabase/functions/verify-breach` **and `supabase/functions/verify-key-purchase`** (set `VAULT_TREASURY_ADDRESS`); confirm service-role secrets are injected.
3. Fill `config.js`: `supabaseUrl`, `supabasePublishableKey`, `verifyBreachFunctionUrl`, `verifyKeyFunctionUrl`, `treasuryAddress`, `relayKeyNim`.
4. **Real-device validation**: three physical Nimiq Pay devices for the full heist AND a live NIM key purchase verified on-chain. This is the remaining wallet gate.
5. Clipboard/share fallback for the WebView; `crypto.randomUUID` fallback for non-secure LAN testing.

**P1 — closes remaining gaps**
6. Port `crewIntel` into the Supabase view for parity with the solo demo.
7. Consider a server-side witness of the manifest hash in `vault_get_view` so the breach screen can show the manifest id before the user signs.

**P2 — production hardening (after the demo is green)**
8. Bind realtime broadcast to room membership; tighten Edge Function CORS away from `*`.
9. Per-device / per-IP rate limits on `vault_action`, `vault_get_manifest`, `verify-key-purchase` and the public RPC lookups.
10. Scheduled cleanup job for stale rows (`vault_expire_stale_rooms` exists) and stale `pending` purchases.
11. Heist Key price/treasury governance, and a `VAULT/RELAY` pack admin UI.