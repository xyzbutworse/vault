# VAULT — Reviewer Replay

Honest record of the clean reviewer replay: what was actually run, on what
environments, what was found and fixed, and what was **not** possible to test
here.

> **A successful browser simulation does not count as Nimiq Pay testing.**
> The Nimiq Pay Mini App WebView was **not** exercised. Everything below that
> is not explicitly marked as a real device / real WebView is a browser run
> (real Chrome, plus emulated mobile viewports) or a backend RPC run.

## Environments

| Environment | Status | What ran |
|---|---|---|
| Desktop browser (real Chrome, headless CDP) | **RUN** | full clean flow, 31 assertions |
| Mobile Chrome @ 375×667 (emulated iPhone-ish) | **RUN** | full clean flow, 31 assertions |
| Mobile Chrome @ 360×800 (emulated Android-ish) | **RUN** | full clean flow, 31 assertions |
| iOS Safari | **NOT AVAILABLE** | no device in this environment |
| Nimiq Pay Mini App WebView | **NOT AVAILABLE** | no device; browser runs do NOT count as Nimiq Pay testing |
| Real Android / iPhone hardware | **NOT AVAILABLE** | no device |

Reproducer: `node scripts/reviewer-replay.mjs` (app served at :4173). Output:
`proof/reviewer-replay.json`. **Result: 93 / 93 checks green, 0 console
exceptions, 0 horizontal overflow, 0 hidden/clipped controls.**

## The clean flow, step by step

For each of the three environments, from a fresh browser profile:

1. **Open** — home renders (`CRACK IT.`), health endpoint returns `status: ok`.
2. **Understand product** — create-room and join-room screens render; the RELAY
   premium card and the reviewer-proof link are visible; configuration notice
   is correct when present.
3. **Solo demo heist** — briefing (3 crew-reveal cards) → 3s countdown →
   stage 1 (parse the three clues, compute and submit the 6-digit code) →
   stage 2 security grid (press the tool on my nodes, bots cover theirs) →
   breach → authorize → **VAULT OPEN** sequence (rings, doors, core, title,
   demo badge — no fake verified badge).
4. **Share** — share action runs with the clipboard fallback (no
   `navigator.share` in headless).
5. **Replay** — home again; **no stale timers resurrect the game**; a second
   demo run with 3 wrong codes produces the **MISSION FAILED** sequence.
6. **THE RELAY** — briefing + stage-1 relay-order screen render.
7. **Proof** — `/proof` renders with honest labels (`VERIFIED`,
   `SIMULATED`, `NOT AVAILABLE`) and the latest-heist + negative-proof data.

Every step asserted: no console exceptions, no horizontal overflow
(`scrollWidth <= innerWidth`), and every button/key/beacon control visible and
not clipped.

## Specific checks

- **no console exceptions** — asserted via CDP `Runtime.exceptionThrown` /
  `Log.entryAdded` / `console.error` at every step: clean.
- **no horizontal overflow** — asserted at home, briefing, open, proof across
  all three viewports (including 360px and 375px widths): clean.
- **no hidden buttons** — every interactive control has a non-zero box and is
  horizontally within the viewport: clean.
- **WebView safe-area** — CSS uses `env(safe-area-inset-*)` on the shell,
  topbar and toast; `viewport-fit=cover`; no clipping at mobile widths. Real
  notch/Dynamic Island not exercisable without a device.
- **keyboard state** — `interactive-widget=resizes-content`; the only text
  inputs (codename / room code) sit at the top of their screens; the keypad is
  a button grid (no keyboard). No unusable state found in emulation.
- **no wallet prompt loops** — demo mode cannot invoke the wallet (`sign()`
  throws a single, clear error; `authorize` on a Supabase room requires a real
  wallet and surfaces one friendly error). Real-prompt behavior not testable
  without Nimiq Pay.
- **no confusing redirects** — single-page app; only `location.reload()` in the
  harness; no navigation elsewhere.
- **no CORS failures** — same-origin assets; the esm.sh CDN modules loaded
  without CORS errors during every replay.
- **no stale realtime listeners / stuck rooms** — leaving a game clears engine
  timers (verified: no resurrection); rooms expire via the backend
  (`stale` / `breach_timeout`), covered by the RPC suites.
- **no impossible puzzle state / no fake success** — puzzle responses carry no
  secrets; verified badge only on backend-opened rooms; demo is labelled DEMO.
- **loading states** — immediate first paint, boot skeleton, manifest skeleton.
- **understandable errors** — `friendlyError` maps every structured code.
- **slow connection** — first paint is not blocked on the CDN SDK import; sound
  is lazy; CDN imports time out gracefully.
- **share link** — clipboard fallback verified; room code is displayed for
  manual sharing.

## Blockers found during the replay and fixed

1. **`navigator.vibrate` console error** — Chromium logs a console error when
   `vibrate()` is called without transient user activation. `js/haptics.js`
   now gates on `navigator.userActivation.isActive` and skips quietly (no
   error, graceful degradation). Real taps still produce haptics.
2. **Missing favicon (404)** — a 404 request on load. Added an inline SVG
   favicon in `index.html`.
3. **Harness bug** — the replay tried to click "home" from the RELAY stage-1
   mission screen (which has no home button), producing a null-click. Removed;
   the proof step resets with a clean reload.

## Backend / multi-device coverage

The "two more devices join the same room" requirement is covered by the four
RPC suites (`run.sh`), which drive three independent clients against the
server-authoritative backend: room lifecycle, presence, reconnect, every game
transition to VAULT OPEN, breach authorization with real Ed25519 signatures,
the NIM verification matrix, and the adversarial matrix. These prove the
server logic; they are not a substitute for three physical Nimiq Pay devices.

## Verdict

- Browser replay (desktop + two mobile viewports): **clean, 93/93**.
- Backend suites: **15/15 + 6/6 + 5/5 + 5/5**.
- Nimiq Pay WebView, iOS Safari and real hardware: **NOT AVAILABLE in this
  environment** — nothing here is presented as Nimiq Pay testing.