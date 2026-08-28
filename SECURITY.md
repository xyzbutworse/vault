# VAULT — Security

Security model, reporting, and honest scope.

## Model (server-authoritative)

- **Postgres is the single source of truth.** RLS is enabled on all tables with
  **no** client-facing table policies; `anon`/`authenticated` have no
  SELECT/INSERT/UPDATE privileges. All interaction happens through SECURITY
  DEFINER RPCs that validate tokens, roles, stage, and strikes server-side.
- **Roles are assigned by the server.** Clients cannot self-assign a role,
  advance a stage, edit strikes, mark themselves authorized, or open the vault.
- **Breach authorization is wallet-bound and verified on-chain.** Clients send
  only `{ roomCode, playerToken, publicKey, signature, manifestId }`. The Edge
  Function reloads the stored canonical manifest, verifies the signer's public
  key derives to the crew member's recorded wallet, verifies the Ed25519
  signature over the stored text, rejects expiry/replay/duplicates, and records
  atomically — the vault opens only on the third valid authorization.
- **Heist Keys are verified on-chain before entitlement.** A client-side
  "payment success" callback is never trusted. `verify-key-purchase` reloads
  the transaction from the chain and checks recipient, sender, amount and the
  `VAULT:KEY:RELAY:<wallet>` payload; purchases are idempotent by tx hash.

## Known limits (accepted for a competition demo)

- **No per-IP rate limits** on RPCs or the Edge Functions (documented; the
  public Nimiq RPC is itself rate-limited).
- Realtime broadcast is open to any anon client that knows a room code (a
  benign DoS surface; rooms are throwaway).
- Session tokens are bearer tokens: whoever holds one can act as that player
  during a game. Breach authorization is still protected by the wallet-binding
  check, so a stolen token cannot authorize the breach without that player's
  wallet.

## Secrets

- `config.js` contains only publishable values (Supabase anon key, function
  URLs, treasury address). The service-role key lives only in Supabase secrets,
  injected into Edge Functions. No private keys are committed.
- Structured logging and analytics never record session tokens, signatures, or
  private keys.

## Reporting

Found a vulnerability? Do not open a public issue with exploit details.
Describe the issue privately to the repository maintainers (or, if deployed,
via the project's contact), including the reproduction and impact. The
adversarial matrix in `supabase/tests/security.test.mjs` is the baseline this
project is held to.