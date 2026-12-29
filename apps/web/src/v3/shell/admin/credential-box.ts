import nacl from 'tweetnacl';
import type { ConnectorChallenge, ConnectorCommand } from '@starmeta-ai/contracts/rd';

const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

export function sealBinding(
  input: Record<string, unknown>,
  { challenge, publicKey }: ConnectorChallenge
): ConnectorCommand {
  const recipient = Uint8Array.from(atob(publicKey), (c) => c.charCodeAt(0));
  const sender = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const plain = new TextEncoder().encode(JSON.stringify(input));
  try {
    return {
      action: 'sealed',
      challenge,
      nonce: encode(nonce),
      publicKey: encode(sender.publicKey),
      box: encode(nacl.box(plain, nonce, recipient, sender.secretKey)),
    };
  } finally {
    plain.fill(0);
    sender.secretKey.fill(0);
  }
}
