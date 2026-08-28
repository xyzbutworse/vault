# VAULT — Nimiq Proof & Authorization Model

This document specifies the exact security and proof model for the wallet
identity and final breach authorization, how each property is enforced, and
exactly what has been verified and what still needs a real device.

## 1. Wallet connection (identity)

- Inside Nimiq Pay, the Mini App SDK (`@nimiq/mini-app-sdk@0.1.0`) polls for the
  injected `window.nimiq` provider (`init({ timeout })`). The provider is only
  used when injected by the Nimiq Pay WebView.
- `listAccounts()` returns the user-friendly addresses. The first account is
  bound to the player's server-side session: it is stored in
  `vault_players.wallet` by `vault_create_room` / `vault_join_room`.
- **The client cannot bind a different account later.** The breach backend
  re-derives the address from the signing public key and compares it to the
  stored wallet (`PublicKey.toAddress().toUserFriendlyAddress() === wallet`),
  so the account that signs the breach must be the account that joined.
- Display: the crew UI shows a shortened address (`shortAddress`, head 6 /
  tail 4 of the compact form). The full address stays server-side.

### Failure handling (typed `WalletError`)

| Condition | Detection | Result |
|---|---|---|
| Permission denied | `listAccounts` resolves `{ error }` or rejects with a denied message | `PERMISSION_DENIED` |
| Unsupported environment | no provider injected | `UNSUPPORTED_ENVIRONMENT` (mode stays `browser-demo`) |
| User cancels | request errors/resolves with cancel | `CANCELLED` |
| Wallet disconnected | SDK `disconnect` event, or provider call errors | `DISCONNECTED`, topbar flips to "Disconnected" |
| Wallet changed | SDK caches accounts; authoritative check is server-side | Server returns `WRONG_SIGNER`; `refreshAccount()` re-reads |
| No account | `listAccounts` returns `[]` | `NO_ACCOUNT` |

### Browser demo mode

- Without a provider the app is **DEMO** (topbar pill + a breach-screen notice:
  "DEMO MODE — authorizations here are simulated, not real wallet proofs").
- `sign()` **throws** in demo mode. It never fabricates a signature. The only
  simulated path is `demoSign()`, explicitly marked `{ mock: true, demo: true }`,
  used exclusively by the local solo engine and never sent to the backend.
- A browser-demo client cannot create/join a Supabase room (wallet required)
  and cannot authorize a breach (the Edge Function cryptographically rejects
  any non-Nimiq proof).

## 2. Canonical breach manifest

At breach entry (the final switch press), the server mints **one** manifest and
stores it verbatim on the room:

```
VAULT BREACH v1
Room: ABCDEF            <- short room code
RoomId: <uuid>          <- canonical room id
Heist: BLACKBOX        <- heist id/version
Crew: <addr1>|<addr2>|<addr3>   <- crew wallet addresses, join order
Stage: 3                <- current stage
Puzzle: <sha256 hex>    <- puzzle completion commitment
Strikes: 0              <- strike count
Nonce: <uuid>           <- per-breach nonce
Issued: 1787900000000   <- issued timestamp (unix ms)
Expires: 1787900030000  <- expiry timestamp (unix ms, issued + 30s)
```

- The puzzle commitment is `sha256` of the canonical JSON serialization of the
  issued puzzle, computed at room creation and stored in `vault_rooms.puzzle_hash`.
- The `manifest_id` the client echoes is `sha256(manifest_text)`.
- **Clients never construct or modify the manifest.** `vault_get_manifest`
  returns the exact `canonical` text + `manifestId` + a server-authored
  `summary`; the wallet signs `canonical` verbatim.

## 3. Signature scheme

Nimiq message signing (produced by Nimiq Pay's native signer and by the
`@nimiq/core` library):

```
signature = Ed25519_sign( privateKey, sha256( "\x16Nimiq Signed Message:\n"
                                              + message.length
                                              + message ) )
```

The Edge Function verifies over the **stored canonical text** it reloaded —
never over anything the client sent as a message.

## 4. Breach authorization pipeline (server-authoritative)

The client submits only `{ roomCode, playerToken, publicKey, signature, manifestId }`.

1. **Reload manifest** — room + `manifest_text` + `manifest_hash` read with the
   service role; nothing client-supplied is trusted as the signed payload.
2. **Expiry** — `BREACH_EXPIRED` if the breach deadline passed,
   `MANIFEST_EXPIRED` if the manifest's `Expires` timestamp passed.
3. **State** — `ROOM_NOT_READY` unless the room is exactly in `breach`.
4. **Alteration** — `MANIFEST_MISMATCH` unless `manifestId` equals the stored hash.
5. **Membership** — the token resolves to a crew member of this room
   (`INVALID_SESSION` otherwise).
6. **Signer binding** — the public key must derive to the player's stored
   wallet (`WRONG_SIGNER` otherwise).
7. **Cryptographic verification** — the signature must verify over the stored
   canonical text with the exact Nimiq scheme (`INVALID_SIGNATURE` otherwise).
8. **Replay / duplicate** — once a player has authorized, any further attempt
   returns `ALREADY_AUTHORIZED`; a signature from any other manifest or room
   fails step 7 (different nonce → different message → no verify).
9. **Atomic record** — `vault_record_breach` (service-role only, row-locked)
   marks the player authorized and counts; the vault transitions to `opened`
   only when all three crew members hold valid authorizations.

No client-side signature verification exists; the client trusts the server's
structured response.

## 5. Structured error codes

| Code | HTTP | Meaning |
|---|---|---|
| `INVALID_SIGNATURE` | 400 | signature does not verify over the stored manifest |
| `WRONG_SIGNER` | 400 | public key does not derive to the crew member's wallet |
| `MANIFEST_MISMATCH` | 400 | client manifest id ≠ stored manifest hash |
| `MANIFEST_EXPIRED` | 410 | the manifest's Expires timestamp has passed |
| `BREACH_EXPIRED` | 410 | the room's breach deadline has passed |
| `ALREADY_AUTHORIZED` | 409 | this crew member already authorized (benign on retry) |
| `ROOM_NOT_READY` | 409 | room not in an authorizable breach state |
| `INVALID_SESSION` | 401 | player token does not resolve to a crew member |
| `ROOM_NOT_FOUND` | 404 | unknown room code |
| `MISSING_PROOF` | 400 | request body incomplete |

SQL raises use custom SQLSTATE `V0001..V0006`, mapped by the Edge Function to
the codes above.

## 6. Test coverage and verification status

### Mechanically verified locally (automated, reproducible)

- `supabase/tests/run.sh` runs two suites against a real PostgreSQL 16 with
  migrations `0001` + `0002` + `0003` applied:
  - `multiplayer-flow.test.mjs` — 15 scenarios: full game to `VAULT OPEN`,
    clue secrecy, wrong code / wrong switch / duplicate switch, unauthorized
    players, expired rooms, invalid sessions, repeated RPCs, reconnect, room
    full, presence, RLS/grants lockdown, expiry sweep.
  - `nimiq-fixtures.test.mjs` — 6 scenarios with **known-good deterministic
    Nimiq fixtures** (`fixtures/nimiq-signing-fixtures.json`): fixture
    self-consistency + reproducibility, the full verification matrix
    (tamper/wrong-key/malformed), a complete breach to `VAULT OPEN` using real
    Ed25519 signatures over the server-generated manifest, every structured
    error code, puzzle-commitment stability, and `manifestId == sha256(canonical)`.
- The Edge Function's verification functions are mirrored byte-for-byte in the
  test suite (documented above) and the Edge Function itself passes
  `deno check`.
- Status: **both suites green (15/15 + 6/6), repeatedly, on fresh databases.**

### Verified using real Nimiq Pay

- **None yet.** No real-device signature has been produced or verified
  end-to-end. The wallet gate is therefore **NOT complete**.

### Still requiring real-device validation

- `listAccounts()` account prompt and `sign()` confirmation dialog inside the
  Nimiq Pay WebView on iPhone/Android.
- That the live wallet signs the exact canonical text with the documented
  prefix scheme, and that the Edge Function accepts the real output
  (address binding + `INVALID_SIGNATURE`/`WRONG_SIGNER` on real devices).
- WebView behavior for `navigator.share`, keyboard/safe-area, and cold-start
  provider injection timing.

**Never mark the wallet gate complete until an actual Nimiq Pay signature is
produced and verified end-to-end.**