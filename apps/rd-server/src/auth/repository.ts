import type { Db } from '../db';

export interface LoginChallenge {
  stateHash: string;
  transactionHash: string;
  nonceHash: string;
  verifierCiphertext: string;
  keyId: string;
  returnTo: string;
  expiresAt: string;
}

export interface AuthIdentity {
  issuer: string;
  sub: string;
  displayName: string;
  verifiedEmail?: string;
  groups?: string[];
  departments?: string[];
}

interface SessionRecord {
  tokenHash: string;
  csrfKeyId: string;
  expiresAt: string;
}

export interface StoredAuthSession extends AuthIdentity, SessionRecord {
  userId: string;
}

export interface AuthRepository {
  beginChallenge(challenge: LoginChallenge, previousTransactionHash: string | undefined, now: string): void;
  claimChallenge(stateHash: string, transactionHash: string, now: string): LoginChallenge | undefined;
  issueSession(identity: AuthIdentity, newUserId: string, session: SessionRecord, previousTokenHash: string | undefined, now: string): string;
  findSession(tokenHash: string, now: string): StoredAuthSession | undefined;
  revokeSession(tokenHash: string, now: string): void;
}

function createDirectoryTables(db: Db): void {
  db.exec(`CREATE TABLE auth_directory_emails (
    user_id TEXT PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
    email TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auth_sessions_by_user ON auth_sessions(user_id);`);
}

/** Older writable databases predate the optional email index. Back up once before adding it. */
export function upgradeAuthDirectory(db: Db, beforeChange: () => void): void {
  if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth_directory_emails'")) return;
  beforeChange();
  db.tx(() => createDirectoryTables(db));
}

/** Called inside the first batch's migration transaction. */
export function migrateAuth(db: Db): void {
  db.exec(`
    CREATE TABLE auth_users (
      id TEXT PRIMARY KEY,
      issuer TEXT NOT NULL,
      sub TEXT NOT NULL,
      display_name TEXT NOT NULL,
      UNIQUE (issuer, sub)
    );
    CREATE TABLE auth_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES auth_users(id),
      csrf_key_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE INDEX auth_sessions_expires ON auth_sessions(expires_at);
    CREATE TABLE auth_challenges (
      state_hash TEXT PRIMARY KEY,
      tx_cookie_hash TEXT NOT NULL UNIQUE,
      nonce_hash TEXT NOT NULL,
      verifier_ciphertext TEXT,
      key_id TEXT NOT NULL,
      return_to TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    );
    CREATE INDEX auth_challenges_expires ON auth_challenges(expires_at);
  `);
  createDirectoryTables(db);
}

export class SqliteAuthRepository implements AuthRepository {
  constructor(private readonly db: Db, private readonly options: { indexVerifiedEmail?: boolean } = {}) {}

  beginChallenge(challenge: LoginChallenge, previousTransactionHash: string | undefined, now: string): void {
    this.db.tx(() => {
      this.db.run('DELETE FROM auth_challenges WHERE expires_at <= ?', now);
      if (previousTransactionHash) {
        this.db.run(`UPDATE auth_challenges SET consumed_at = ?, verifier_ciphertext = NULL
          WHERE tx_cookie_hash = ? AND consumed_at IS NULL`, now, previousTransactionHash);
      }
      this.db.run(`INSERT INTO auth_challenges
        (state_hash, tx_cookie_hash, nonce_hash, verifier_ciphertext, key_id, return_to, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, challenge.stateHash, challenge.transactionHash, challenge.nonceHash,
      challenge.verifierCiphertext, challenge.keyId, challenge.returnTo, challenge.expiresAt);
    });
  }

  claimChallenge(stateHash: string, transactionHash: string, now: string): LoginChallenge | undefined {
    return this.db.tx(() => {
      const match = 'state_hash = ? AND tx_cookie_hash = ? AND expires_at > ? AND consumed_at IS NULL AND verifier_ciphertext IS NOT NULL';
      const challenge = this.db.get<LoginChallenge>(`SELECT state_hash AS stateHash, tx_cookie_hash AS transactionHash,
        nonce_hash AS nonceHash, verifier_ciphertext AS verifierCiphertext, key_id AS keyId, return_to AS returnTo,
        expires_at AS expiresAt FROM auth_challenges WHERE ${match}`, stateHash, transactionHash, now);
      if (!challenge) return undefined;
      const { changes } = this.db.run(`UPDATE auth_challenges SET consumed_at = ?, verifier_ciphertext = NULL WHERE ${match}`,
        now, stateHash, transactionHash, now);
      return changes === 1 ? challenge : undefined;
    });
  }

  issueSession(identity: AuthIdentity, newUserId: string, session: SessionRecord, previousTokenHash: string | undefined, now: string): string {
    return this.db.tx(() => {
      let user = this.db.get<{ id: string }>('SELECT id FROM auth_users WHERE issuer=? AND sub=?', identity.issuer, identity.sub);
      if (!user) {
        const aliases = [identity.sub.split('@')[0], identity.verifiedEmail?.split('@')[0]].filter((item): item is string => Boolean(item));
        const placeholders = aliases.map(alias => `directory:${alias}`);
        for (const placeholder of placeholders) {
          user = this.db.get<{ id: string }>('SELECT id FROM auth_users WHERE issuer=? AND sub=?', identity.issuer, placeholder);
          if (user) {
            this.db.run('UPDATE auth_users SET sub=?, display_name=? WHERE id=?', identity.sub, identity.displayName, user.id);
            break;
          }
        }
      }
      if (!user) {
        user = this.db.get<{ id: string }>(`INSERT INTO auth_users (id, issuer, sub, display_name) VALUES (?, ?, ?, ?)
          ON CONFLICT(issuer, sub) DO UPDATE SET display_name = excluded.display_name RETURNING id`,
        newUserId, identity.issuer, identity.sub, identity.displayName);
      }
      if (!user) throw new Error('auth_user_not_saved');
      // Directory placeholders may already have been created before the user
      // completed OIDC login. Keep the display name fresh for both the merge
      // path and an existing real account path.
      this.db.run('UPDATE auth_users SET display_name=? WHERE id=?', identity.displayName, user.id);
      if (this.options.indexVerifiedEmail) {
        if (identity.verifiedEmail) {
          this.db.run(`INSERT INTO auth_directory_emails(user_id,email) VALUES (?,?)
            ON CONFLICT(user_id) DO UPDATE SET email=excluded.email`, user.id, identity.verifiedEmail);
        } else {
          this.db.run('DELETE FROM auth_directory_emails WHERE user_id=?', user.id);
        }
      }
      if (previousTokenHash) this.revokeSession(previousTokenHash, now);
      this.db.run(`INSERT INTO auth_sessions (token_hash, user_id, csrf_key_id, expires_at) VALUES (?, ?, ?, ?)`,
        session.tokenHash, user.id, session.csrfKeyId, session.expiresAt);
      return user.id;
    });
  }

  findSession(tokenHash: string, now: string): StoredAuthSession | undefined {
    return this.db.get<StoredAuthSession>(`SELECT s.token_hash AS tokenHash, s.csrf_key_id AS csrfKeyId, s.expires_at AS expiresAt,
      u.id AS userId, u.issuer, u.sub, u.display_name AS displayName FROM auth_sessions s JOIN auth_users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`, tokenHash, now);
  }

  revokeSession(tokenHash: string, now: string): void {
    this.db.run('UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', now, tokenHash);
  }
}
