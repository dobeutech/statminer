import type { AccountRecord, AccountRole, AccountStore } from './account-store';

/**
 * Standard no-store header value for every authenticated or account-private HTTP response.
 */
export const PRIVATE_CACHE_CONTROL = 'private, no-store, no-cache, must-revalidate, max-age=0';

export type AuthorizationDenialReason =
  | 'unauthenticated'
  | 'account_not_found'
  | 'account_suspended'
  | 'account_deleted'
  | 'session_revoked'
  | 'forbidden_owner'
  | 'forbidden_role';

export type AuthorizationDecision =
  | {
      allowed: true;
      account: AccountRecord;
    }
  | {
      allowed: false;
      status: 401 | 403;
      reason: AuthorizationDenialReason;
    };

export interface AuthorizationSubject {
  accountId?: string | null;
  sessionVersion?: number | null;
  revoked?: boolean;
}

export interface AuthorizationCheckOptions {
  /** When set, verifies the caller owns the target resource. */
  resourceOwnerId?: string;
  /** When set, verifies the caller has the required role. */
  requiredRole?: AccountRole;
}

/**
 * Shared server-side authorization guard for API routes and background workers.
 * Always checks live account status and sessionVersion against AccountStore
 * so a suspended account loses access immediately even with an unexpired token.
 */
export async function authorizeAccountAction(
  store: AccountStore,
  subject: AuthorizationSubject | null | undefined,
  options: AuthorizationCheckOptions = {}
): Promise<AuthorizationDecision> {
  if (!subject || subject.revoked || !subject.accountId || subject.accountId.trim() === '') {
    return { allowed: false, status: 401, reason: 'unauthenticated' };
  }

  const account = await store.getAccountById(subject.accountId);
  if (!account) {
    return { allowed: false, status: 401, reason: 'account_not_found' };
  }

  if (account.status === 'suspended') {
    return { allowed: false, status: 403, reason: 'account_suspended' };
  }

  if (account.status === 'deleted') {
    return { allowed: false, status: 401, reason: 'account_deleted' };
  }

  if (
    typeof subject.sessionVersion !== 'number' ||
    subject.sessionVersion !== account.sessionVersion
  ) {
    return { allowed: false, status: 401, reason: 'session_revoked' };
  }

  if (options.requiredRole && account.role !== options.requiredRole) {
    return { allowed: false, status: 403, reason: 'forbidden_role' };
  }

  if (options.resourceOwnerId !== undefined && options.resourceOwnerId !== account.id) {
    return { allowed: false, status: 403, reason: 'forbidden_owner' };
  }

  return { allowed: true, account };
}

/**
 * Apply strict private no-store headers to any Response-like object so browsers,
 * CDNs, and service workers never cache private responses.
 */
export function applyPrivateNoStoreHeaders<T extends { headers: Headers }>(response: T): T {
  response.headers.set('Cache-Control', PRIVATE_CACHE_CONTROL);
  response.headers.set('Pragma', 'no-cache');
  const existingVary = response.headers.get('Vary');
  const varyValues = new Set(
    (existingVary ? existingVary.split(',') : [])
      .map((value) => value.trim())
      .filter(Boolean)
  );
  varyValues.add('Cookie');
  varyValues.add('Authorization');
  response.headers.set('Vary', Array.from(varyValues).join(', '));
  return response;
}
