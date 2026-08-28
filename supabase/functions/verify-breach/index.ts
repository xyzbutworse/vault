// VAULT breach authorization — verify-breach Edge Function.
//
// The client only ever submits: roomCode, playerToken, publicKey, signature,
// manifestId. It NEVER sends the manifest text — the server reloads the ONE
// canonical manifest it stored at breach entry and verifies the signature
// against that exact text. Everything below is server-authoritative.
//
// Structured error codes returned as { error: { code, message } }:
//   INVALID_SIGNATURE   signature does not verify over the stored manifest
//   WRONG_SIGNER        public key does not derive to the crew member's wallet
//   MANIFEST_MISMATCH   client-supplied manifest id != stored manifest hash
//   MANIFEST_EXPIRED    the manifest's expiry timestamp has passed
//   BREACH_EXPIRED      the room's breach deadline has passed
//   ALREADY_AUTHORIZED  this crew member already authorized this breach
//   ROOM_NOT_READY      the room is not in an authorizable breach state
//   INVALID_SESSION     the player token does not resolve to a crew member
//   ROOM_NOT_FOUND      unknown room code
//   MISSING_PROOF       request body is missing required fields

import { createClient } from 'npm:@supabase/supabase-js@2';
import { BufferUtils, Hash, PublicKey, Signature } from 'npm:@nimiq/core';

const allowedOrigin = Deno.env.get('ALLOWED_ORIGIN') || '*';
const cors = (origin = allowedOrigin) => ({
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
});

// Nimiq message signing: sign(sha256("\x16Nimiq Signed Message:\n" + len + message)).
// Mirrored byte-for-byte in supabase/tests (see docs/NIMIQ-PROOF.md).
function verifySignedMessage(message: string, signatureHex: string, publicKeyHex: string): boolean {
  const signature = Signature.fromHex(signatureHex);
  const publicKey = PublicKey.fromHex(publicKeyHex);
  const prefix = '\x16Nimiq Signed Message:\n';
  const data = prefix + message.length + message;
  const hash = Hash.computeSha256(BufferUtils.fromUtf8(data));
  return publicKey.verify(signature, hash);
}

// Nimiq addresses are derived from the public key. This binds the signature to
// the wallet address the crew member shared at join time.
function signingKeyMatchesWallet(publicKeyHex: string, wallet: string): boolean {
  try {
    const derived = PublicKey.fromHex(publicKeyHex).toAddress().toUserFriendlyAddress();
    return Boolean(wallet) && derived === wallet;
  } catch {
    return false;
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

class HttpError extends Error {
  constructor(public code: string, message: string, public status: number) {
    super(message);
    this.name = 'HttpError';
  }
}

// Map custom SQLSTATE codes raised by vault_record_breach to API error codes.
const SQLSTATE_TO_CODE: Record<string, { code: string; status: number }> = {
  V0001: { code: 'ALREADY_AUTHORIZED', status: 409 },
  V0002: { code: 'BREACH_EXPIRED', status: 410 },
  V0003: { code: 'MANIFEST_MISMATCH', status: 400 },
  V0004: { code: 'ROOM_NOT_READY', status: 409 },
  V0005: { code: 'ROOM_NOT_READY', status: 409 },
  V0006: { code: 'INVALID_SESSION', status: 401 },
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors() });
  try {
    const body = await req.json();
    const { roomCode, playerToken, publicKey, signature, manifestId } = body ?? {};
    if (![roomCode, playerToken, publicKey, signature, manifestId].every((v) => typeof v === 'string' && v.length > 0)) {
      throw new HttpError('MISSING_PROOF', 'Missing breach proof fields.', 400);
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { persistSession: false } },
    );

    // 1. Reload the canonical manifest from the server. Never trust the client.
    const { data: room, error: roomError } = await supabase
      .from('vault_rooms')
      .select('id,code,status,breach_deadline,manifest,manifest_text,manifest_hash')
      .eq('code', roomCode.toUpperCase())
      .maybeSingle();
    if (roomError) throw roomError;
    if (!room) throw new HttpError('ROOM_NOT_FOUND', 'Room not found.', 404);
    if (!room.manifest_hash) throw new HttpError('ROOM_NOT_READY', 'No canonical manifest for this room.', 409);

    // 2. Reject expired / not-ready states.
    const deadline = room.breach_deadline ? new Date(room.breach_deadline).getTime() : 0;
    if (deadline && Date.now() > deadline) throw new HttpError('BREACH_EXPIRED', 'Breach window expired.', 410);
    const expiresAtMs = Number(room.manifest?.expiresAtMs ?? 0);
    if (expiresAtMs && Date.now() > expiresAtMs) throw new HttpError('MANIFEST_EXPIRED', 'Manifest expired.', 410);
    if (room.status === 'expired') throw new HttpError('ROOM_NOT_READY', 'Room expired.', 409);
    if (room.status !== 'breach') throw new HttpError('ROOM_NOT_READY', 'Breach is not active.', 409);

    // 3. Reject altered payloads: the identifier must match the stored hash.
    if (manifestId !== room.manifest_hash) throw new HttpError('MANIFEST_MISMATCH', 'Manifest does not match server state.', 400);

    // 4. Resolve the crew member by session token (hashed like the DB stores it).
    const tokenHash = await sha256Hex(playerToken);
    const { data: player, error: playerError } = await supabase
      .from('vault_players')
      .select('id,alias,wallet,authorized')
      .eq('room_id', room.id)
      .eq('token_hash', tokenHash)
      .maybeSingle();
    if (playerError) throw playerError;
    if (!player) throw new HttpError('INVALID_SESSION', 'Invalid crew token.', 401);
    if (player.authorized) throw new HttpError('ALREADY_AUTHORIZED', 'This crew member already authorized.', 409);

    // 5. The signer must belong to the room (key derives to the bound wallet).
    if (!signingKeyMatchesWallet(publicKey, player.wallet)) {
      throw new HttpError('WRONG_SIGNER', 'Signing key does not match the crew member wallet.', 400);
    }

    // 6. Cryptographically verify the signature over the STORED canonical text.
    if (!verifySignedMessage(room.manifest_text, signature, publicKey)) {
      throw new HttpError('INVALID_SIGNATURE', 'Invalid Nimiq signature.', 400);
    }

    // 7. Record atomically. Only this path can open the vault.
    const { data, error: recError } = await supabase.rpc('vault_record_breach', {
      p_code: roomCode,
      p_token: playerToken,
      p_public_key: publicKey,
      p_signature: signature,
      p_manifest_hash: manifestId,
    });
    if (recError) {
      const mapped = SQLSTATE_TO_CODE[recError.code as string];
      if (mapped) throw new HttpError(mapped.code, recError.message || 'Authorization failed.', mapped.status);
      throw new HttpError('AUTHORIZATION_FAILED', recError.message || 'Authorization failed.', 400);
    }

    return new Response(JSON.stringify(data), { headers: { ...cors(), 'content-type': 'application/json' } });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : 'INTERNAL';
    const message = error instanceof Error ? error.message : 'Verification failed.';
    return new Response(JSON.stringify({ error: { code, message } }), {
      status,
      headers: { ...cors(), 'content-type': 'application/json' },
    });
  }
});