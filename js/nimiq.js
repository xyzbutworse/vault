// Nimiq Pay wallet bridge.
//
// Rules enforced here:
//   * `sign()` ONLY works when a real Nimiq Pay provider is present. It never
//     fabricates a signature. Browser-demo mode is a separate, explicit path
//     (`demoSign`) whose output is clearly marked `mock:true` and is never
//     sent to the breach-verification backend.
//   * Provider detection is safe (single in-flight init, generous timeout,
//     falls back to browser-demo only when no provider is injected).
//   * Every failure is a typed WalletError with a stable code so the UI can
//     handle permission-denied, unsupported environment, disconnects, account
//     changes and user cancellations distinctly.

export class WalletError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WalletError';
    this.code = code;
  }
}

export const WALLET_CODES = {
  UNSUPPORTED_ENVIRONMENT: 'UNSUPPORTED_ENVIRONMENT',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  NO_ACCOUNT: 'NO_ACCOUNT',
  CANCELLED: 'CANCELLED',
  DISCONNECTED: 'DISCONNECTED',
  WALLET_CHANGED: 'WALLET_CHANGED',
};

export function shortAddress(address, head = 6, tail = 4) {
  if (!address) return '';
  const compact = String(address).replace(/\s+/g, '');
  if (compact.length <= head + tail) return compact;
  return `${compact.slice(0, head)}…${compact.slice(-tail)}`;
}

// Best-effort classification of SDK errors (the SDK may reject the promise or
// resolve with `{ error: { type, message } }`).
function classify(message = '', type = '') {
  const text = `${type} ${message}`;
  if (/denied/i.test(text)) return new WalletError(WALLET_CODES.PERMISSION_DENIED, message || 'Wallet permission was denied.');
  if (/cancel|abort|reject/i.test(text)) return new WalletError(WALLET_CODES.CANCELLED, message || 'The wallet request was cancelled.');
  return new WalletError(WALLET_CODES.CANCELLED, message || 'The wallet request did not complete.');
}

export class NimiqBridge {
  constructor() {
    this.provider = null;
    this.mode = 'browser-demo'; // 'nimiq-pay' | 'browser-demo'
    this.address = null;
    this.providerDead = false;
    this.onStatusChange = null;
    this._initPromise = null;
  }

  get isWallet() {
    return this.mode === 'nimiq-pay' && Boolean(this.provider) && !this.providerDead;
  }

  get isDemo() {
    return this.mode === 'browser-demo';
  }

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      try {
        const sdk = await import('https://esm.sh/@nimiq/mini-app-sdk');
        this.provider = await sdk.init({ timeout: 10000 });
        this.provider.on?.('disconnect', () => {
          this.providerDead = true;
          this.onStatusChange?.('disconnect');
        });
        this.provider.on?.('connect', () => {
          this.providerDead = false;
          this.onStatusChange?.('connect');
        });
        this.mode = 'nimiq-pay';
      } catch (_) {
        this.provider = null;
        this.mode = 'browser-demo';
      }
      return this;
    })();
    return this._initPromise;
  }

  async connect() {
    if (!this.provider) {
      throw new WalletError(WALLET_CODES.UNSUPPORTED_ENVIRONMENT, 'No Nimiq Pay provider. Open VAULT inside Nimiq Pay to connect a wallet.');
    }
    let accounts;
    try {
      accounts = await this.provider.listAccounts();
    } catch (err) {
      throw classify(err?.message);
    }
    if (accounts?.error) throw classify(accounts.error.message, accounts.error.type);
    this.providerDead = false;
    this.address = accounts?.[0] || null;
    if (!this.address) throw new WalletError(WALLET_CODES.NO_ACCOUNT, 'No Nimiq account was shared.');
    return this.address;
  }

  // Re-read the account after a disconnect or to surface a wallet change.
  async refreshAccount() {
    if (!this.provider) throw new WalletError(WALLET_CODES.UNSUPPORTED_ENVIRONMENT, 'No Nimiq Pay provider.');
    try {
      this.provider.disconnect?.();
    } catch (_) {}
    this.providerDead = false;
    return this.connect();
  }

  // Best-effort pre-flight before signing. The SDK caches accounts, so the
  // authoritative "wallet changed" check happens server-side (WRONG_SIGNER).
  async checkAccount() {
    if (!this.provider) throw new WalletError(WALLET_CODES.UNSUPPORTED_ENVIRONMENT, 'No Nimiq Pay provider.');
    let accounts;
    try {
      accounts = await this.provider.listAccounts();
    } catch (err) {
      throw new WalletError(WALLET_CODES.DISCONNECTED, err?.message || 'Wallet is unavailable.');
    }
    if (accounts?.error) throw new WalletError(WALLET_CODES.DISCONNECTED, accounts.error.message || 'Wallet is unavailable.');
    const current = accounts?.[0] || null;
    if (this.address && current && current !== this.address) {
      this.address = current;
      throw new WalletError(WALLET_CODES.WALLET_CHANGED, 'The connected Nimiq account changed.');
    }
    return current;
  }

  async consensus() {
    if (!this.isWallet) return { ready: true, height: 0, mock: true };
    const [ready, height] = await Promise.all([
      this.provider.isConsensusEstablished(),
      this.provider.getBlockNumber(),
    ]);
    return { ready, height, mock: false };
  }

  // Real Nimiq Pay signature. Throws in demo mode — never fabricates.
  async sign(message) {
    if (!this.isWallet) {
      throw new WalletError(WALLET_CODES.UNSUPPORTED_ENVIRONMENT, 'A Nimiq Pay wallet is required to sign the breach. Browser demo cannot produce wallet proofs.');
    }
    let result;
    try {
      result = await this.provider.sign(message);
    } catch (err) {
      throw classify(err?.message);
    }
    if (result?.error) throw classify(result.error.message, result.error.type);
    return result; // { publicKey, signature } hex strings
  }

  // Explicitly fake, for the solo demo only. Never sent to the backend.
  async demoSign(message) {
    const bytes = new TextEncoder().encode(`${message}:DEMO:${crypto.randomUUID()}`);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return { publicKey: hex.slice(0, 64), signature: hex.slice(0, 128).padEnd(128, '0'), mock: true, demo: true };
  }

  // Send a Heist Key purchase. Returns the on-chain transaction hash, which
  // the backend re-verifies before issuing any entitlement. The data payload
  // identifies the key request: VAULT:KEY:<PACK>:<id>.
  async buyHeistKey({ recipient, pack, id, nim = 1 }) {
    if (!this.provider) throw new WalletError(WALLET_CODES.UNSUPPORTED_ENVIRONMENT, 'Open VAULT inside Nimiq Pay to buy a Heist Key.');
    if (!recipient) throw new Error('Treasury address is not configured.');
    const data = `VAULT:KEY:${String(pack).toUpperCase()}:${String(id).replace(/\s+/g, '')}`;
    let result;
    try {
      result = await this.provider.sendBasicTransactionWithData({
        recipient,
        value: Math.round(nim * 100_000),
        data,
      });
    } catch (err) {
      throw classify(err?.message);
    }
    if (result?.error) throw classify(result.error.message, result.error.type);
    return { txHash: result, data }; // the wallet returns the transaction hash
  }
}