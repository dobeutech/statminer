import crypto from 'node:crypto';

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
  hasPendingInvitationForEmail(email: string): Promise<boolean>;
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

  async hasPendingInvitationForEmail(email: string): Promise<boolean> {
    const normalized = normalizeEmail(email);
    const nowMs = this.now();
    for (const invite of this.invitationsById.values()) {
      if (
        invite.email === normalized &&
        invite.status === 'pending' &&
        Date.parse(invite.expiresAt) > nowMs
      ) {
        return true;
      }
    }
    return false;
  }

  async createInvitation(input: {
    email: string;
    invitedBy: string | null;
    ttlMs?: number;
  }): Promise<{ invitation: InvitationRecord; rawToken: string }> {
    const normalized = normalizeEmail(input.email);
    if (!normalized || !normalized.includes('@')) {
      throw new Error('Invitation requires a valid recipient email');
    }

    const ttlMs = input.ttlMs ?? DEFAULT_INVITE_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError('Invitation ttlMs must be positive');
    }

    const nowMs = this.now();
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashInvitationToken(rawToken);
    const invitation: InvitationRecord = {
      id: `inv_${crypto.randomBytes(12).toString('hex')}`,
      email: normalized,
      tokenHash,
      invitedBy: input.invitedBy,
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

let defaultAccountStore: AccountStore = new InMemoryAccountStore();

export function getDefaultAccountStore(): AccountStore {
  return defaultAccountStore;
}

export function setDefaultAccountStore(store: AccountStore): void {
  defaultAccountStore = store;
}
