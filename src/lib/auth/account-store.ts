import crypto from 'node:crypto';
import { Pool } from 'pg';

export type AccountRole = 'member' | 'admin';
export type AccountStatus = 'active' | 'suspended' | 'deleted';
export type InvitationStatus = 'pending' | 'redeemed' | 'revoked' | 'expired';

export interface AccountRecord {
  id: string;
  email: string;
  role: AccountRole;
  status: AccountStatus;
  sessionVersion: number;
  emailVerifiedAt: string;
  suspendedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InvitationRecord {
  id: string;
  email: string;
  tokenHash: string;
  invitedBy: string | null;
  status: InvitationStatus;
  expiresAt: string;
  redeemedAt: string | null;
  redeemedBy: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export type RedeemInvitationResult =
  | { ok: true; account: AccountRecord; invitation: InvitationRecord }
  | {
      ok: false;
      reason: 'invalid_token' | 'email_mismatch' | 'already_redeemed' | 'revoked' | 'expired';
    };

export interface AccountStore {
  getAccountById(accountId: string): Promise<AccountRecord | null>;
  getAccountByEmail(email: string): Promise<AccountRecord | null>;
  redeemInvitationForEmail(verifiedEmail: string): Promise<AccountRecord | null>;
  createInvitation(input: {
    email: string;
    invitedBy: string | null;
    ttlMs?: number;
  }): Promise<{ invitation: InvitationRecord; rawToken: string }>;
  revokeInvitation(input: { invitationId: string }): Promise<boolean>;
  redeemInvitation(input: {
    rawToken: string;
    verifiedEmail: string;
  }): Promise<RedeemInvitationResult>;
  suspendAccount(accountId: string): Promise<AccountRecord | null>;
  restoreAccount(accountId: string): Promise<AccountRecord | null>;
}

const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashInvitationToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function newInvitation(input: Parameters<AccountStore['createInvitation']>[0]) {
  const email = normalizeEmail(input.email);
  if (!email || !email.includes('@')) {
    throw new Error('Invitation requires a valid recipient email');
  }
  const ttlMs = input.ttlMs ?? DEFAULT_INVITE_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError('Invitation ttlMs must be a positive integer');
  }
  const rawToken = crypto.randomBytes(32).toString('base64url');
  return {
    id: `inv_${crypto.randomBytes(12).toString('hex')}`,
    email,
    invitedBy: input.invitedBy,
    ttlMs,
    rawToken,
    tokenHash: hashInvitationToken(rawToken),
  };
}

/**
 * In-memory reference/double implementation of AccountStore matching the
 * Postgres schema constraints in db/migrations/0002_auth_accounts_invites_keys.sql.
 */
export class InMemoryAccountStore implements AccountStore {
  private readonly accountsById = new Map<string, AccountRecord>();
  private readonly accountsByEmail = new Map<string, string>();
  private readonly invitationsById = new Map<string, InvitationRecord>();
  private readonly invitationsByHash = new Map<string, string>();
  private readonly now: () => number;

  constructor(options: { now?: () => number; seedAccounts?: AccountRecord[] } = {}) {
    this.now = options.now ?? (() => Date.now());
    for (const account of options.seedAccounts ?? []) {
      const normalized = { ...account, email: normalizeEmail(account.email) };
      this.accountsById.set(normalized.id, normalized);
      this.accountsByEmail.set(normalized.email, normalized.id);
    }
  }

  async getAccountById(accountId: string): Promise<AccountRecord | null> {
    const record = this.accountsById.get(accountId);
    return record ? { ...record } : null;
  }

  async getAccountByEmail(email: string): Promise<AccountRecord | null> {
    const id = this.accountsByEmail.get(normalizeEmail(email));
    if (!id) return null;
    return this.getAccountById(id);
  }

  async redeemInvitationForEmail(verifiedEmail: string): Promise<AccountRecord | null> {
    const email = normalizeEmail(verifiedEmail);
    const nowMs = this.now();
    for (const invite of this.invitationsById.values()) {
      if (
        invite.email === email &&
        invite.status === 'pending' &&
        Date.parse(invite.expiresAt) > nowMs
      ) {
        const result = this.redeem(invite, email);
        return result.ok ? result.account : null;
      }
    }
    return null;
  }

  async createInvitation(input: {
    email: string;
    invitedBy: string | null;
    ttlMs?: number;
  }): Promise<{ invitation: InvitationRecord; rawToken: string }> {
    const { id, email, invitedBy, ttlMs, rawToken, tokenHash } = newInvitation(input);
    const nowMs = this.now();
    const invitation: InvitationRecord = {
      id,
      email,
      tokenHash,
      invitedBy,
      status: 'pending',
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      redeemedAt: null,
      redeemedBy: null,
      revokedAt: null,
      createdAt: new Date(nowMs).toISOString(),
    };

    this.invitationsById.set(invitation.id, invitation);
    this.invitationsByHash.set(tokenHash, invitation.id);
    return { invitation: { ...invitation }, rawToken };
  }

  async revokeInvitation(input: { invitationId: string }): Promise<boolean> {
    const invite = this.invitationsById.get(input.invitationId);
    if (!invite || invite.status !== 'pending') {
      return false;
    }
    invite.status = 'revoked';
    invite.revokedAt = new Date(this.now()).toISOString();
    return true;
  }

  /**
   * Single-use atomic redemption: checks token hash, email binding, pending status,
   * and expiry synchronously before any await so concurrent callers cannot double-redeem.
   */
  async redeemInvitation(input: {
    rawToken: string;
    verifiedEmail: string;
  }): Promise<RedeemInvitationResult> {
    const normalizedEmail = normalizeEmail(input.verifiedEmail);
    const tokenHash = hashInvitationToken(input.rawToken);
    const inviteId = this.invitationsByHash.get(tokenHash);
    if (!inviteId) {
      return { ok: false, reason: 'invalid_token' };
    }

    const invite = this.invitationsById.get(inviteId);
    if (!invite) {
      return { ok: false, reason: 'invalid_token' };
    }
    return this.redeem(invite, normalizedEmail);
  }

  private redeem(invite: InvitationRecord, normalizedEmail: string): RedeemInvitationResult {
    if (invite.status === 'redeemed') {
      return { ok: false, reason: 'already_redeemed' };
    }
    if (invite.status === 'revoked') {
      return { ok: false, reason: 'revoked' };
    }

    const nowMs = this.now();
    if (invite.status === 'expired' || Date.parse(invite.expiresAt) <= nowMs) {
      invite.status = 'expired';
      return { ok: false, reason: 'expired' };
    }

    if (invite.email !== normalizedEmail) {
      return { ok: false, reason: 'email_mismatch' };
    }

    const nowIso = new Date(nowMs).toISOString();
    const existingId = this.accountsByEmail.get(normalizedEmail);
    let account: AccountRecord;
    if (existingId) {
      const existing = this.accountsById.get(existingId)!;
      account = existing;
    } else {
      account = {
        id: `acct_${crypto.randomBytes(12).toString('hex')}`,
        email: normalizedEmail,
        role: 'member',
        status: 'active',
        sessionVersion: 1,
        emailVerifiedAt: nowIso,
        suspendedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.accountsById.set(account.id, account);
      this.accountsByEmail.set(account.email, account.id);
    }

    invite.status = 'redeemed';
    invite.redeemedAt = nowIso;
    invite.redeemedBy = account.id;

    return {
      ok: true,
      account: { ...account },
      invitation: { ...invite },
    };
  }

  /**
   * Immediately suspend an account and bump sessionVersion so all active tokens
   * lose access on their next server-side check. Account data is preserved for restore.
   */
  async suspendAccount(accountId: string): Promise<AccountRecord | null> {
    const account = this.accountsById.get(accountId);
    if (!account || account.status === 'deleted') {
      return null;
    }
    const nowIso = new Date(this.now()).toISOString();
    account.status = 'suspended';
    account.suspendedAt = nowIso;
    account.sessionVersion += 1;
    account.updatedAt = nowIso;
    return { ...account };
  }

  async restoreAccount(accountId: string): Promise<AccountRecord | null> {
    const account = this.accountsById.get(accountId);
    if (!account || account.status !== 'suspended') {
      return null;
    }
    const nowIso = new Date(this.now()).toISOString();
    account.status = 'active';
    account.suspendedAt = null;
    account.updatedAt = nowIso;
    return { ...account };
  }
}

const accountFields = `
  id, email, role, status, session_version AS "sessionVersion",
  email_verified_at AS "emailVerifiedAt", suspended_at AS "suspendedAt",
  created_at AS "createdAt", updated_at AS "updatedAt"
`;
const invitationFields = `
  id, email, token_hash AS "tokenHash", invited_by AS "invitedBy", status,
  expires_at AS "expiresAt", redeemed_at AS "redeemedAt", redeemed_by AS "redeemedBy",
  revoked_at AS "revokedAt", created_at AS "createdAt"
`;

type AccountRow = Omit<AccountRecord, 'emailVerifiedAt' | 'suspendedAt' | 'createdAt' | 'updatedAt'> & {
  emailVerifiedAt: Date;
  suspendedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};
type InvitationRow = Omit<InvitationRecord, 'expiresAt' | 'redeemedAt' | 'revokedAt' | 'createdAt'> & {
  expiresAt: Date;
  redeemedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
};

function accountRecord(row: AccountRow): AccountRecord {
  return {
    ...row,
    emailVerifiedAt: row.emailVerifiedAt.toISOString(),
    suspendedAt: row.suspendedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function invitationRecord(row: InvitationRow): InvitationRecord {
  return {
    ...row,
    expiresAt: row.expiresAt.toISOString(),
    redeemedAt: row.redeemedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export class PostgresAccountStore implements AccountStore {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    // The pool discards failed idle connections. Request errors still propagate.
    this.pool.on('error', (error: Error & { code?: string }) => {
      console.error('Idle account database connection failed', error.code);
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async getAccountById(accountId: string): Promise<AccountRecord | null> {
    const { rows: [row] } = await this.pool.query<AccountRow>(
      `SELECT ${accountFields} FROM statminer.accounts WHERE id = $1`,
      [accountId]
    );
    return row ? accountRecord(row) : null;
  }

  async getAccountByEmail(email: string): Promise<AccountRecord | null> {
    const { rows: [row] } = await this.pool.query<AccountRow>(
      `SELECT ${accountFields} FROM statminer.accounts WHERE email = $1`,
      [normalizeEmail(email)]
    );
    return row ? accountRecord(row) : null;
  }

  async createInvitation(input: Parameters<AccountStore['createInvitation']>[0]) {
    const { id, email, invitedBy, ttlMs, rawToken, tokenHash } = newInvitation(input);
    const { rows: [row] } = await this.pool.query<InvitationRow>(
      `INSERT INTO statminer.invitations (id, email, invited_by, expires_at, token_hash)
       VALUES ($1, $2, $3, now() + $4 * interval '1 millisecond', $5)
       RETURNING ${invitationFields}`,
      [id, email, invitedBy, ttlMs, tokenHash]
    );
    return { invitation: invitationRecord(row), rawToken };
  }

  async revokeInvitation({ invitationId }: { invitationId: string }): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE statminer.invitations SET status = 'revoked', revoked_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [invitationId]
    );
    return rowCount === 1;
  }

  async redeemInvitationForEmail(verifiedEmail: string): Promise<AccountRecord | null> {
    const result = await this.redeem(normalizeEmail(verifiedEmail));
    return result.ok ? result.account : null;
  }

  async redeemInvitation(input: Parameters<AccountStore['redeemInvitation']>[0]) {
    return this.redeem(normalizeEmail(input.verifiedEmail), hashInvitationToken(input.rawToken));
  }

  private async redeem(email: string, tokenHash?: string): Promise<RedeemInvitationResult> {
    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN');
      const { rows: [invite] } = tokenHash
        ? await client.query<InvitationRow>(
            `SELECT ${invitationFields} FROM statminer.invitations WHERE token_hash = $1 FOR UPDATE`,
            [tokenHash]
          )
        : await client.query<InvitationRow>(
            `SELECT ${invitationFields} FROM statminer.invitations
             WHERE email = $1 AND status = 'pending' AND expires_at > clock_timestamp()
             ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
            [email]
          );
      let result: RedeemInvitationResult;
      if (!invite) {
        result = { ok: false, reason: 'invalid_token' };
      } else if (invite.status === 'redeemed') {
        result = { ok: false, reason: 'already_redeemed' };
      } else if (invite.status === 'revoked') {
        result = { ok: false, reason: 'revoked' };
      } else if (invite.email !== email) {
        result = { ok: false, reason: 'email_mismatch' };
      } else {
        // The invitation lock serializes redemption and revocation. The email
        // constraint also serializes account creation across distinct invitations.
        const { rows: [created] } = await client.query<AccountRow>(
          `INSERT INTO statminer.accounts (id, email, email_verified_at)
           VALUES ($1, $2, clock_timestamp()) ON CONFLICT (email) DO NOTHING
           RETURNING ${accountFields}`,
          [`acct_${crypto.randomBytes(12).toString('hex')}`, email]
        );
        const account = created ?? (await client.query<AccountRow>(
          `SELECT ${accountFields} FROM statminer.accounts WHERE email = $1 FOR UPDATE`,
          [email]
        )).rows[0];
        const { rows: [redeemed] } = await client.query<InvitationRow>(
          `UPDATE statminer.invitations
           SET status = 'redeemed', redeemed_at = clock_timestamp(), redeemed_by = $2
           WHERE id = $1 AND status = 'pending' AND expires_at > clock_timestamp()
           RETURNING ${invitationFields}`,
          [invite.id, account.id]
        );
        result = redeemed
          ? { ok: true, account: accountRecord(account), invitation: invitationRecord(redeemed) }
          : { ok: false, reason: 'expired' };
      }
      await client.query(result.ok ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      releaseError = error instanceof Error ? error : new Error('Account database transaction failed');
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  async suspendAccount(accountId: string): Promise<AccountRecord | null> {
    const { rows: [row] } = await this.pool.query<AccountRow>(
      `UPDATE statminer.accounts
       SET status = 'suspended', suspended_at = now(), updated_at = now(), session_version = session_version + 1
       WHERE id = $1 AND status <> 'deleted' RETURNING ${accountFields}`,
      [accountId]
    );
    return row ? accountRecord(row) : null;
  }

  async restoreAccount(accountId: string): Promise<AccountRecord | null> {
    const { rows: [row] } = await this.pool.query<AccountRow>(
      `UPDATE statminer.accounts SET status = 'active', suspended_at = NULL, updated_at = now()
       WHERE id = $1 AND status = 'suspended' RETURNING ${accountFields}`,
      [accountId]
    );
    return row ? accountRecord(row) : null;
  }
}

let defaultAccountStore: AccountStore | undefined;

export function getDefaultAccountStore(): AccountStore {
  if (defaultAccountStore) return defaultAccountStore;
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString && process.env.NODE_ENV === 'production') {
    throw new Error('DATABASE_URL is required for StatMiner sign-in in production');
  }
  defaultAccountStore = connectionString
    ? new PostgresAccountStore(connectionString)
    : new InMemoryAccountStore();
  return defaultAccountStore;
}

export function setDefaultAccountStore(store: AccountStore): void {
  defaultAccountStore = store;
}
