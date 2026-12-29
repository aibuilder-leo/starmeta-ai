import { randomUUID } from 'node:crypto';
import nacl from 'tweetnacl';
import { ConnectorCommand, type ConnectorChallenge } from '@starmeta-ai/contracts/rd';
import { denied, invalid } from './vault';

// Only the initiating OIDC session may consume the single-use key. No durable private key or token.
export class CredentialBoxes {
  private readonly keys = new Map<string, { session: string; key: Uint8Array }>();

  prepare(session: string): ConnectorChallenge {
    if (this.keys.size >= 512) return invalid('待提交的凭据过多，请稍后再试');
    const pair = nacl.box.keyPair();
    const challenge = randomUUID();
    this.keys.set(challenge, { session, key: pair.secretKey });
    setTimeout(() => this.remove(challenge), 120_000).unref();
    return { challenge, publicKey: Buffer.from(pair.publicKey).toString('base64') };
  }

  private remove(challenge: string) {
    this.keys.get(challenge)?.key.fill(0);
    this.keys.delete(challenge);
  }

  open(session: string, input: Extract<ConnectorCommand, { action: 'sealed' }>) {
    const entry = this.keys.get(input.challenge);
    if (!entry || entry.session !== session) return denied();
    let plain: Uint8Array | null = null;
    try {
      plain = nacl.box.open(
        Buffer.from(input.box, 'base64'),
        Buffer.from(input.nonce, 'base64'),
        Buffer.from(input.publicKey, 'base64'),
        entry.key
      );
      if (plain) {
        const parsed = ConnectorCommand.safeParse(JSON.parse(new TextDecoder().decode(plain)));
        if (parsed.success && parsed.data.action === 'bind') return parsed.data;
      }
    } catch {
      /* Never echo the submitted bytes or decoder errors. */
    } finally {
      plain?.fill(0);
      this.remove(input.challenge);
    }
    return invalid('凭据无效或已过期，请重新输入');
  }
}
