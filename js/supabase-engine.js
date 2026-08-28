export class SupabaseEngine {
  constructor(config, onChange) {
    this.config = config;
    this.onChange = onChange;
    this.client = null;
    this.session = JSON.parse(localStorage.getItem('vault:session') || 'null');
    this.channel = null;
    this.poller = null;
    this.pinger = null;
    this.lastView = null;
    this.onStatus = null;
    this._fails = 0;
    this._lastKey = '';
  }

  async init() {
    const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
    this.client = createClient(this.config.supabaseUrl, this.config.supabasePublishableKey, {
      auth: { persistSession: false },
    });
    return this;
  }

  get configured() { return Boolean(this.config.supabaseUrl && this.config.supabasePublishableKey); }

  async create(alias, wallet, heist = 'BLACKBOX') {
    const { data, error } = await this.client.rpc('vault_create_room', { p_alias: alias, p_wallet: wallet || null, p_heist: heist });
    if (error) throw error;
    this.saveSession(data);
    await this.subscribe(data.room_code);
    await this.broadcast();
    return this.refresh();
  }

  async join(alias, roomCode, wallet) {
    const { data, error } = await this.client.rpc('vault_join_room', { p_code: roomCode.toUpperCase(), p_alias: alias, p_wallet: wallet || null });
    if (error) throw error;
    this.saveSession(data);
    await this.subscribe(data.room_code);
    await this.broadcast();
    return this.refresh();
  }

  saveSession(data) {
    this.session = { roomCode: data.room_code, playerToken: data.player_token };
    localStorage.setItem('vault:session', JSON.stringify(this.session));
  }

  async resume() {
    if (!this.session) return null;
    await this.subscribe(this.session.roomCode);
    return this.refresh();
  }

  async subscribe(code) {
    if (this.channel) this.client.removeChannel(this.channel);
    this.channel = this.client.channel(`vault:${code}`)
      .on('broadcast', { event: 'refresh' }, () => this.refresh().catch(() => {}))
      .subscribe();
    clearInterval(this.poller);
    this.poller = setInterval(() => this.refresh().catch(() => {}), 2000);
    clearInterval(this.pinger);
    this.pinger = setInterval(() => this.ping().catch(() => {}), 5000);
  }

  async ping() {
    if (!this.session) return;
    await this.client.rpc('vault_ping', { p_code: this.session.roomCode, p_token: this.session.playerToken });
  }

  async broadcast() {
    try {
      await this.channel?.send({ type: 'broadcast', event: 'refresh', payload: { at: Date.now() } });
    } catch (_) {}
  }

  async refresh() {
    if (!this.session) return null;
    const { data, error } = await this.client.rpc('vault_get_view', { p_code: this.session.roomCode, p_token: this.session.playerToken });
    if (error) {
      this._fails += 1;
      if (this._fails >= 3) this.onStatus?.(false);
      throw error;
    }
    this._fails = 0;
    this.onStatus?.(true);
    this.lastView = data;
    // Only re-render when something actually changed (cuts polling churn).
    const key = viewKey(data);
    if (key !== this._lastKey) {
      this._lastKey = key;
      this.onChange?.(data);
    }
    return data;
  }

  async action(type, payload = {}) {
    const { data, error } = await this.client.rpc('vault_action', {
      p_code: this.session.roomCode,
      p_token: this.session.playerToken,
      p_action: type,
      p_payload: payload,
    });
    if (error) throw error;
    await this.broadcast();
    return this.refresh();
  }

  // Entitlement check (public info about the wallet's verified keys).
  async hasKey(wallet, pack) {
    const { data, error } = await this.client.rpc('vault_has_key', { p_wallet: wallet, p_pack: pack });
    if (error) throw error;
    return Boolean(data);
  }

  // Ask the backend to verify a Heist Key purchase on-chain. Pollable:
  // returns { status: 'pending'|'verified'|'rejected', entitlement, reason }.
  async verifyKeyPurchase({ txHash, wallet, pack }) {
    if (!this.config.verifyKeyFunctionUrl) throw new Error('Key verification function is not configured.');
    const res = await fetch(this.config.verifyKeyFunctionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txHash, wallet, pack }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(json?.error?.message || 'Purchase verification failed.');
      err.code = json?.error?.code;
      throw err;
    }
    return json;
  }

  start() { return this.action('start'); }
  begin() { return this.action('begin'); }
  submitCode(value) { return this.action('submit_code', { code: value }); }
  pressGrid() { return this.action('press_grid'); }

  // Fetch the canonical breach manifest the wallet must sign. The server
  // stores the exact text; the client only ever signs and echoes its id.
  async fetchManifest() {
    if (!this.session) return null;
    const { data, error } = await this.client.rpc('vault_get_manifest', {
      p_code: this.session.roomCode,
      p_token: this.session.playerToken,
    });
    if (error) throw error;
    return data; // { manifestId, canonical, manifest, summary }
  }

  async authorize({ publicKey, signature, wallet, manifestId }) {
    if (!this.config.verifyBreachFunctionUrl) {
      throw new Error('Breach verification function is not configured.');
    }
    const res = await fetch(this.config.verifyBreachFunctionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        roomCode: this.session.roomCode,
        playerToken: this.session.playerToken,
        publicKey,
        signature,
        manifestId,
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const code = json?.error?.code;
      const err = new Error(json?.error?.message || 'Authorization verification failed.');
      err.code = code;
      // A retry after a successful authorization is benign: refresh and let
      // the view settle on AUTHORIZED instead of surfacing an error.
      if (code === 'ALREADY_AUTHORIZED') {
        await this.broadcast();
        return this.refresh();
      }
      throw err;
    }
    await this.broadcast();
    return this.refresh();
  }

  destroy() {
    clearInterval(this.poller);
    clearInterval(this.pinger);
    if (this.channel) this.client.removeChannel(this.channel);
  }
}

// Cheap fingerprint of the visible room state; re-renders only on change.
function viewKey(d) {
  if (!d) return '';
  return [
    d.status, d.stage, d.strikes, d.sequenceIndex,
    (d.players || []).map((p) => `${p.authorized ? 1 : 0}${p.present ? 1 : 0}`).join(''),
    d.breachDeadline || 0,
    d.grid?.armedIndex ?? 0,
    d.relay?.step ?? 0,
    d.failReason || '',
  ].join('|');
}
