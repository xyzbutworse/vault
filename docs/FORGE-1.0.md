# VAULT — FORGE 1.0 Build Contract

## Winner sentence
VAULT is a cooperative heist game inside Nimiq Pay where every player holds part of the puzzle and the vault only opens when the whole crew solves and authorizes the breach together.

## Core hypothesis
If Nimiq wallet actions are used as a visible cooperative game mechanic rather than a payment button, judges will understand the value in seconds and users will naturally invite other players.

## 2–5 second comprehension
Three people. Different clues. Crack the vault together.

## Magical moment
All three crew members authorize the same final breach manifest. The third authorization lands and the interface snaps to “VAULT OPEN.”

## Mechanism behind the moment
- Nimiq Pay account access for wallet identity.
- Nimiq message signing for final breach authorization.
- Server-authoritative room state and role permissions.
- Per-player secret room token prevents another client from acting as that crew member.
- Signature verification happens server-side before the final authorization counts.

## Minimum Complete Proof Loop
1. Host creates a room.
2. Two players join from separate devices.
3. Each receives a different role and clue fragment.
4. Crew reconstructs the code.
5. Crew executes a role-gated switch sequence.
6. Every player signs the canonical breach message in Nimiq Pay.
7. Server verifies each signature.
8. Third valid signature changes the canonical room state to OPENED.
9. Result screen shows clear time, strikes, crew count and share action.

## Negative proofs
- Wrong code adds a strike.
- Wrong-role switch press adds a strike.
- Three strikes fail the room.
- Invalid player token cannot act.
- Invalid signature cannot authorize breach.
- Modified/stale breach manifest cannot authorize breach.
- Expired breach window fails the room.

## NIM incentive (post-core)
Free tutorial heist remains free. Additional curated heist packs can be unlocked with small NIM “Heist Keys” using `sendBasicTransactionWithData`, with the pack identifier written into transaction data. This must be added only after server-side on-chain purchase verification is implemented.

## Release gates
- Test inside Nimiq Pay WebView on real iPhone and Android.
- Test bottom safe-area and keyboard behavior.
- Three physical devices complete the same room.
- Signature verification confirmed against Mini App SDK output.
- Clean browser/device replay.
- Public repo and deployment have no security warnings.
