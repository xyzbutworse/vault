// VAULT — Heist Key purchase verification (verify-key-purchase).
//
// A client-side "payment success" callback is NEVER trusted alone. This
// function reloads the transaction from the Nimiq chain and issues the
// entitlement only after verifying: recipient == treasury, sender == the
// requesting wallet, value >= price, and the attached data payload matches
// VAULT:KEY:RELAY:<wallet>. Purchases are idempotent by transaction hash.
//
// Env:
//   NIMIQ_RPC_URL            public Nimiq JSON-RPC (default rpc.nimiqwatch.com)
//   VAULT_TREASURY_ADDRESS   the treasury Nimiq address (required)
//   VAULT_RELAY_KEY_NIM      price in NIM (default 1)
//   VAULT_MIN_CONFIRMATIONS  confirmations required (default 1)

import { createClient } from 'npm:@supabase/supabase-js@2';

const allowedOrigin = Deno.env.get('ALLOWED_ORIGIN') || '*';
const cors = (origin = allowedOrigin) => ({
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
});

const NIMIQ_RPC_URL = Deno.env.get('NIMIQ_RPC_URL') || 'https://rpc.nimiqwatch.com';
const TREASURY = (Deno.env.get('VAULT_TREASURY_ADDRESS') || '').replace(/\s+/g, '');
const PRICE_LUNAS = Math.round(Number(Deno.env.get('VAULT_RELAY_KEY_NIM') || '1') * 100_000);
const MIN_CONFIRMATIONS = Number(Deno.env.get('VAULT_MIN_CONFIRMATIONS') || '1');
// Nimiq transactions are valid for ~120 blocks (about two hours). A payment
// that never reaches a block by then can be abandoned as canceled/not-found.
const PENDING_TTL_MS = Number(Deno.env.get('VAULT_PENDING_TTL_MS') || String(2 * 60 * 60 * 1000));

class HttpError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
    this.name = 'HttpError';
  }
}

function payloadFor(wallet: string): string {
  return `VAULT:KEY:RELAY:${String(wallet).replace(/\s+/g, '')}`;
}

function hexToUtf8(hex: string): string {
  const bytes = new Uint8Array((hex.length / 2) | 0);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return new TextDecoder().decode(bytes);
}

// The transaction data field is bytes; RPC responses expose it as hex. Decode
// defensively (hex, then base64, then treat as raw utf8).
function decodeData(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const s = String(raw);
  if (/^[0-9a-f]+$/i.test(s) && s.length % 2 === 0) {
    try {
      const decoded = hexToUtf8(s);
      if (!decoded.includes('\uFFFD')) return decoded;
    } catch { /* fall through */ }
  }
  try { return atob(s); } catch { /* fall through */ }
  return s;
}

async function rpc(method: string, params: unknown[]): Promise<any> {
  const res = await fetch(NIMIQ_RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
  });
  const json = await res.json();
  if (json?.error) {
    const err = new Error(json.error.data || json.error.message || method + ' failed');
    (err as any).code = json.error.code;
    throw err;
  }
  return json?.result;
}

// Pure decision function (mirrored in supabase/tests/nim-incentive.test.mjs).
function verifyPurchase(tx: any, wallet: string): { status: 'verified' | 'pending' | 'rejected'; reason?: string } {
  if (!tx) return { status: 'pending' };
  const blockNumber = tx.blockNumber ?? tx.blockHeight ?? null;
  if (blockNumber === null || blockNumber === undefined) return { status: 'pending' };
  const confirmations = Number(tx.confirmations ?? 0);
  if (confirmations < MIN_CONFIRMATIONS) return { status: 'pending' };

  const to = String(tx.to ?? tx.recipient ?? '').replace(/\s+/g, '');
  const from = String(tx.from ?? tx.sender ?? '').replace(/\s+/g, '');
  const value = Number(tx.value ?? 0);
  const data = decodeData(tx.senderData ?? tx.data ?? '');

  if (!TREASURY) throw new HttpError('NOT_CONFIGURED', 'Treasury is not configured.', 500);
  if (to !== TREASURY) return { status: 'rejected', reason: 'WRONG_RECIPIENT' };
  if (from !== wallet.replace(/\s+/g, '')) return { status: 'rejected', reason: 'WRONG_SENDER' };
  if (value < PRICE_LUNAS) return { status: 'rejected', reason: 'UNDERPAYMENT' };
  if (data !== payloadFor(wallet)) return { status: 'rejected', reason: 'WRONG_PAYLOAD' };
  return { status: 'verified' };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors() });
  try {
    const body = await req.json();
    const { txHash, wallet, pack } = body ?? {};
    if (![txHash, wallet, pack].every((v) => typeof v === 'string' && v.length > 0)) {
      throw new HttpError('MISSING_PROOF', 'Missing purchase fields.', 400);
    }
    if (pack !== 'RELAY') throw new HttpError('UNKNOWN_PACK', 'Unknown heist pack.', 400);
    if (!/^[0-9a-f]{64}$/i.test(txHash)) throw new HttpError('INVALID_TRANSACTION', 'Transaction hash must be 64 hex characters.', 400);

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { persistSession: false } },
    );

    // Idempotency: the same transaction hash is never processed twice. The
    // entitlement reported is always scoped to the REQUESTING wallet (a
    // different wallet re-using someone else's hash is never entitled).
    const { data: existing, error: existingError } = await supabase
      .from('vault_purchases')
      .select('*')
      .eq('tx_hash', txHash)
      .maybeSingle();
    if (existingError) throw existingError;
    if (existing) {
      // A stale pending (canceled/never-mined beyond the validity window) is
      // given one final chance on-chain, then abandoned as rejected.
      if (existing.status === 'pending' && existing.wallet === wallet) {
        const age = Date.now() - new Date(existing.created_at).getTime();
        if (age > PENDING_TTL_MS) {
          try {
            const result = await rpc('getTransactionByHash', [txHash]);
            const t = result && typeof result === 'object' && 'data' in result ? result.data : result;
            if (t?.blockNumber !== undefined && t?.blockNumber !== null) {
              const verdict = verifyPurchase(t, wallet);
              if (verdict.status !== 'pending') {
                await supabase.rpc('vault_record_purchase', {
                  p_tx_hash: txHash, p_wallet: wallet, p_amount_lunas: Number(t?.value ?? 0),
                  p_pack: 'RELAY', p_payload: payloadFor(wallet), p_status: verdict.status,
                  p_reject_reason: verdict.reason ?? null,
                  p_confirmed_at: verdict.status === 'verified' ? new Date().toISOString() : null,
                });
              }
            }
          } catch { /* keep pending */ }
          const re = await supabase.from('vault_purchases').select('*').eq('tx_hash', txHash).maybeSingle();
          if (re.data?.status === 'pending') {
            await supabase.rpc('vault_record_purchase', {
              p_tx_hash: txHash, p_wallet: wallet, p_amount_lunas: 0,
              p_pack: 'RELAY', p_payload: payloadFor(wallet), p_status: 'rejected',
              p_reject_reason: 'NOT_FOUND', p_confirmed_at: null,
            });
          }
        }
      }
      const final = await supabase.from('vault_purchases').select('*').eq('tx_hash', txHash).maybeSingle();
      return new Response(JSON.stringify({
        status: final.data?.status ?? existing.status,
        entitlement: (final.data?.status ?? existing.status) === 'verified' && (final.data?.wallet ?? existing.wallet) === wallet,
        reason: final.data?.reject_reason ?? existing.reject_reason,
        duplicate: true,
      }), { headers: { ...cors(), 'content-type': 'application/json' } });
    }

    // Reload from the chain.
    let tx: any = null;
    try {
      const result = await rpc('getTransactionByHash', [txHash]);
      tx = result && typeof result === 'object' && 'data' in result ? result.data : result;
    } catch (e: any) {
      if (e instanceof HttpError) throw e;
      // not found / not mined -> stays pending (also covers canceled payments,
      // which never appear on-chain and are abandoned after the validity window)
    }

    const verdict = verifyPurchase(tx, wallet);

    const amountLunas = Number(tx?.value ?? 0);
    const confirmedAt = verdict.status === 'verified' ? new Date().toISOString() : null;
    const { data: recorded, error: recError } = await supabase.rpc('vault_record_purchase', {
      p_tx_hash: txHash,
      p_wallet: wallet,
      p_amount_lunas: amountLunas,
      p_pack: 'RELAY',
      p_payload: payloadFor(wallet),
      p_status: verdict.status,
      p_reject_reason: verdict.reason ?? null,
      p_confirmed_at: confirmedAt,
    });
    if (recError) throw recError;

    const payload = {
      status: recorded.status,
      entitlement: recorded.status === 'verified',
      reason: recorded.reject_reason,
      duplicate: false,
    };
    return new Response(JSON.stringify(payload), { headers: { ...cors(), 'content-type': 'application/json' } });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : 'INTERNAL';
    const message = error instanceof Error ? error.message : 'Purchase verification failed.';
    return new Response(JSON.stringify({ error: { code, message } }), {
      status,
      headers: { ...cors(), 'content-type': 'application/json' },
    });
  }
});