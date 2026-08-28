// THE BLACKBOX — local solo engine (browser DEMO).
//
// Mirrors the server-authoritative game (see supabase/migrations/0003):
//   lobby -> briefing -> stage1 (access code) -> stage2 (security grid)
//   -> breach -> opened / failed
// The puzzle is deterministically seeded from the room id (mulberry32) so a
// room always reproduces the same heist, exactly like the Postgres generator.
// Everything here is explicitly simulated: authorizations are `mock`, the view
// is `backend:'local'`, and the UI labels the whole thing DEMO. It never talks
// to the breach backend.

const ROLE_META = {
  CIPHER: { symbol: '△', label: 'Cipher', tool: 'CALIBRATE' },
  SWITCH: { symbol: '○', label: 'Switch', tool: 'REROUTE' },
  GHOST: { symbol: '□', label: 'Ghost', tool: 'DECRYPT' },
};

const NAMES = ['Mara', 'Kade'];

// Deterministic PRNG + hash so a room id always yields the same puzzle.
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function genPuzzle(seedStr, heist = 'BLACKBOX') {
  const rand = mulberry32(fnv1a(seedStr + ':' + heist));
  const ri = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

  if (heist === 'RELAY') {
    const vals = [1, 2, 3, 4, 5, 6, 7, 8, 9].sort(() => rand() - 0.5).slice(0, 3);
    const ring = ['A', 'B', 'C'];
    for (let i = ring.length - 1; i > 0; i--) { const j = ri(0, i); [ring[i], ring[j]] = [ring[j], ring[i]]; }
    const roleOrder = ['GHOST', 'SWITCH', 'CIPHER'];
    for (let i = roleOrder.length - 1; i > 0; i--) { const j = ri(0, i); [roleOrder[i], roleOrder[j]] = [roleOrder[j], roleOrder[i]]; }
    const links = {};
    for (let i = 0; i < 3; i++) {
      const prev = i === 0 ? vals[2] : vals[i - 1];
      links[ring[i]] = { input: prev, output: vals[i] };
    }
    const handshakes = [];
    for (let i = 0; i < 3; i++) handshakes.push({ sender: roleOrder[i], receiver: roleOrder[(i + 1) % 3] });
    return { type: 'relay', ring, values: vals, links, roleOrder, handshakes };
  }

  const ghost = [ri(0, 9), ri(0, 9), ri(0, 9)];
  const offsets = [ri(1, 9), ri(1, 9), ri(1, 9)];
  const slots = [1, 3, 5];
  for (let i = slots.length - 1; i > 0; i--) {
    const j = ri(0, i);
    [slots[i], slots[j]] = [slots[j], slots[i]];
  }
  const letters = { A: slots[0], B: slots[1], C: slots[2] };
  let code = '';
  for (let i = 1; i <= 6; i++) {
    const li = slots.indexOf(i);
    if (li >= 0) code += String(ghost[li]);
    else {
      const hotLi = slots.indexOf(i - 1);
      code += String((ghost[hotLi] + offsets[i / 2 - 1]) % 10);
    }
  }
  const nodes = ['B2', 'C1', 'B1', 'A1', 'A2', 'C2'];
  for (let i = nodes.length - 1; i > 0; i--) {
    const j = ri(0, i);
    [nodes[i], nodes[j]] = [nodes[j], nodes[i]];
  }
  const roles = ['GHOST', 'SWITCH', 'CIPHER', 'GHOST', 'SWITCH', 'CIPHER'];
  for (let i = roles.length - 1; i > 0; i--) {
    const j = ri(0, i);
    [roles[i], roles[j]] = [roles[j], roles[i]];
  }
  return { type: 'blackbox', code, hot: [1, 3, 5], cold: [2, 4, 6], offsets, letters, ghost: ghost.map(String), grid: { nodes, roles } };
}

function clueFor(role, pz) {
  if (pz.type === 'relay') {
    const pos = pz.roleOrder.indexOf(role);
    const beacon = pz.ring[pos];
    return { type: 'link', beacon, input: pz.links[beacon].input, output: pz.links[beacon].output };
  }
  if (role === 'GHOST') {
    return { type: 'fragment', pairs: [['A', pz.ghost[0]], ['B', pz.ghost[1]], ['C', pz.ghost[2]]] };
  }
  if (role === 'SWITCH') {
    return { type: 'routing', map: [['A', `slot ${pz.letters.A}`], ['B', `slot ${pz.letters.B}`], ['C', `slot ${pz.letters.C}`]], cold: pz.cold };
  }
  return {
    type: 'key',
    steps: [
      ['slot 2', 'slot 1', `+${pz.offsets[0]}`],
      ['slot 4', 'slot 3', `+${pz.offsets[1]}`],
      ['slot 6', 'slot 5', `+${pz.offsets[2]}`],
    ],
    order: 'Assemble slots 1 through 6.',
  };
}

export class LocalEngine {
  constructor(onChange) {
    this.onChange = onChange;
    this.room = null;
    this.player = null;
    this.timer = null;
    this._timers = [];
    this.manifest = null;
  }

  create(alias = 'You', { soloBots = false, roomCode, heist = 'BLACKBOX' } = {}) {
    const id = crypto.randomUUID();
    const pz = genPuzzle(id, heist);
    const players = [{ id: crypto.randomUUID(), alias, role: 'CIPHER', ready: true, wallet: null, authorized: false }];
    if (soloBots) {
      players.push({ id: crypto.randomUUID(), alias: NAMES[0], role: 'SWITCH', ready: true, bot: true, authorized: false });
      players.push({ id: crypto.randomUUID(), alias: NAMES[1], role: 'GHOST', ready: true, bot: true, authorized: false });
    }
    this.room = {
      id, code: roomCode || Math.random().toString(36).slice(2, 8).toUpperCase(), status: 'lobby',
      heist, players, requiredPlayers: 3, puzzle: pz, stage: 0, sequenceIndex: 0, strikes: 0,
      startedAt: null, briefingAt: null, breachDeadline: null, openedAt: null, failReason: null,
      relayPresses: [],
    };
    this.player = players[0];
    this.emit();
    return this.view();
  }

  addBot() {
    if (!this.room || this.room.players.length >= 3) return;
    const role = ['CIPHER', 'SWITCH', 'GHOST'].find((r) => !this.room.players.some((p) => p.role === r));
    this.room.players.push({ id: crypto.randomUUID(), alias: NAMES[this.room.players.length - 1] || 'Crew', role, ready: true, bot: true, authorized: false });
    this.emit();
  }

  start() {
    if (this.room.players.length < 3) throw new Error('You need a crew of three.');
    this.room.status = 'briefing';
    this.room.stage = 0;
    this.room.startedAt = Date.now();
    this.room.briefingAt = Date.now();
    this.emit('Briefing. Assemble your crew.');
    return this.view();
  }

  async begin() {
    if (this.room.status !== 'briefing') return this.view();
    this.room.status = 'stage1';
    this.room.stage = 1;
    this.emit('Access code live.');
    return this.view();
  }

  submitCode(value) {
    if (this.room.status !== 'stage1') return;
    const pz = this.room.puzzle;
    if (pz.type === 'relay') {
      const ring = pz.ring.join('');
      const ok = /^[ABC]{3}$/.test(value) && (ring + ring).includes(value);
      if (ok) {
        this.room.status = 'stage2';
        this.room.stage = 2;
        this.room.sequenceIndex = 0;
        this.room.relayPresses = [];
        this.emit('Chain accepted. Relay live.');
        this.runBots();
        return true;
      }
      this.strike('Wrong relay order. Security noticed.');
      return false;
    }
    if (value === pz.code) {
      this.room.status = 'stage2';
      this.room.stage = 2;
      this.room.sequenceIndex = 0;
      this.emit('Code accepted. Security grid online.');
      this.runBots();
      return true;
    }
    this.strike('Wrong code. Security noticed.');
    return false;
  }

  pressGrid() {
    if (this.room.status !== 'stage2') return;
    const pz = this.room.puzzle;
    if (pz.type === 'relay') {
      const hs = pz.handshakes[this.room.sequenceIndex];
      if (!hs) return;
      const involved = hs.sender === this.player.role || hs.receiver === this.player.role;
      const already = this.room.relayPresses.includes(this.player.role);
      if (!involved || already) {
        this.strike('Wrong relay press. One strike.');
        return false;
      }
      this.room.relayPresses.push(this.player.role);
      if (this.room.relayPresses.length >= 2) {
        this.room.sequenceIndex += 1;
        this.room.relayPresses = [];
        this.emit(`Relay step ${this.room.sequenceIndex}/3 passed.`);
        if (this.room.sequenceIndex >= pz.handshakes.length) this.beginBreach();
        else this.runBots();
      } else {
        this.emit(`Relay step ${this.room.sequenceIndex + 1}/3 — ${this.room.relayPresses.length}/2 linked.`);
      }
      return true;
    }
    const expected = pz.grid.roles[this.room.sequenceIndex];
    if (expected === this.player.role) {
      this.room.sequenceIndex += 1;
      this.emit(`Grid advance — ${pz.grid.nodes[this.room.sequenceIndex - 1]} cleared.`);
      if (this.room.sequenceIndex >= pz.grid.roles.length) this.beginBreach();
      else this.runBots();
      return true;
    }
    this.strike('Wrong node. One strike.');
    return false;
  }

  strike(message) {
    this.room.strikes += 1;
    if (this.room.strikes >= 3) {
      this.room.status = 'failed';
      this.room.failReason = 'strikes';
      this.emit('MISSION FAILED — security triggered.');
      return;
    }
    this.emit(message);
  }

  runBots() {
    clearTimeout(this.timer);
    if (!this.room || this.room.status !== 'stage2') return;
    const pz = this.room.puzzle;
    if (pz.type === 'relay') {
      const hs = pz.handshakes[this.room.sequenceIndex];
      if (!hs) return;
      const pendingBots = this.room.players.filter((p) =>
        p.bot && (p.role === hs.sender || p.role === hs.receiver) && !this.room.relayPresses.includes(p.role));
      if (!pendingBots.length) return;
      this.timer = setTimeout(() => {
        if (this.room.status !== 'stage2') return;
        const bot = pendingBots[0];
        this.room.relayPresses.push(bot.role);
        if (this.room.relayPresses.length >= 2) {
          this.room.sequenceIndex += 1;
          this.room.relayPresses = [];
          this.emit(`${bot.alias} passed relay step ${this.room.sequenceIndex}/3.`);
          if (this.room.sequenceIndex >= pz.handshakes.length) this.beginBreach();
          else this.runBots();
        } else {
          this.emit(`${bot.alias} linked relay step ${this.room.sequenceIndex + 1}.`);
          this.runBots();
        }
      }, 800);
      this._timers.push(this.timer);
      return;
    }
    const expected = pz.grid.roles[this.room.sequenceIndex];
    const bot = this.room.players.find((p) => p.role === expected && p.bot);
    if (!bot) return;
    this.timer = setTimeout(() => {
      if (this.room.status !== 'stage2') return;
      this.room.sequenceIndex += 1;
      if (this.room.sequenceIndex >= pz.grid.roles.length) this.beginBreach();
      else { this.emit(`${bot.alias} cleared ${pz.grid.nodes[this.room.sequenceIndex - 1]}.`); this.runBots(); }
    }, 850);
    this._timers.push(this.timer);
  }

  async beginBreach() {
    this.room.status = 'breach';
    this.room.stage = 3;
    this.room.breachDeadline = Date.now() + 30_000;
    const nonce = crypto.randomUUID();
    const crew = this.room.players.map((p) => p.wallet || `DEMO:${p.alias}`).join('|');
    const issued = Date.now();
    const expires = issued + 30_000;
    const pzHash = await sha256Hex(JSON.stringify(this.room.puzzle));
    this.manifest = [
      'VAULT BREACH v1',
      `Heist: ${this.room.heist}`,
      `Room: ${this.room.code}`,
      `RoomId: ${this.room.id}`,
      `Crew: ${crew}`,
      'Stage: 3',
      `Puzzle: ${pzHash}`,
      `Strikes: ${this.room.strikes}`,
      `Nonce: ${nonce}`,
      `Issued: ${issued}`,
      `Expires: ${expires}`,
    ].join('\n');
    this.emit('Circuit clean. Authorize the breach.');
    this.room.players.filter((p) => p.bot).forEach((p, idx) => {
      const t = setTimeout(() => { p.authorized = true; p.authorization = { mock: true }; this.emit(`${p.alias} authorized.`); this.checkOpen(); }, 1400 + idx * 900);
      this._timers.push(t);
    });
  }

  breachMessage() { return this.manifest || ''; }

  authorize({ publicKey, signature, wallet, mock }) {
    this.player.authorized = true;
    this.player.authorization = { publicKey, signature, mock: Boolean(mock) };
    this.player.wallet = wallet || this.player.wallet;
    this.emit('Your authorization is sealed.');
    this.checkOpen();
  }

  checkOpen() {
    if (this.room.players.length >= 3 && this.room.players.every((p) => p.authorized)) {
      this.room.status = 'opened';
      this.room.openedAt = Date.now();
      this.emit('VAULT OPEN');
    }
  }

  view() {
    if (!this.room) return null;
    const p = this.player;
    const pz = this.room.puzzle;
    const idx = this.room.sequenceIndex;
    const isRelay = pz.type === 'relay';
    let relayData = null;
    let myTool = null;
    let myNodes = [];
    if (isRelay) {
      const sendSteps = [];
      const recvSteps = [];
      pz.handshakes.forEach((hs, i) => {
        if (hs.sender === p.role) sendSteps.push(i + 1);
        if (hs.receiver === p.role) recvSteps.push(i + 1);
      });
      relayData = {
        step: idx,
        sendSteps,
        recvSteps,
        stepSender: idx < pz.handshakes.length ? pz.handshakes[idx].sender : null,
        stepReceiver: idx < pz.handshakes.length ? pz.handshakes[idx].receiver : null,
        presses: this.room.relayPresses,
      };
      myTool = 'RELAY';
    } else {
      myTool = ROLE_META[p.role].tool;
      myNodes = pz.grid.nodes.filter((_, i) => pz.grid.roles[i] === p.role);
    }
    return {
      backend: 'local', roomCode: this.room.code, status: this.room.status, stage: this.room.stage,
      requiredPlayers: this.room.requiredPlayers,
      heistId: this.room.heist, failReason: this.room.failReason,
      crewClears: 0,
      players: this.room.players.map(({ authorization, ...x }) => ({ ...x, demo: Boolean(authorization?.mock) })),
      player: { ...p }, strikes: this.room.strikes,
      role: p.role, roleMeta: ROLE_META[p.role],
      clue: clueFor(p.role, pz),
      crewIntel: this.room.players.filter((x) => x.bot).map((x) => ({ alias: x.alias, role: x.role, clue: clueFor(x.role, pz) })),
      grid: isRelay
        ? { nodes: [], armedNode: null, armedIndex: idx, cleared: [] }
        : {
            nodes: pz.grid.nodes,
            armedNode: idx < pz.grid.roles.length ? pz.grid.nodes[idx] : null,
            armedIndex: idx,
            cleared: pz.grid.nodes.slice(0, idx),
          },
      relay: relayData,
      myTool,
      myNodes,
      sequenceIndex: idx,
      mySymbol: ROLE_META[p.role].symbol,
      breachDeadline: this.room.breachDeadline,
      briefingDeadline: this.room.briefingAt ? this.room.briefingAt + 3000 : null,
      objective: isRelay
        ? 'Match the relay chain, then pass the signal around the ring together.'
        : 'Reconstruct the access code, clear the security grid, then authorize the breach together.',
      elapsedMs: this.room.openedAt && this.room.startedAt ? this.room.openedAt - this.room.startedAt : (this.room.startedAt ? Date.now() - this.room.startedAt : 0),
      message: this.manifest || '',
    };
  }

  emit(toast) { this.onChange?.(this.view(), toast); }

  destroy() {
    clearTimeout(this.timer);
    this._timers.forEach(clearTimeout);
    this._timers = [];
    this.room = null;
    this.player = null;
  }
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}