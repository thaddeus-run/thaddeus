import {
  type CredentialClaims,
  decodeCredential,
  type RevokeRequest,
} from '@thaddeus.run/authority';

type Session = Pick<
  CredentialClaims,
  | 'id'
  | 'subject'
  | 'principal'
  | 'kind'
  | 'grants'
  | 'expiresAt'
  | 'policyVersion'
>;
const PAGE = 25;

// A tenant-local index of the claims shown to admins. A credential can be
// 64 KiB, so page the live rows and discard expired ones. Never keep tokens.
export class AgentSessions {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS agent_session (
      id TEXT PRIMARY KEY, subject TEXT NOT NULL, principal TEXT NOT NULL,
      expires INTEGER NOT NULL, claims TEXT NOT NULL)`);
    sql.exec(
      'CREATE INDEX IF NOT EXISTS agent_expiry ON agent_session(expires)'
    );
    sql.exec(`CREATE TABLE IF NOT EXISTS agent_revocation (
      subject TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL)`);
  }

  issued({
    id,
    principal,
    subject,
    kind,
    grants,
    expiresAt,
    policyVersion,
  }: CredentialClaims) {
    const session: Session = {
      id,
      principal,
      subject,
      kind,
      grants,
      expiresAt,
      policyVersion,
    };
    this.sql.exec('DELETE FROM agent_session WHERE expires <= ?', Date.now());
    this.sql.exec(
      'INSERT INTO agent_session VALUES (?, ?, ?, ?, ?)',
      id,
      subject,
      principal,
      expiresAt,
      JSON.stringify(session)
    );
  }

  has(subject: string) {
    return (
      this.sql
        .exec(
          'SELECT 1 FROM agent_session WHERE subject = ? AND expires > ? LIMIT 1',
          subject,
          Date.now()
        )
        .toArray().length > 0
    );
  }

  // Follow every successful service revocation, including a session closed
  // by its holder and a member removal that ends delegated sessions.
  revoked({ target, actor, service }: RevokeRequest, consoleAction = false) {
    if ('credential' in target) {
      const { id, kind } = decodeCredential(target.credential, service);
      if (kind !== 'human')
        this.sql.exec('DELETE FROM agent_session WHERE id = ?', id);
    } else {
      this.sql.exec(
        'DELETE FROM agent_session WHERE subject = ? OR principal = ?',
        target.did,
        target.did
      );
      if (consoleAction)
        this.sql.exec(
          'INSERT INTO agent_revocation VALUES (?, ?, ?)',
          target.did,
          actor,
          Date.now()
        );
    }
  }

  list(before: number) {
    const rows = this.sql
      .exec<{ rowid: number; claims: string }>(
        'SELECT rowid, claims FROM agent_session WHERE expires > ? AND rowid < ? ORDER BY rowid DESC LIMIT ?',
        Date.now(),
        before,
        PAGE + 1
      )
      .toArray();
    const revocations = this.sql
      .exec<{ subject: string; actor: string; at: number }>(
        'SELECT subject, actor, at FROM agent_revocation ORDER BY rowid DESC LIMIT ?',
        PAGE
      )
      .toArray();
    return {
      sessions: rows
        .slice(0, PAGE)
        .map((row) => JSON.parse(row.claims) as Session),
      next: rows.length > PAGE ? rows[PAGE - 1].rowid : null,
      revocations,
    };
  }
}
