import { getServerSession } from 'next-auth';
import { getToken } from 'next-auth/jwt';
import { NextResponse } from 'next/server';
import { applyPrivateNoStoreHeaders, authorizeAccountAction } from './access';
import type { AuthorizationDecision } from './access';
import { getDefaultAccountStore } from './account-store';
import { createAuthOptions } from './nextauth-options';

export async function requireAuthorizedAccount(): Promise<AuthorizationDecision> {
  const store = getDefaultAccountStore();
  const session = (await getServerSession(createAuthOptions({ accountStore: store }))) as {
    user?: { id?: string; sessionVersion?: number };
    revoked?: boolean;
  } | null;
  return authorizeAccountAction(store, {
    accountId: session?.user?.id,
    sessionVersion: session?.user?.sessionVersion,
    revoked: session?.revoked,
  });
}

export async function authorizeSocketAccount(
  request: Parameters<typeof getToken>[0]['req']
): Promise<AuthorizationDecision> {
  const store = getDefaultAccountStore();
  const token = process.env.NEXTAUTH_SECRET ? await getToken({ req: request }) : null;
  return authorizeAccountAction(store, {
    accountId: typeof token?.accountId === 'string' ? token.accountId : null,
    sessionVersion: typeof token?.sessionVersion === 'number' ? token.sessionVersion : null,
    revoked: token?.revoked === true,
  });
}

export function accountDenial(decision: Extract<AuthorizationDecision, { allowed: false }>) {
  return applyPrivateNoStoreHeaders(NextResponse.json(
    { success: false, error: 'Authentication required' },
    { status: decision.status }
  ));
}
