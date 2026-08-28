// Generate deterministic known-good Nimiq signing fixtures.
//
// Deterministic: keys are derived from fixed entropy seeds through the Nimiq
// standard account derivation path, so the same fixture is produced every run.
// Signatures use the exact Nimiq message-signing scheme:
//   sign( sha256( "\x16Nimiq Signed Message:\n" + message.length + message ) )
//
// Run:  node generate-fixtures.mjs > fixtures/nimiq-signing-fixtures.json
import { MnemonicUtils, ExtendedPrivateKey, PublicKey, Signature, Hash, BufferUtils } from '@nimiq/core';

const PATH = "m/1234567'/1234567'/1234567'/1234567'/1234567'/1234567'/1234567'";

// Three distinct fixed entropy seeds (32 bytes -> 24-word mnemonics).
const SEEDS = [
  new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32]),
  new Uint8Array([33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64]),
  new Uint8Array([65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96]),
];

const SAMPLE_MESSAGE = [
  'VAULT BREACH v1',
  'Heist: BLACKBOX',
  'Room: ABCDEF',
  'RoomId: 550e8400-e29b-41d4-a716-446655440000',
  'Crew: NQ01 HOST HOST HOST HOST HOST HOST HOST HOST|NQ02 MIDD MIDD MIDD MIDD MIDD MIDD MIDD MIDD|NQ03 GHOS GHOS GHOS GHOS GHOS GHOS GHOS GHOS',
  'Stage: 3',
  'Puzzle: 0f9e2ad51e2f7c6c3b8f0d4c8e0d1b2a3c4d5e6f708192a3b4c5d6e7f8091a2b',
  'Strikes: 0',
  'Nonce: 00000000-0000-0000-0000-000000000000',
  'Issued: 1787900000000',
  'Expires: 1787900030000',
].join('\n');

function sign(message, priv, pub) {
  const data = '\x16Nimiq Signed Message:\n' + message.length + message;
  const hash = Hash.computeSha256(BufferUtils.fromUtf8(data));
  return Signature.create(priv, pub, hash).toHex();
}

const roles = ['cipher', 'switch', 'ghost'];
const players = SEEDS.map((seed, i) => {
  const mnemonic = MnemonicUtils.entropyToMnemonic(seed).join(' ');
  const ext = MnemonicUtils.mnemonicToExtendedPrivateKey(mnemonic);
  const account = ext.derivePath(PATH);
  const priv = account.privateKey;
  const pub = PublicKey.derive(priv);
  return {
    id: roles[i],
    mnemonic,
    publicKey: pub.toHex(),
    address: pub.toAddress().toUserFriendlyAddress(),
    signatureOfSample: sign(SAMPLE_MESSAGE, priv, pub),
  };
});

const fixture = {
  description: 'Deterministic known-good Nimiq signing fixtures for VAULT breach authorization.',
  scheme: 'sign(sha256("\\x16Nimiq Signed Message:\\n" + message.length + message))',
  derivationPath: PATH,
  sampleMessage: SAMPLE_MESSAGE,
  players,
};

console.log(JSON.stringify(fixture, null, 2));