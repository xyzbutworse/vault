# VAULT — NIM Incentive Model

## Why NIM is useful here (and not decorative)

VAULT is a free cooperative heist. NIM exists in the product for **one native
purpose: purchasing Heist Keys** that unlock premium heist packs. The base
heist — THE BLACKBOX — is free and complete on its own. NIM is not a gimmick
bolted on top; it is the access-control primitive of the product:

- **THE RELAY** is a genuinely different second heist (a relay-chain ordering
  puzzle and a pairwise handshake coordination stage), not a reskinned button.
  It is small, finishable, and *only* reachable with a verified Heist Key.
- Buying a key is a **real Nimiq payment** executed through the official Mini
  App provider (`sendBasicTransactionWithData`) and **verified on-chain by the
  backend** before any entitlement exists. There is no fake "purchase" and no
  client-side trust.
- Because the purchase is on-chain and verifiable, the model is reproducible
  and auditable: every key is a transaction anyone can look up.

## How payment verification works

### 1. The purchase

The user taps "Unlock THE RELAY". Inside Nimiq Pay the app calls:

```js
provider.sendBasicTransactionWithData({
  recipient: <treasury address>,
  value: <price in Luna, 1 NIM = 100,000 Luna>,
  data: 'VAULT:KEY:RELAY:<wallet-compact>',
})
```

The wallet shows a native confirmation dialog and returns the **transaction
hash**. The attached data payload identifies the exact key request, bound to
the paying wallet.

### 2. The verification (server-authoritative)

`supabase/functions/verify-key-purchase` (an Edge Function running with the
service role) reloads the transaction from the Nimiq chain
(`getTransactionByHash` on a public JSON-RPC node) and applies every check
before issuing the entitlement:

| Check | Failure → reason |
|---|---|
| transaction exists with `blockHeight` + `confirmations >= 1` | else `pending` (also covers canceled/never-mined payments) |
| `to == treasury address` | `WRONG_RECIPIENT` |
| `from == requesting wallet` | `WRONG_SENDER` |
| `value >= price` | `UNDERPAYMENT` |
| decoded `senderData == VAULT:KEY:RELAY:<wallet>` | `WRONG_PAYLOAD` |

Only a `verified` verdict records the entitlement and lets the wallet create
THE RELAY rooms (`vault_create_room(..., 'RELAY')` refuses with `V0008`
otherwise). A client-side "payment success" callback is **never** trusted: the
client only reports the transaction hash, and the backend re-derives the
payload, amount, recipient and sender from the chain.

### 3. The stored record

Every processed hash lands in `vault_purchases`:

- `tx_hash` (unique) · `wallet` · `amount_lunas` · `pack` · `payload`
- `status` (`pending` / `verified` / `rejected`) · `reject_reason`
- `created_at` · `confirmed_at`

### 4. Edge cases

- **Duplicate transactions** — `tx_hash` is unique; a repeated submission
  returns the existing record and never double-issues an entitlement.
- **Canceled payments** — the wallet rejects the dialog, nothing is submitted;
  if a canceled hash is reported it never appears on-chain, stays `pending`,
  and is never entitled. (Stale `pending` rows are abandoned, matching the
  transaction validity window.)
- **Pending** — the client polls `verify-key-purchase`; the first request
  records `pending`, later polls re-verify and upgrade to `verified` once the
  chain confirms.
- **Underpayment / wrong recipient / wrong payload / wrong sender** — each is
  recorded as `rejected` with the exact reason; no entitlement.

## How the model stays separate from gambling / betting

- **One-way purchase, no pots.** NIM flows from a player to the treasury as a
  flat purchase price for a heist pack. There are **no player-funded pots**, no
  pooled rewards, and no payouts of any kind.
- **Outcomes never involve money.** A heist's result (open / failed / timeout)
  has no monetary consequence for anyone. Strikes, timers and presence decide
  the outcome exactly as in the free game.
- **The free game stays excellent.** THE BLACKBOX is fully playable, has its
  own tests, and requires nothing. The purchase only adds *another* heist.
- **Optional crew reward is cosmetic and free.** Completing a heist records a
  "crew clear" in a cosmetic ledger shown on the result screen. It carries no
  value, cannot be traded, and is not funded by any player.
- **Everything is verifiable.** Because purchases are on-chain transactions and
  entitlements live in a database that only the service role can write, the
  model is auditable and cannot be gamed by forging a client callback.

## Configuration

Edge Function env (`verify-key-purchase`):

- `NIMIQ_RPC_URL` — public Nimiq JSON-RPC (default `https://rpc.nimiqwatch.com`)
- `VAULT_TREASURY_ADDRESS` — the treasury Nimiq address (**required**)
- `VAULT_RELAY_KEY_NIM` — RELAY key price in NIM (default `1`)
- `VAULT_MIN_CONFIRMATIONS` — on-chain confirmations required (default `1`)
- `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` — injected automatically

Client (`config.js`): `verifyKeyFunctionUrl`, `treasuryAddress`, `relayKeyNim`.