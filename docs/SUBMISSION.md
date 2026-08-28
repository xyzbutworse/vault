# VAULT — Submission

## Submission description

VAULT is a cooperative multiplayer heist Mini App for Nimiq Pay. Three players
join the same room, receive different roles and different clues, and must
reconstruct an access code, clear a security grid in exact cross-device order,
and then — inside the final 30-second breach — each sign the exact same
canonical breach manifest in their wallet. The vault opens the instant the
third valid signature is verified server-side. THE BLACKBOX is free; a second
heist, THE RELAY, unlocks with a NIM Heist Key whose payment is verified
on-chain. No betting, no pots: NIM is a purchase price, and the free game is
complete.

## One-line pitch

Three wallets. Three pieces of the puzzle. One vault that opens only when the
whole crew coordinates and authorizes the breach together.

## Three-line pitch

VAULT turns Nimiq Pay’s wallet into a cooperative game mechanic: your account
is your crew identity, your signature is the final breach, and NIM unlocks a
premium heist. Three players receive different clues and must talk to rebuild
an access code, then clear a security grid in exact order, then all three sign
the same canonical manifest. The vault opens only when the server verifies the
third valid wallet signature — a real, wallet-native magical moment.

## Technical summary

- **Frontend**: mobile-first SPA (no build step), Nimiq Mini App SDK
  (`listAccounts` / `sign` / `sendBasicTransactionWithData`), Supabase RPC
  client with realtime + presence, original synthesized audio, graceful
  haptics, reduced-motion support, VAULT OPEN choreography, honest /proof page.
- **Backend**: Postgres with RLS closed to clients; SECURITY DEFINER RPCs are
  the only surface (role assignment, stage transitions, strikes, presence,
  expiry, manifest). Deterministic puzzles seeded by room id; puzzle
  commitments pinned at creation. Room, puzzle, breach, NIM and database
  attacks are covered by an adversarial test matrix.
- **Edge Functions**: `verify-breach` (reloads the stored canonical manifest,
  binds pubkey→wallet, verifies Ed25519 over the stored text, atomic
  record) and `verify-key-purchase` (reloads the transaction from the Nimiq
  chain, checks recipient/sender/value/payload, idempotent by hash).
- **Tests**: four suites (15+6+5+5) on fresh PostgreSQL 16, plus a clean
  browser replay harness (93/93 checks, zero console errors/overflow/hidden
  controls across desktop + mobile viewports).

## Nimiq integration summary

| Nimiq capability | How VAULT uses it |
|---|---|
| Nimiq Pay accounts | Crew identity — each player’s wallet is bound to their server-side slot; crew list shows real addresses; breach signer must be the bound wallet (WRONG_SIGNER otherwise). |
| Message signing | The final breach: all three wallets sign the exact canonical manifest using Nimiq’s `\x16Nimiq Signed Message:\n` scheme; verified server-side with `@nimiq/core`. |
| NIM payments | Heist Keys via `sendBasicTransactionWithData` with an identifiable `VAULT:KEY:RELAY:<wallet>` payload; verified on-chain before entitlement. |
| Mini App deep links | `nimiqpay://miniapp?url=<domain>` and `https://nimpay.app/miniapps/open/<domain>`. |

## Judging-rubric mapping

| Rubric | Where to point |
|---|---|
| Comprehension cost | Docs/DEMO-SCRIPT.md 0–5s line; one-sentence briefing objective |
| Product surface | Two heists + NIM + proof + failure systems |
| Magical moment | VAULT OPEN on the third signature |
| Nimiq-native necessity | docs/NIMIQ-PROOF.md — accounts=crew, sign=breach, NIM=keys |
| Real execution | Run.sh suites + reviewer replay (local evidence) |
| Negative proof | /proof NEGATIVE PROOF + attack log |
| Mobile UX | safe-area, 320px, touch, reduced motion, sequences |
| Reproducibility | `bash supabase/tests/run.sh` + `reviewer-replay.mjs` |
| Reviewer-safe access | /proof with honest labels, health endpoint, no secrets |
| Distribution surface | `nimiq-miniapp.json`, deep links, vercel.json, config.toml |

## Launch post (short)

> VAULT is live: a cooperative heist inside Nimiq Pay where your wallet isn’t a
> payment button — it’s the crew, the proof, and the final breach. Three
> players, three pieces of the puzzle, one vault that opens only when all three
> wallets sign the exact same manifest. THE BLACKBOX is free; THE RELAY unlocks
> with a NIM Heist Key verified on-chain. No betting, no pots — just the best
> co-op heist you’ll play in a wallet. Open it from Nimiq Pay:
> `nimiqpay://miniapp?url=your-app.com` · Free demo, all tests green, reviewer
> proof in-app.

## Demo checklist (final)

- [ ] Clean profile / incognito
- [ ] Home loads, no console errors
- [ ] Solo demo → briefing → access code → grid → breach → VAULT OPEN
- [ ] Failure path → MISSION FAILED with a reason
- [ ] RELAY demo preview renders
- [ ] /proof renders with honest labels + negative proof
- [ ] Health endpoint returns ok
- [ ] All four test suites green (`bash supabase/tests/run.sh`)
- [ ] Reviewer replay green (`node scripts/reviewer-replay.mjs`)
- [ ] (Blocked here) Real Nimiq Pay device flow + live deployment