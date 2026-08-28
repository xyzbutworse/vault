# VAULT — FORGE Gate Report

Status of the FORGE 1.0 gates after the hostile-reviewer pass. Every claim is
backed by an automated run (`bash supabase/tests/run.sh`) and the generated
reviewer proof (`proof/proof.json`, served at `/proof`).

Labels used throughout: **LIVE** (real deployed service), **VERIFIED** (real
Postgres + real Ed25519 verification, reproducible), **SIMULATED** (mock
chain/device path), **DEMO** (solo demo, simulated crew), **NOT AVAILABLE**
(cannot be demonstrated in this environment).

---

## Gate 1 — Real multiplayer on three devices

| Aspect | Status | Evidence |
|---|---|---|
| Server-authoritative state machine | **VERIFIED** | `multiplayer-flow.test.mjs` 15/15 — every transition `lobby→briefing→stage1→stage2→breach→opened` plus all failure paths |
| Real-time presence / reconnect / resume | **VERIFIED** | presence heartbeat, reconnect, leave-and-rejoin, expired-room tests |
| Concurrent-safety (row-locked actions, race on third signature, concurrent submits) | **VERIFIED** | `security.test.mjs` PUZZLES/BREACH race cases |
| Three physical devices | **NOT AVAILABLE** | No devices in this environment; backend/client proven locally |

## Gate 2 — Real Nimiq Pay wallet interaction

| Aspect | Status | Evidence |
|---|---|---|
| Mini App SDK surface (`listAccounts`, `sign`, `sendBasicTransactionWithData`) | **VERIFIED** | matched against the published `@nimiq/mini-app-sdk@0.1.0` API |
| Signature scheme (`\x16Nimiq Signed Message:\n` + len + message) | **VERIFIED** | known-good fixtures (`nimiq-fixtures.test.mjs` 6/6), real Ed25519 against `@nimiq/core@2.20.0` |
| Breach authorization end-to-end (canonical manifest → sign → verify → open) | **VERIFIED** | `nimiq-fixtures.test.mjs`, `security.test.mjs`, `generate-proof.mjs` (3/3 real signatures) |
| Live `sign()` output accepted by the Edge Function | **NOT AVAILABLE** | needs a real Nimiq Pay device; wallet gate intentionally **not** marked complete |
| Live NIM purchase verified on-chain | **SIMULATED** | verification logic proven against the live RPC + mock chain; no real transaction sent |

## Gate 3 — Security / adversarial

| Case | Result | Evidence |
|---|---|---|
| Guess room codes / session tokens | **REJECTED** | `security.test.mjs` ROOM |
| Fourth player / cross-room token / role impersonation | **REJECTED** | ROOM |
| Clue/secrets leak in network responses | **REJECTED** | PUZZLES (view responses contain no puzzle internals) |
| Out-of-order stage RPCs / replay / skip / brute-force code | **REJECTED / STRIKE** | PUZZLES |
| Fabricated / altered / old manifest | **REJECTED** | BREACH (`MANIFEST_MISMATCH`) |
| Replay old signature / duplicate authorization | **REJECTED** | BREACH (`INVALID_SIGNATURE` / `ALREADY_AUTHORIZED`) |
| Wrong wallet / non-crew signer | **REJECTED** | BREACH (`WRONG_SIGNER` binding) |
| Authorize before completion / after expiry | **REJECTED** | BREACH (`ROOM_NOT_READY` / `BREACH_EXPIRED`) |
| Race third signature | **VERIFIED SAFE** | opens exactly once |
| Fake frontend purchase / wrong amount / wrong recipient / wrong payload / reused / canceled tx | **REJECTED** | NIM |
| Direct table SELECT/INSERT/UPDATE (RLS + grants) | **DENIED** | DATABASE |

The negative proof is captured live in `proof/proof.json` and shown on `/proof`:

- **INVALID SIGNATURE → REJECTED**
- **WRONG SWITCH → STRIKE**
- **REPLAY → REJECTED**
- **EXPIRED MANIFEST → REJECTED**

## Gate 4 — Fixes from the hostile pass

1. **NIM duplicate-entitlement scope** — a different wallet re-using someone
   else's transaction hash could previously read back a misleading `verified`
   response. Entitlement is now wallet-scoped in `verify-key-purchase`.
2. **Canceled-transaction lifecycle** — a payment that never reaches a block
   stayed `pending` forever. Stale pendings (beyond the ~2h validity window)
   are re-checked once and abandoned as `rejected (NOT_FOUND)`.
3. **Purchase upsert** — `vault_record_purchase` now lets a `pending` resolve
   to `verified`/`rejected` without ever overwriting a terminal record.
4. **Concurrency verified** — concurrent submits, duplicate authorizations and
   the third-signature race are row-locked and tested.

## Gate 5 — Performance & presentation

| Metric | Value |
|---|---|
| Lighthouse performance | **91/100** |
| Lighthouse accessibility | **100/100** |
| Lighthouse best-practices | **96/100** |
| CLS / TBT | **0 / 0 ms** |

VAULT OPEN is a choreographed sequence (expanding rings → doors → core bloom →
title slam); reduced-motion support; original synthesized audio; graceful
haptics; offline/reconnect states; safe-area + 320px + large-device layouts.

## Remaining (NOT AVAILABLE)

- Live Supabase deployment and a real three-device room (needs a Supabase
  project + three Nimiq Pay devices).
- A real NIM Heist Key purchase confirmed on-chain (needs a device + a
  configured treasury).
- These require hardware/accounts outside this environment. Nothing above is
  marked LIVE or fully VERIFIED beyond what the local, reproducible runs prove.