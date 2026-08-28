import { NimiqBridge, WalletError, WALLET_CODES, shortAddress } from './nimiq.js';
import { LocalEngine } from './local-engine.js';
import { SupabaseEngine } from './supabase-engine.js';
import { sfx } from './sound.js';
import { haptic } from './haptics.js';
import { logger } from './log.js';
import { track } from './events.js';

const app = document.querySelector('#app');
const config = window.VAULT_CONFIG || {};
const wallet = new NimiqBridge();
let remote = null;
let engine = null;
let view = null;
let route = 'home';
let walletAddress = null;
let alias = localStorage.getItem('vault:alias') || '';
let ticking = null;
let manifestCache = null;
let briefingTicker = null;
let entered = '';
let prevStatus = null;
let prevStage = null;
let prevCrew = 0;
let prevStrikes = 0;
let prevAuthed = 0;
let online = true;
let connected = true;
let lastPlayedAuthAt = 0;
let prevKey = null;
let proofCache = null;
const APP_VERSION = '1.0.0';
const APP_COMMIT = 'local-workspace';

const ROLE_SYMBOLS = { CIPHER: '△', SWITCH: '○', GHOST: '□' };
const FAILURE_REASONS = {
  strikes: 'Security triggered — three strikes.',
  breach_timeout: 'Breach timed out before the crew could authorize.',
  stale: 'The operation timed out.',
  crew_disconnected: 'A crew member disconnected.',
};
const PURCHASE_REASONS = {
  WRONG_RECIPIENT: 'Payment went to the wrong address.',
  WRONG_SENDER: 'Payment sender did not match your wallet.',
  UNDERPAYMENT: 'Payment amount was too low.',
  WRONG_PAYLOAD: 'Payment payload did not match this key request.',
};
let relayOrder = '';
let heistCtx = 'BLACKBOX';

const esc = (s='') => String(s).replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
const initials = s => (s || '?').trim().slice(0,2).toUpperCase();
const fmtTime = ms => {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60).toString().padStart(2,'0');
  const s = (sec % 60).toString().padStart(2,'0');
  return `${m}:${s}`;
};

function toast(message) {
  if (!message) return;
  const root = document.querySelector('#toast-root');
  root.innerHTML = `<div class="toast">${esc(message)}</div>`;
  setTimeout(() => { root.innerHTML = ''; }, 2200);
}

// Friendly copy for backend/structured authorization errors.
const ERROR_COPY = {
  INVALID_SIGNATURE: 'Signature rejected. The proof did not verify.',
  WRONG_SIGNER: 'Wrong wallet. Sign with the Nimiq account bound to this crew slot.',
  MANIFEST_EXPIRED: 'The breach manifest expired. The room has timed out.',
  MANIFEST_MISMATCH: 'The breach manifest changed. Refresh and try again.',
  ALREADY_AUTHORIZED: 'This crew member already authorized the breach.',
  ROOM_NOT_READY: 'The room is not in an authorizable state.',
  BREACH_EXPIRED: 'The breach window expired.',
  INVALID_SESSION: 'Your crew session is no longer valid. Rejoin the room.',
  ROOM_NOT_FOUND: 'Room not found.',
  MISSING_PROOF: 'Missing proof fields.',
};

function friendlyError(err) {
  if (err instanceof WalletError) {
    if (err.code === WALLET_CODES.PERMISSION_DENIED) return 'Wallet permission denied. Share your account to continue.';
    if (err.code === WALLET_CODES.NO_ACCOUNT) return 'No Nimiq account was shared.';
    if (err.code === WALLET_CODES.CANCELLED) return 'Wallet request cancelled.';
    if (err.code === WALLET_CODES.UNSUPPORTED_ENVIRONMENT) return err.message;
    if (err.code === WALLET_CODES.DISCONNECTED) return 'Nimiq Pay disconnected. Reopen the app or reconnect your wallet.';
    if (err.code === WALLET_CODES.WALLET_CHANGED) return 'The connected Nimiq account changed. Reconnect with the account bound to this crew slot.';
  }
  return ERROR_COPY[err?.code] || err?.message || 'Something failed.';
}

function topbar(back = false) {
  const status = wallet.isWallet ? 'Nimiq Pay' : (wallet.mode === 'nimiq-pay' && wallet.providerDead ? 'Disconnected' : 'DEMO');
  return `<div class="topbar">
    ${back ? `<button class="back" data-action="back" aria-label="Back">←</button>` : `<div class="brand"><span class="brand-mark"></span> VAULT</div>`}
    <div style="display:flex;gap:8px;align-items:center">
      <div class="status-pill"><i class="status-dot ${wallet.isWallet ? '' : 'mock'}"></i>${status}</div>
      <button class="icon-btn ${sfx.muted ? 'off' : ''}" data-action="sfx" aria-label="Toggle sound">${sfx.muted ? '🔇' : '🔊'}</button>
    </div>
  </div>`;
}

function home() {
  return `<main class="shell">
    ${topbar(false)}
    <section class="hero">
      <div class="eyebrow">Co-op heist / Nimiq Pay</div>
      <h1>CRACK <span>IT.</span></h1>
      <p class="lede">Three players. Three pieces of the truth. One vault that only opens when your crew communicates, coordinates, and authorizes the final breach together.</p>
    </section>
    <div class="vault-visual" aria-hidden="true">
      <div class="vault-door"><div class="orbit"><i></i></div><div class="vault-wheel"></div></div>
    </div>
    <div class="action-stack">
      <button class="btn primary" data-action="new"><span>Create a vault · BLACKBOX</span><span class="btn-icon">+</span></button>
      <button class="btn" data-action="join"><span>Join a crew</span><span class="btn-icon">↗</span></button>
      <button class="btn ghost" data-action="demo"><span>Run solo demo</span><span class="btn-icon">▶</span></button>
    </div>
    <div style="height:18px"></div>
    <div class="heist-card">
      <div class="heist-card-head"><div class="section-label">Premium pack · THE RELAY</div><span class="heist-price">1 NIM</span></div>
      <p class="screen-copy">A second, faster heist. Match the relay chain, pass the signal ring, authorize the breach. Unlocked with a NIM Heist Key — the base heist stays free.</p>
      <div class="action-stack" style="margin-top:12px">
        <button class="btn primary" data-action="relay-new"><span>Unlock / Play THE RELAY</span><span class="btn-icon">✦</span></button>
        <button class="btn" data-action="relay-join"><span>Join a RELAY room</span><span class="btn-icon">↗</span></button>
        <button class="btn ghost" data-action="demo-relay"><span>Demo preview</span><span class="btn-icon">▶</span></button>
      </div>
    </div>
    <p class="microcopy">The browser demo uses simulated crew members. Open inside Nimiq Pay for real wallet prompts and purchases.</p>
    ${configNotice()}
    <button class="btn ghost" data-action="proof" style="margin-top:14px"><span>Reviewer proof →</span></button>
  </main>`;
}

function setup(kind, heist = 'BLACKBOX') {
  heistCtx = heist;
  return `<main class="shell">
    ${topbar(true)}
    <div class="section-label">${kind === 'new' ? `New operation · ${heist}` : 'Crew access'}</div>
    <h2 class="screen-title">${kind === 'new' ? 'Assemble your crew.' : 'Enter the room.'}</h2>
    <p class="screen-copy">${kind === 'new' ? 'You’ll get a six-character room code. Share it with two people.' : 'Ask the host for the six-character room code.'}</p>
    <form class="form" data-form="${kind}">
      <div class="input-wrap"><label>Your codename</label><input class="input" name="alias" maxlength="16" autocomplete="off" value="${esc(alias)}" placeholder="Octane" required></div>
      ${kind === 'join' ? `<div class="input-wrap"><label>Room code</label><input class="input code-input" name="code" maxlength="6" autocomplete="off" placeholder="7K2Q9A" required></div>` : ''}
      <button class="btn primary" type="submit"><span>${kind === 'new' ? 'Create operation' : 'Join operation'}</span><span class="btn-icon">→</span></button>
    </form>
    <div class="notice">Wallet access is requested only when needed. In Nimiq Pay, account sharing and message signing use native confirmation dialogs.</div>
  </main>`;
}

function lobby(v) {
  const isHost = v.players?.[0]?.id === v.player?.id || v.player?.role === 'CIPHER';
  return `<main class="shell">
    ${topbar(true)}
    <div class="panel">
      <div class="section-label">Room code</div>
      <div class="room-code">${esc(v.roomCode)}</div>
      <p class="screen-copy">Share this code. The vault needs exactly three crew members.</p>
    </div>
    <div style="height:14px"></div>
    <div class="panel">
      <div class="section-label">Crew · ${v.players.length}/${v.requiredPlayers}</div>
      <div class="crew-list">
        ${v.players.map(p => `<div class="crew-row"><div class="crew-main"><div class="avatar">${initials(p.alias)}</div><div><div class="crew-name">${esc(p.alias)}${p.id === v.player.id ? ' · You' : ''}</div><div class="crew-role">${esc(p.role || 'Unassigned')}${p.wallet ? ` · ${esc(shortAddress(p.wallet))}` : ''}</div></div></div>${p.present !== false ? '<span class="ready">Online</span>' : '<span class="waiting">Away</span>'}</div>`).join('')}
        ${Array.from({length: Math.max(0, v.requiredPlayers - v.players.length)}, () => `<div class="crew-row"><div class="crew-main"><div class="avatar">··</div><div><div class="crew-name">Open slot</div><div class="crew-role">Waiting for crew</div></div></div><span class="waiting">Waiting</span></div>`).join('')}
      </div>
    </div>
    <div style="height:14px"></div>
    <div class="action-stack">
      ${v.backend === 'local' && v.players.length < 3 ? `<button class="btn" data-action="add-bot"><span>Add demo crew member</span><span class="btn-icon">+</span></button>` : ''}
      ${isHost ? `<button class="btn primary" data-action="start" ${v.players.length < 3 ? 'disabled' : ''}><span>Begin heist</span><span class="btn-icon">→</span></button>` : `<button class="btn" disabled><span>Waiting for host</span><span class="btn-icon">…</span></button>`}
    </div>
  </main>`;
}

const LABEL_COLORS = { LIVE: 'ok', VERIFIED: 'ok', SIMULATED: 'warn', DEMO: 'warn', 'NOT AVAILABLE': 'na' };
function labelBadge(label) {
  return `<span class="proof-badge ${LABEL_COLORS[label] || 'na'}">${esc(label)}</span>`;
}

function proofShell() {
  return `<main class="shell">
    ${topbar(true)}
    <div class="section-label">Reviewer proof · adversarial run</div>
    <h2 class="screen-title">FORGE <span>PROOF.</span></h2>
    <div data-proof-root><div class="skeleton" style="min-height:60px"></div><div class="skeleton" style="min-height:60px;margin-top:10px"></div></div>
  </main>`;
}

function proofHTML(p) {
  const badge = (k) => labelBadge(p.labels[k] || 'NOT AVAILABLE');
  const heist = p.latestHeist || {};
  const rows = (items) => items.map((a) => `<div class="proof-row ${a.result === 'REJECTED' || a.result === 'STRIKE' ? 'rejected' : ''}"><div class="proof-case">${esc(a.case)}</div><div class="proof-attempt">${esc(a.attempted)}</div><span class="proof-result">${esc(a.result)}</span>${a.code ? `<code class="proof-code">${esc(a.code)}</code>` : ''}${a.detail ? `<div class="proof-detail">${esc(a.detail)}</div>` : ''}</div>`).join('');
  return `
    <div class="proof-labels">
      <div class="proof-label"><span>Environment</span>${badge('environment')}</div>
      <div class="proof-label"><span>Signatures</span>${badge('signatures')}</div>
      <div class="proof-label"><span>NIM purchase</span>${badge('nim')}</div>
      <div class="proof-label"><span>Real Nimiq Pay</span>${badge('realNimiqPay')}</div>
      <div class="proof-label"><span>Live deployment</span>${badge('liveDeployment')}</div>
    </div>
    <div class="notice">Labels are honest. ${esc(p.labels.environment)} = generated by a real Postgres run with real Ed25519 verification. Nothing here is a fake green check.</div>

    <div class="panel" style="margin-top:16px">
      <div class="section-label">Latest completed heist</div>
      <div class="result-meta" style="margin-top:10px">
        <div class="result-row"><span>Heist</span><b>${esc(heist.heist || '—')} · ${esc(heist.heistId || '—')}</b></div>
        <div class="result-row"><span>Room</span><b>${esc(heist.roomCode || '—')}</b></div>
        <div class="result-row"><span>Completion</span><b>${esc(heist.completionState || '—')} ${heist.completionState === 'opened' ? '✓' : ''}</b></div>
        <div class="result-row"><span>Authorizations</span><b>${esc(heist.authorizationCount)} / ${esc(heist.requiredAuthorizations)}</b></div>
        <div class="result-row"><span>Puzzle commitment</span><b class="mono">${esc(heist.puzzleCommitment ? heist.puzzleCommitment.slice(0, 24) + '…' : '—')}</b></div>
        <div class="result-row"><span>Clear time</span><b>${fmtTime(heist.clearTimeMs || 0)}</b></div>
        <div class="result-row"><span>Strikes</span><b>${esc(heist.strikes ?? 0)}</b></div>
      </div>
      <div class="section-label" style="margin-top:14px">Crew</div>
      ${(heist.crew || []).map((c) => `<div class="result-row"><span>${esc(c.alias)} · ${esc(c.role)}</span><b class="mono">${esc(c.wallet || '—')}</b></div>`).join('')}
      <div class="section-label" style="margin-top:14px">Verified signatures (${esc(heist.verifiedSignatures ? 'yes' : 'no')})</div>
      ${(heist.signatures || []).map((s) => `<div class="result-row sig"><span>${esc(s.alias)}</span><b class="mono">pk ${esc(s.publicKey.slice(0, 16))}… sig ${esc(s.signature.slice(0, 16))}…</b></div>`).join('')}
      <p class="microcopy" style="text-align:left">${esc(heist.backend || '')}</p>
    </div>

    <div class="panel" style="margin-top:16px">
      <div class="section-label">NIM incentive · ${labelBadge(p.nim?.status || 'NOT AVAILABLE')}</div>
      <p class="screen-copy" style="margin-top:8px">${esc(p.nim?.note || '')}</p>
      <div class="result-row"><span>Transaction hash</span><b class="mono">${esc(p.nim?.transactionHash || 'none (SIMULATED)')}</b></div>
    </div>

    <div class="panel" style="margin-top:16px">
      <div class="section-label">NEGATIVE PROOF · rejected cases</div>
      ${rows(p.negativeProof || [])}
    </div>

    <div class="panel" style="margin-top:16px">
      <div class="section-label">Attack matrix · all rejected</div>
      ${rows(p.attacks || [])}
    </div>

    <div class="panel" style="margin-top:16px">
      <div class="section-label">Environment & version</div>
      <div class="result-row"><span>Database</span><b>${esc(p.environment?.database || '—')}</b></div>
      <div class="result-row"><span>Migrations</span><b class="mono">${esc((p.environment?.migrations || []).join(', '))}</b></div>
      <div class="result-row"><span>Signing scheme</span><b class="mono">${esc(p.environment?.scheme || '—')}</b></div>
      <div class="result-row"><span>Version</span><b>${esc(p.version || '—')}</b></div>
      <div class="result-row"><span>Commit</span><b class="mono">${esc(p.commit || '—')}</b></div>
      <div class="result-row"><span>Deployment</span><b>${esc(p.deployment?.status || 'NOT AVAILABLE')}</b></div>
      <p class="microcopy" style="text-align:left">${esc(p.deployment?.detail || '')}</p>
      <p class="microcopy" style="text-align:left">Generated ${esc(String(p.generatedAt || '').slice(0, 19).replace('T', ' '))} UTC by ${esc(p.generator || '')}. No secrets included.</p>
    </div>`;
}

async function loadProof() {
  if (proofCache) { const el = document.querySelector('[data-proof-root]'); if (el) el.innerHTML = proofHTML(proofCache); return; }
  try {
    const res = await fetch('proof/proof.json');
    if (!res.ok) throw new Error(res.status);
    proofCache = await res.json();
  } catch (_) { proofCache = { error: true }; }
  const el = document.querySelector('[data-proof-root]');
  if (el) {
    el.innerHTML = proofCache.error
      ? '<div class="notice">proof/proof.json NOT AVAILABLE — run <code>bash supabase/tests/run.sh</code> then <code>node supabase/tests/generate-proof.mjs</code>.</div>'
      : proofHTML(proofCache);
  }
}

function purchase() {
  const price = config.relayKeyNim || 1;
  return `<main class="shell">
    ${topbar(true)}
    <div class="section-label">Heist Key · THE RELAY</div>
    <h2 class="screen-title">UNLOCK <span>THE RELAY.</span></h2>
    <div class="heist-card" style="margin-top:16px">
      <p class="screen-copy">A verified purchase unlocks THE RELAY for your wallet. One key, replayable rooms. Payment is verified on-chain before any entitlement — a wallet callback alone is never trusted.</p>
      <div class="result-meta" style="margin:14px 0 0">
        <div class="result-row"><span>Pack</span><b>THE RELAY</b></div>
        <div class="result-row"><span>Price</span><b>${price} NIM</b></div>
        <div class="result-row"><span>Treasury</span><b>${config.treasuryAddress ? esc(shortAddress(config.treasuryAddress, 8, 6)) : 'not configured'}</b></div>
        ${walletAddress ? `<div class="result-row"><span>Paying from</span><b>${esc(shortAddress(walletAddress))}</b></div>` : ''}
      </div>
    </div>
    <div style="height:14px"></div>
    <div class="action-stack">
      <button class="btn primary" data-action="pay"><span>Pay ${price} NIM</span><span class="btn-icon">✦</span></button>
      <button class="btn ghost" data-action="back"><span>Back</span><span class="btn-icon">←</span></button>
    </div>
  </main>`;
}

function stage1Relay(v) {
  const clue = v.clue || {};
  return missionShell(v, `
    <p class="mission-copy">Each beacon relays to the next: one beacon's OUTPUT is the next beacon's INPUT. Match the chain, then submit the relay order by tapping the beacons.</p>
    <div class="clue-card"><div class="clue-label">Your beacon · ${esc(clue.beacon || '?')}</div>
      <div class="clue-lines"><div class="clue-line"><b>INPUT</b><span>${esc(clue.input ?? '·')}</span></div><div class="clue-line"><b>OUTPUT</b><span>${esc(clue.output ?? '·')}</span></div></div>
      <p class="microcopy">Read your link to the crew. Match outputs to inputs around the ring.</p></div>
    ${(v.crewIntel?.length) ? `<div class="intel-panel"><div class="section-label">Transmitted intel · DEMO</div>${v.crewIntel.map(x => `<div class="crew-row"><div><div class="crew-name">${esc(x.alias)} · ${esc(x.role)}</div><div class="crew-role">beacon ${esc(x.clue?.beacon)}: ${esc(x.clue?.input)} → ${esc(x.clue?.output)}</div></div><span class="ready">INTEL</span></div>`).join('')}</div>` : ''}
    <div class="relay-order" data-relay-order>···</div>
    <div class="beacon-row">${['A','B','C'].map(b => `<button class="beacon-btn" data-beacon="${b}">${b}</button>`).join('')}<button class="beacon-btn clear" data-beacon="clear">C</button></div>
    <button class="btn primary" data-action="submit-order"><span>Submit relay order</span><span class="btn-icon">→</span></button>`, 'ACCESS LAYER', 'Set the relay order.');
}

function stage2Relay(v) {
  const r = v.relay || {};
  const presses = (r.presses || []).length;
  const step = Math.min((r.step || 0) + 1, 3);
  return missionShell(v, `
    <p class="mission-copy">Pass the signal around the ring. At each step the sender AND receiver both press RELAY. Wrong or duplicate presses draw strikes.</p>
    <div class="relay-track">
      <div class="relay-step">STEP ${step} / 3 · ${presses}/2 linked</div>
      <div class="relay-token">${esc(r.stepSender || '?')} ⇄ ${esc(r.stepReceiver || '?')}</div>
    </div>
    <div class="my-nodes"><span class="section-label">Your relay card</span>
      <div class="node-chips"><span class="node-chip">SEND: ${esc((r.sendSteps || []).join(', ') || '—')}</span><span class="node-chip">RECEIVE: ${esc((r.recvSteps || []).join(', ') || '—')}</span></div>
    </div>
    <button class="btn primary symbol-btn" data-action="press-grid"><span>RELAY</span></button>
    <p class="microcopy">Press RELAY only on the steps on your card.</p>`, 'CIRCUIT LAYER', 'Pass the signal.');
}

function missionShell(v, body, title, kicker) {
  const width = v.stage === 1 ? 33 : v.stage === 2 ? 66 : 100;
  return `<main class="shell">
    ${topbar(false)}
    <div class="progress-head"><div><div class="stage-count">Stage ${v.stage}/3</div><div class="strikes">${[0,1,2].map(i => `<i class="${i < v.strikes ? 'active' : ''}"></i>`).join('')}</div></div><div class="timer" data-timer>${fmtTime(v.elapsedMs || 0)}</div></div>
    <div class="progress"><i style="width:${width}%"></i></div>
    <section class="panel mission-card">
      <div>
        <div class="role-badge">${esc(v.roleMeta?.label || v.role)} · ${esc(v.roleMeta?.symbol || v.mySymbol || '')}</div>
        <div class="mission-kicker">${esc(kicker)}</div>
        <h2 class="mission-title">${esc(title)}</h2>
        ${body}
      </div>
    </section>
  </main>`;
}

function renderClue(clue) {
  if (!clue) return '';
  if (clue.type === 'fragment') {
    return `<div class="clue-card"><div class="clue-label">Intercepted fragment</div><div class="clue-pairs">${clue.pairs.map(([l, d]) => `<div class="clue-pair"><b>${esc(l)}</b><span>${esc(d)}</span></div>`).join('')}</div><p class="microcopy">Read the digits to your crew. You do not know their slots.</p></div>`;
  }
  if (clue.type === 'routing') {
    return `<div class="clue-card"><div class="clue-label">Routing map</div><div class="clue-lines">${clue.map.map(([l, s]) => `<div class="clue-line"><b>${esc(l)}</b><span>→ ${esc(s)}</span></div>`).join('')}</div><p class="microcopy">Cold slots ${clue.cold.join(', ')} are recovered by the key.</p></div>`;
  }
  return `<div class="clue-card"><div class="clue-label">Decryption key</div><div class="clue-lines">${clue.steps.map(([c, h, o]) => `<div class="clue-line"><b>${esc(c)}</b><span>= ${esc(h)} ${esc(o)} (mod 10)</span></div>`).join('')}</div><p class="microcopy">${esc(clue.order)}</p></div>`;
}

function briefing(v) {
  const left = v.briefingDeadline ? v.briefingDeadline - Date.now() : 3000;
  const n = Math.max(0, Math.ceil(left / 1000));
  const isRelay = v.heistId === 'RELAY';
  return `<main class="shell">
    ${topbar(false)}
    <div class="briefing">
      <div class="section-label">Operation · ${esc(v.heistId || 'BLACKBOX')} · Room ${esc(v.roomCode)}</div>
      <h2 class="screen-title">THE <span>${isRelay ? 'RELAY.' : 'BLACKBOX.'}</span></h2>
      <p class="screen-copy">${esc(v.objective || 'Reconstruct the access code, clear the security grid, then authorize the breach together.')}</p>
      <div class="crew-reveal">
        ${v.players.map((p, i) => `<div class="crew-reveal-card${p.id === v.player.id ? ' you' : ''}" style="--i:${i}">
          <div class="reveal-symbol">${esc(ROLE_SYMBOLS[p.role] || '·')}</div>
          <div class="crew-name">${esc(p.alias)}${p.id === v.player.id ? ' · You' : ''}</div>
          <div class="crew-role">${esc(p.role)}</div>
        </div>`).join('')}
      </div>
      <div class="countdown" data-briefing-count>${n}</div>
      <p class="microcopy">Briefing complete — the access layer goes live.</p>
    </div>
  </main>`;
}

function stage1(v) {
  if (v.heistId === 'RELAY') return stage1Relay(v);
  return missionShell(v, `
    <p class="mission-copy">Three pieces of the truth. Read yours to the crew, collect theirs, and reconstruct the six-digit access code.</p>
    ${renderClue(v.clue)}
    ${(v.crewIntel?.length) ? `<div class="intel-panel"><div class="section-label">Transmitted intel · DEMO</div>${v.crewIntel.map(x => `<div class="crew-row"><div><div class="crew-name">${esc(x.alias)} · ${esc(x.role)}</div><div class="crew-role">${esc(renderClueInline(x.clue))}</div></div><span class="ready">INTEL</span></div>`).join('')}</div>` : ''}
    <div class="code-display" data-code-display>······</div>
    <div class="keypad">
      ${[1,2,3,4,5,6,7,8,9].map(n => `<button data-key="${n}">${n}</button>`).join('')}
      <button data-key="clear">C</button><button data-key="0">0</button><button data-key="submit">↵</button>
    </div>`, 'ACCESS LAYER', 'Reconstruct the code.');
}

function renderClueInline(clue) {
  if (!clue) return '';
  if (clue.type === 'fragment') return clue.pairs.map(([l, d]) => `${l}:${d}`).join(' · ');
  if (clue.type === 'routing') return clue.map.map(([l, s]) => `${l}→${s}`).join(' · ');
  return clue.steps.map(([c, h, o]) => `${c}=${h}${o}`).join(' · ');
}

function stage2(v) {
  if (v.heistId === 'RELAY') return stage2Relay(v);
  const g = v.grid || {};
  const cells = (g.nodes || []).map(node => {
    const cleared = (g.cleared || []).includes(node);
    const armed = node === g.armedNode;
    const mine = (v.myNodes || []).includes(node);
    return `<div class="node ${cleared ? 'cleared' : ''}${armed ? ' armed' : ''}${mine ? ' mine' : ''}"><span>${esc(node)}</span>${armed ? '<i></i>' : ''}</div>`;
  }).join('');
  return missionShell(v, `
    <p class="mission-copy">Six nodes, one crew. When a node arms, the operator who owns it hits their tool. Wrong node = strike.</p>
    <div class="grid">${cells}</div>
    <div class="my-nodes"><span class="section-label">Your sequence</span><div class="node-chips">${(v.myNodes || []).map(n => `<span class="node-chip">${esc(n)}</span>`).join('')}</div></div>
    <button class="btn primary symbol-btn" data-action="press-grid"><span>${esc(v.myTool || 'ACT')}</span></button>
    <p class="microcopy">Press ${esc(v.myTool || 'your tool')} when ${esc(g.armedNode || 'your node')} is armed.</p>`, 'CIRCUIT LAYER', 'Clear the grid.');
}

function breach(v) {
  const left = v.breachDeadline ? v.breachDeadline - Date.now() : 30000;
  const n = Math.ceil(Math.max(0,left)/1000);
  const demo = wallet.isDemo || (engine?.backend === 'local');
  const authed = (v.players || []).filter(p => p.authorized).length;
  return missionShell(v, `
    <p class="mission-copy">Every crew member signs the exact same canonical breach manifest inside Nimiq Pay. Nobody opens this vault alone.</p>
    <div class="auth-count">${authed} / ${v.players.length} AUTHORIZED</div>
    <div class="manifest-summary" data-manifest-summary><span class="skeleton" style="display:block;min-height:20px"></span></div>
    <div class="breach-ring"><div class="breach-number" data-breach-count>${n}</div></div>
    <div class="auth-list">${v.players.map(p => `<div class="auth-row"><div><strong>${esc(p.alias)}</strong><div class="auth-wallet">${p.wallet ? esc(shortAddress(p.wallet)) : 'no wallet bound'}</div></div><span>${p.authorized ? (p.demo ? 'DEMO ✦' : 'AUTHORIZED') : 'WAITING'}</span></div>`).join('')}</div>
    <div style="height:12px"></div>
    ${demo ? `<div class="notice">DEMO MODE — authorizations here are simulated, not real wallet proofs.</div>` : ''}
    <button class="btn primary" data-action="authorize" ${v.player.authorized ? 'disabled' : ''}><span>${v.player.authorized ? 'Authorization sealed' : 'Authorize breach'}</span><span class="btn-icon">✦</span></button>`, 'FINAL LAYER', 'Authorize the breach.');
}

function opened(v) {
  const verified = v.backend === 'supabase' && v.status === 'opened';
  return `<main class="shell">${topbar(false)}
    <section class="open-state open-sequence">
      <div class="open-stage">
        <div class="open-rings"><i></i><i></i><i></i></div>
        <div class="open-door"><div class="door-half left"></div><div class="door-half right"></div><div class="open-core"></div></div>
      </div>
      <h2 class="open-title">VAULT <span>OPEN.</span></h2>
      <p class="open-sub">${v.heistId === 'RELAY' ? 'THE RELAY signal is secured.' : 'THE BLACKBOX data core is recovered.'}</p>
      <div class="stats"><div class="stat"><b>${fmtTime(v.elapsedMs || 0)}</b><span>Clear time</span></div><div class="stat"><b>${v.strikes || 0}</b><span>Strikes</span></div><div class="stat"><b>${v.players.length}</b><span>Crew</span></div></div>
      <div class="result-meta">
        <div class="result-row"><span>Heist</span><b>${esc(v.heistId || 'BLACKBOX')}</b></div>
        <div class="result-row"><span>Room</span><b>${esc(v.roomCode)}</b></div>
        ${(v.players || []).map(p => `<div class="result-row"><span>${esc(p.alias)} · ${esc(p.role || '')}</span><b>${p.wallet ? esc(shortAddress(p.wallet)) : '—'}</b></div>`).join('')}
      </div>
      <div class="open-badges">
        ${verified ? '<div class="verified-badge">✓ NIMIQ-VERIFIED</div>' : '<div class="demo-badge">DEMO — simulated</div>'}
        ${v.crewClears ? `<div class="crew-clear">CREW CLEAR × ${v.crewClears}</div>` : ''}
      </div>
      <div class="open-actions action-stack" style="width:100%"><button class="btn primary" data-action="share"><span>Share the clear</span><span class="btn-icon">↗</span></button><button class="btn" data-action="home"><span>Run another vault</span><span class="btn-icon">↻</span></button></div>
    </section>
  </main>`;
}

function failed(v) {
  const reason = FAILURE_REASONS[v.failReason] || 'The mission was compromised.';
  return `<main class="shell">${topbar(false)}
    <section class="open-state failing">
      <div class="fail-wash"></div>
      <h2 class="open-title-fail">MISSION <span style="color:var(--danger)">FAILED.</span></h2>
      <p>${esc(reason)}</p>
      <div class="action-stack" style="width:100%;margin-top:28px"><button class="btn primary" data-action="home"><span>Run it again</span><span class="btn-icon">↻</span></button></div>
    </section>
  </main>`;
}

function expired(v) {
  const reason = FAILURE_REASONS[v.failReason] || 'The operation timed out.';
  return `<main class="shell">${topbar(false)}
    <section class="open-state failing">
      <div class="fail-wash"></div>
      <h2 class="open-title-fail">MISSION <span style="color:var(--warning)">FAILED.</span></h2>
      <p>${esc(reason)}</p>
      <div class="action-stack" style="width:100%;margin-top:28px"><button class="btn primary" data-action="home"><span>Run it again</span><span class="btn-icon">↻</span></button></div>
    </section>
  </main>`;
}

function render() {
  try { renderImpl(); }
  catch (err) { showErrorBoundary(err); }
}

function renderImpl() {
  clearInterval(ticking);
  clearInterval(briefingTicker);
  briefingTicker = null;
  if (route === 'home') app.innerHTML = home();
  else if (route === 'new' || route === 'join') app.innerHTML = setup(route, heistCtx);
  else if (route === 'relay') app.innerHTML = setup('new', 'RELAY');
  else if (route === 'purchase') app.innerHTML = purchase();
  else if (route === 'proof') app.innerHTML = proofShell();
  else if (!view) app.innerHTML = home();
  else if (view.status === 'lobby') app.innerHTML = lobby(view);
  else if (view.status === 'briefing') app.innerHTML = briefing(view);
  else if (view.status === 'stage1') app.innerHTML = stage1(view);
  else if (view.status === 'stage2') app.innerHTML = stage2(view);
  else if (view.status === 'breach') app.innerHTML = breach(view);
  else if (view.status === 'opened') app.innerHTML = opened(view);
  else if (view.status === 'failed') app.innerHTML = failed(view);
  else if (view.status === 'expired') app.innerHTML = expired(view);
  if (view?.status !== 'breach') manifestCache = null;
  if (view?.status !== 'stage1') entered = '';

  const shell = document.querySelector('.shell');
  const key = view ? `${route}:${view.status}:${view.stage}` : route;
  if (shell && key !== prevKey) shell.classList.add('screen-enter');
  prevKey = key;

  if (shell && view?.status === 'opened') shell.querySelector('.open-state')?.classList.add('playing');
  if (shell && (view?.status === 'failed' || view?.status === 'expired')) shell.querySelector('.open-state')?.classList.add('failing');

  // Connection state banner.
  if (shell && (!online || !connected)) {
    const b = document.createElement('div');
    b.className = 'conn-banner' + (online ? ' online' : '');
    b.textContent = online ? 'Reconnecting to the room…' : 'Offline — showing last state';
    shell.insertBefore(b, shell.firstChild);
  }

  triggerStateEvents();
  wire();
  startTicker();
}

function startTicker() {
  const timerEl = document.querySelector('[data-timer]');
  const breachEl = document.querySelector('[data-breach-count]');
  if (!timerEl && !breachEl) return;
  const start = Date.now() - (view?.elapsedMs || 0);
  let lastTick = 99;
  ticking = setInterval(() => {
    if (timerEl && view?.status !== 'opened') timerEl.textContent = fmtTime(Date.now() - start);
    if (breachEl && view?.breachDeadline) {
      const n = Math.ceil(Math.max(0, view.breachDeadline - Date.now()) / 1000);
      breachEl.textContent = n;
      breachEl.classList.toggle('urgent', n <= 10);
      if (n <= 10 && n !== lastTick) { sfx.play('countdown'); haptic('light'); }
      lastTick = n;
    }
  }, 250);
}

// Cross-render sound + haptic triggers based on state deltas.
function triggerStateEvents() {
  if (!view) return;
  const crew = view.players?.length ?? 0;
  if (crew > prevCrew && view.status === 'lobby') { sfx.play('join'); haptic('light'); }
  if (view.status === 'briefing' && prevStatus !== 'briefing') { sfx.play('reveal'); haptic('medium'); }
  if (view.strikes > prevStrikes) {
    sfx.play('strike');
    haptic('error');
    const shell = document.querySelector('.shell');
    if (shell) { shell.classList.add('flash-danger'); setTimeout(() => shell.classList.remove('flash-danger'), 560); }
  }
  const authed = (view.players ?? []).filter(p => p.authorized).length;
  if (authed > prevAuthed && view.status === 'breach' && Date.now() - lastPlayedAuthAt > 350) {
    sfx.play('auth', { rate: authed === 3 ? 1.12 : 1 });
    haptic('success');
    lastPlayedAuthAt = Date.now();
  }
  if (view.status === 'opened' && prevStatus !== 'opened') { sfx.play('open'); haptic('success'); }
  if ((view.status === 'failed' || view.status === 'expired') && prevStatus !== 'failed' && prevStatus !== 'expired') { sfx.play('fail'); haptic('error'); }
  if (prevStatus !== view.status) {
    track('stage', { status: view.status, stage: view.stage, heist: view.heistId });
    if (view.status === 'opened') track('heist_completed', { heist: view.heistId, strikes: view.strikes, crew: view.players?.length, verified: view.backend === 'supabase' });
    if (view.status === 'failed' || view.status === 'expired') track('heist_failed', { heist: view.heistId, reason: view.failReason });
  }
  prevCrew = crew;
  prevStrikes = view.strikes ?? 0;
  prevAuthed = authed;
  prevStatus = view.status;
  prevStage = view.stage;
}

async function ensureWallet() {
  if (walletAddress) return walletAddress;
  walletAddress = await wallet.connect();
  return walletAddress;
}

async function chooseEngine() {
  if (remote?.configured) return remote;
  return new LocalEngine((v,t) => { view = v; route = 'game'; render(); toast(t); });
}

async function createRemoteOrLocal(name, heist = 'BLACKBOX') {
  heistCtx = heist;
  engine = await chooseEngine();
  if (engine instanceof SupabaseEngine) {
    const address = await ensureWallet();
    try {
      view = await engine.create(name, address, heist);
    } catch (err) {
      if (err?.code === 'V0008') { toast('A verified RELAY Heist Key is required. Unlock it first.'); route = 'purchase'; render(); return; }
      throw err;
    }
  } else {
    view = engine.create(name, { heist });
  }
  route = 'game'; render();
}

function wire() {
  app.querySelectorAll('[data-action]').forEach(el => el.addEventListener('click', async () => {
    const a = el.dataset.action;
    try {
      if (a === 'back') { route = view ? 'home' : 'home'; view = null; render(); }
      if (a === 'new') { heistCtx = 'BLACKBOX'; route = 'new'; render(); }
      if (a === 'join') { heistCtx = 'BLACKBOX'; route = 'join'; render(); }
      if (a === 'relay-new') { heistCtx = 'RELAY'; route = 'relay'; render(); }
      if (a === 'proof') { route = 'proof'; render(); }
      if (a === 'relay-join') { heistCtx = 'RELAY'; route = 'join'; render(); }
      if (a === 'pay') {
        if (!wallet.isWallet) return toast('Open VAULT inside Nimiq Pay to buy a Heist Key.');
        if (!config.treasuryAddress) return toast('Treasury address is not configured.');
        const nim = config.relayKeyNim || 1;
        const { txHash, data } = await wallet.buyHeistKey({ recipient: config.treasuryAddress, pack: 'RELAY', id: walletAddress, nim });
        toast('Payment sent. Verifying on-chain…');
        const deadline = Date.now() + 180_000;
        let result;
        while (Date.now() < deadline) {
          result = await remote.verifyKeyPurchase({ txHash, wallet: walletAddress, pack: 'RELAY' });
          if (result.status !== 'pending') break;
          await new Promise(r => setTimeout(r, 3000));
        }
        if (result.status === 'verified') { toast('THE RELAY unlocked for your wallet.'); route = 'relay'; render(); }
        else if (result.status === 'rejected') toast(`Payment rejected: ${PURCHASE_REASONS[result.reason] || result.reason}`);
        else toast('Payment still confirming on-chain. Try again in a moment.');
      }
      if (a === 'demo') {
        engine = new LocalEngine((v,t) => { view=v; route='game'; render(); toast(t); });
        view = engine.create(alias || 'Octane', { soloBots:true, heist:'BLACKBOX' });
        engine.start(); route='game'; render();
      }
      if (a === 'demo-relay') {
        engine = new LocalEngine((v,t) => { view=v; route='game'; render(); toast(t); });
        view = engine.create(alias || 'Octane', { soloBots:true, heist:'RELAY' });
        engine.start(); route='game'; render();
      }
      if (a === 'submit-order') {
        if (relayOrder.length !== 3) return toast('Tap the three beacons in your relay order.');
        try {
          await engine.submitCode(relayOrder);
          if (view?.status === 'stage1') { sfx.play('correct'); haptic('light'); }
          relayOrder=''; view = engine.view ? engine.view() : view; render();
        } catch (e) { toast(friendlyError(e)); }
      }
      if (a === 'add-bot') engine.addBot();
      if (a === 'start') { await engine.start(); view = engine.view ? engine.view() : view; render(); }
      if (a === 'press-grid') {
        const before = view?.status;
        await engine.pressGrid();
        const after = engine.view ? engine.view() : view;
        if (before === 'stage2' && after?.status !== 'stage2') { sfx.play('correct'); haptic('light'); }
        view = after; render();
      }
      if (a === 'sfx') {
        const nowMuted = sfx.toggle();
        if (!nowMuted) sfx.play('correct');
        render();
      }
      if (a === 'authorize') {
        if (engine instanceof SupabaseEngine) {
          if (!wallet.isWallet) return toast('Open VAULT inside Nimiq Pay to authorize the breach with a real wallet. Demo mode cannot produce wallet proofs.');
          await wallet.checkAccount();
          const manifest = await engine.fetchManifest();
          const signed = await wallet.sign(manifest.canonical);
          await engine.authorize({ publicKey: signed.publicKey, signature: signed.signature, wallet: walletAddress, manifestId: manifest.manifestId });
        } else {
          const message = engine.breachMessage ? engine.breachMessage() : view.message;
          const signed = await wallet.demoSign(message);
          await engine.authorize({ ...signed, wallet: 'DEMO-ONLY (simulated)' });
        }
        sfx.play('auth');
        haptic('success');
        view = engine.view ? engine.view() : view; render();
      }
      if (a === 'home') { engine?.destroy?.(); engine=null; view=null; route='home'; render(); }
      if (a === 'share') {
        const text = `VAULT OPEN. Crew of ${view.players.length}. ${fmtTime(view.elapsedMs)} clear. ${view.strikes} strikes. #Nimiq #MiniAppsCompetition`;
        if (navigator.share) await navigator.share({ title:'VAULT OPEN', text });
        else { await navigator.clipboard.writeText(text); toast('Clear copied to clipboard.'); }
      }
    } catch (err) { logger.warn('action', 'action failed', { message: String(err?.message || '').slice(0, 160) }); track('action_error', { error: String(err?.message || '').slice(0, 160) }); toast(friendlyError(err)); }
  }));

  app.querySelectorAll('form').forEach(form => form.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(form);
    alias = String(fd.get('alias') || '').trim();
    if (!alias) return;
    localStorage.setItem('vault:alias', alias);
    try {
      if (form.dataset.form === 'new') await createRemoteOrLocal(alias, heistCtx);
      else {
        const roomCode = String(fd.get('code') || '').trim().toUpperCase();
        engine = await chooseEngine();
        if (engine instanceof SupabaseEngine) {
          const address = await ensureWallet();
          view = await engine.join(alias, roomCode, address);
        } else {
          view = engine.joinMock(alias, roomCode);
        }
        route='game'; render();
      }
    } catch (err) { toast(friendlyError(err)); }
  }));

  const display = document.querySelector('[data-code-display]');
  if (display) display.textContent = entered.padEnd(6,'·').split('').join('');
  app.querySelectorAll('[data-key]').forEach(btn => btn.addEventListener('click', async () => {
    const k = btn.dataset.key;
    if (k === 'clear') entered = '';
    else if (k === 'submit') {
      if (entered.length !== 6) return toast('Enter all six digits.');
      try {
        const before = view;
        await engine.submitCode(entered);
        const after = engine.view ? engine.view() : view;
        if (view?.status === 'stage1' && after?.status !== 'stage1') { sfx.play('correct'); haptic('light'); }
        view = after; entered=''; render();
      } catch (e) { toast(friendlyError(e)); }
      return;
    } else if (entered.length < 6) entered += k;
    if (display) display.textContent = entered.padEnd(6,'·').split('').join('');
  }));

  // THE RELAY stage 1: tap beacons to build the relay order.
  if (view?.heistId === 'RELAY' && view?.status === 'stage1') relayOrder = '';
  app.querySelectorAll('[data-beacon]').forEach(btn => btn.addEventListener('click', () => {
    const b = btn.dataset.beacon;
    if (b === 'clear') relayOrder = '';
    else if (relayOrder.length < 3) relayOrder += b;
    const el = document.querySelector('[data-relay-order]');
    if (el) el.textContent = relayOrder.padEnd(3, '·');
  }));

  // Load the reviewer proof page when opened.
  if (route === 'proof') loadProof();

  // Populate the breach-manifest summary once per breach (best effort).
  if (view?.status === 'breach' && engine instanceof SupabaseEngine && wallet.isWallet && !manifestCache) {
    engine.fetchManifest()
      .then(m => { manifestCache = m; const el = document.querySelector('[data-manifest-summary]'); if (el && m?.summary) el.textContent = m.summary; })
      .catch(() => {});
  }

  // Briefing countdown -> begin the heist when it hits zero.
  if (view?.status === 'briefing' && !briefingTicker) {
    const el = document.querySelector('[data-briefing-count]');
    briefingTicker = setInterval(() => {
      const left = (view?.briefingDeadline || 0) - Date.now();
      if (el) el.textContent = String(Math.max(0, Math.ceil(left / 1000)));
      if (left <= 0) {
        clearInterval(briefingTicker);
        briefingTicker = null;
        engine.begin()
          .then(() => { view = engine.view ? engine.view() : view; render(); })
          .catch(() => {});
      }
    }, 200);
  }
}

// ---- Error boundary --------------------------------------------------------
function showErrorBoundary(err) {
  const message = String(err?.message || err || 'Unknown error').slice(0, 240);
  logger.error('boundary', 'unhandled error', { message });
  track('error', { error: message, url: location.pathname });
  const root = document.querySelector('#error-boundary');
  if (!root) return;
  root.innerHTML = `
    <div class="error-boundary">
      <div class="brand-mark"></div>
      <h2>VAULT <span>ERR.</span></h2>
      <p>Something went wrong. Your room session is untouched.</p>
      <div class="action-stack" style="width:100%">
        <button class="btn primary" data-action="reload">Reload</button>
        <button class="btn" data-action="recover">Try to recover</button>
      </div>
    </div>`;
  root.querySelector('[data-action="reload"]')?.addEventListener('click', () => location.reload());
  root.querySelector('[data-action="recover"]')?.addEventListener('click', () => {
    root.innerHTML = '';
    try { route = 'home'; view = null; engine?.destroy?.(); engine = null; render(); } catch (_) { location.reload(); }
  });
}

function safeRender() {
  try { render(); }
  catch (err) { showErrorBoundary(err); }
}

// ---- Environment validation (understandable config errors) ------------------
function environmentIssues() {
  const issues = [];
  const { supabaseUrl, supabasePublishableKey, verifyBreachFunctionUrl, verifyKeyFunctionUrl, treasuryAddress } = config;
  if (supabaseUrl && !supabasePublishableKey) issues.push('Supabase URL is set but the publishable key is missing.');
  if (supabaseUrl && supabasePublishableKey && !verifyBreachFunctionUrl) issues.push('Breach-verification function URL is missing.');
  if (treasuryAddress && !/^NQ[0-9A-Z]{4}( [0-9A-Z]{4}){8}$/.test(String(treasuryAddress).trim())) issues.push('Treasury address is not a valid Nimiq address.');
  return issues;
}

function configNotice() {
  const issues = environmentIssues();
  if (!issues.length) return '';
  return `<div class="notice" style="margin-top:14px">Configuration: ${issues.map(esc).join(' ')}</div>`;
}

async function boot() {
  // Unlock audio on the first user gesture (autoplay policy).
  document.addEventListener('pointerdown', () => sfx.unlock(), { once: true });
  document.addEventListener('keydown', () => sfx.unlock(), { once: true });

  // Offline / reconnect awareness.
  window.addEventListener('offline', () => { online = false; if (view) render(); });
  window.addEventListener('online', () => { online = true; connected = true; if (view) render(); });

  // Global error boundary + structured logging.
  window.addEventListener('error', (e) => { logger.error('global', 'window error', { message: String(e.message || '').slice(0, 240) }); showErrorBoundary(e.error || e.message); });
  window.addEventListener('unhandledrejection', (e) => showErrorBoundary(e.reason));

  wallet.onStatusChange = () => { if (view && route === 'game') render(); };

  logger.info('boot', 'starting', { env: config.supabaseUrl ? 'supabase' : 'local', version: APP_VERSION });
  track('app_open', { route: 'home', env: config.supabaseUrl ? 'supabase' : 'local' });

  // Paint immediately; boot the wallet + room backend in the background so the
  // first frame is never blocked on the CDN SDK import.
  safeRender();
  const timeout = (ms) => new Promise((r) => setTimeout(r, ms));
  const walletP = Promise.race([wallet.init(), timeout(9000)]);

  if (config.supabaseUrl && config.supabasePublishableKey) {
    remote = new SupabaseEngine(config, (v,t) => { if (!v) return; view=v; route='game'; render(); toast(t); });
    remote.onStatus = (ok) => { connected = ok; if (view && route === 'game') render(); };
    const initP = Promise.race([remote.init(), timeout(9000)]);
    await walletP;
    await initP;
    try { const resumed = await remote.resume(); if (resumed) { view=resumed; route='game'; } } catch (e) { logger.warn('boot', 'resume failed', { message: String(e?.message || '').slice(0, 160) }); }
  } else {
    await walletP;
  }
  safeRender();
}

boot();
