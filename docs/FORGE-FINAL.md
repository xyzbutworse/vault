# VAULT — FORGE Final Audit

Scored against the FORGE rubric. A gate is marked **green only where the
evidence below actually exists** in this repository and was mechanically
verified. Anything that needs a device, a hosting account or a Supabase project
is marked **blocked** and listed under SHIP STATUS.

Evidence legend: `local` = verified in this repo (Postgres 16, real Chrome,
real Ed25519) · `deploy` = requires external hosting · `device` = requires a
Nimiq Pay device.

---

## Rubric

| # | Criterion | Score | Evidence |
|---|---|---|---|
| 1 | **Comprehension cost** | 🟢 | One-line pitch ("Three wallets. Three pieces of the puzzle. One vault."); one-sentence briefing objective; a judge can understand by watching ten seconds of the solo demo (`reviewer-replay` drives it end-to-end). |
| 2 | **Product surface** | 🟢 | Not a button — two real heists (BLACKBOX free, RELAY Heist-Key), deterministic puzzles, strike/failure systems, NIM purchase, crew-clear ledger, reviewer proof. 4 migrations, 2 Edge Functions, 4 test suites. |
| 3 | **Magical moment** | 🟢 | The VAULT OPEN instant: the third valid wallet signature flips the room to `opened` and triggers the ring→door→core→title sequence (`open-state.playing` verified in real Chrome; `record_breach` opens exactly once under a 3-signature race — `security.test.mjs`). |
| 4 | **Nimiq-native necessity** | 🟢 | Nimiq is the mechanism, not a bolt-on: `listAccounts` = crew identity bound server-side; `sign` = the breach (only 3/3 valid wallet signatures open the vault, verified with real Ed25519 over `@nimiq/core`); `sendBasicTransactionWithData` = Heist Keys verified on-chain. Remove Nimiq and the game's proof collapses. |
| 5 | **Real execution** | 🟡 | The complete heist runs end-to-end locally (browser replay 93/93 on the local build and on the live URL; RPC suites 15/15+6/6+5/5+5/5). **Real-device / live-network backend execution: blocked** (no Nimiq Pay device; Supabase backend not deployed). |
| 6 | **Negative proof** | 🟢 | `/proof` NEGATIVE PROOF + full attack log with honest labels; INVALID SIGNATURE → REJECTED, WRONG SWITCH → STRIKE, REPLAY → REJECTED, EXPIRED MANIFEST → REJECTED; adversarial matrix green. |
| 7 | **Mobile UX** | 🟡 | Safe-area, 320px resilience, touch targets, reduced motion, VAULT OPEN sequence, keyboard-safe — verified in emulated 375×667 / 360×800 on the live URL. **Real phone/WebView: blocked** (no device). |
| 8 | **Reproducibility** | 🟢 | `bash supabase/tests/run.sh` creates a disposable DB, applies migrations, and runs all suites on fresh databases; `generate-proof.mjs` and `reviewer-replay.mjs` are deterministic and committed. |
| 9 | **Reviewer-safe access** | 🟢 | `/proof` shows only public data (addresses, commitment hashes, signatures), honest labels (VERIFIED/SIMULATED/DEMO/NOT AVAILABLE), health endpoint, no secrets; structured logging drops secrets by construction. |
| 10 | **Distribution surface** | 🟡 | **Frontend live**: https://vault-miniapp-tau.vercel.app (public, Lighthouse a11y 100 / best-practices 100 / CLS 0, clean headers, replay 93/93). `nimiq-miniapp.json` + official deep-link formats, `vercel.json`, `supabase/config.toml`, `.env.example`, LICENSE, production README. **Supabase backend + Nimiq Pay device: blocked** here. |

## Gates

| Gate | Status | Note |
|---|---|---|
| Frontend deployed | 🟢 | https://vault-miniapp-tau.vercel.app — public, all assets 200, Lighthouse a11y 100 / best-practices 100 / CLS 0 / TBT 0, reviewer replay 93/93 from a clean profile |
| Supabase deployed (migrations + Edge Functions) | ⛔ blocked | needs a Supabase project; migrations + `config.toml` ready |
| Production env vars set | ⛔ blocked | `.env.example` + `config.example.js` document every var; edge secrets unset until a project exists |
| Public accessibility verified | 🟢 | curl 200s on every asset; Lighthouse + replay against the public URL |
| Tested in Nimiq Pay WebView | ⛔ blocked | no device — browser simulation does **not** count |
| No browser/security reputation warnings | 🟢 | clean Lighthouse (100 a11y, 100 best-practices), zero console errors, HSTS + nosniff headers, no secrets committed |
| Repository public + sanitized | 🟢 | sanitized, `.gitignore` complete, no secrets; committed and ready to push |
| Nimiq Mini App config/deep links | 🟢 | `nimiq-miniapp.json` + official link formats documented |

---

## Ship status

**SHIP STATUS: BLOCKED**

Remaining blockers (external only — nothing left to build in code):

1. **A Supabase project** to apply migrations, enable Realtime, and deploy the
   two Edge Functions with secrets. Until then there is no production backend
   and the deployed frontend runs in demo/proof mode.
2. **A Nimiq Pay device** (iPhone and/or Android) to open the deployed mini app
   via `nimiqpay://miniapp?url=vault-miniapp-tau.vercel.app`, confirm the
   wallet prompts, sign the manifest, buy a RELAY Heist Key on-chain, and mark
   the wallet gate complete. Until then real Nimiq Pay testing is NOT AVAILABLE.

When 1–2 are done, re-run `bash supabase/tests/run.sh` against the deployed
backend, then `node scripts/reviewer-replay.mjs` from the public URL and in
Nimiq Pay, and flip these gates to green with the real evidence.

Everything else in this repository is frozen and green.