import type { NextAuthOptions } from 'next-auth';
import GoogleProvider from 'next-auth/providers/google';
import { getDefaultAccountStore, normalizeEmail } from './account-store';
import type { AccountStore } from './account-store';

/**
 * Documented environment variables for verified sign-in:
 * - NEXTAUTH_SECRET: required JWT signing secret
 * - NEXTAUTH_URL: canonical application URL
 * - GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET: optional verified-email OAuth provider
 */
export interface AuthOptionsEnv {
  NEXTAUTH_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
}

export interface CreateAuthOptionsConfig {
  accountStore?: AccountStore;
  env?: AuthOptionsEnv;
}

function isProviderEmailVerified(profile: Record<string, unknown> | undefined): boolean {
  return profile?.email_verified === true;
}

/**
 * Build fail-closed NextAuth options:
 * - Requires a provider-verified email on sign-in.
 * - Rejects uninvited accounts and suspended/deleted accounts.
 * - Re-checks live account status and sessionVersion on every JWT callback so
 *   a previously issued token loses access immediately when suspended.
 */
export function createAuthOptions(config: CreateAuthOptionsConfig = {}): NextAuthOptions {
  const accountStore = config.accountStore ?? getDefaultAccountStore();
  const env = config.env ?? process.env;

  const providers: NextAuthOptions['providers'] = [];
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    providers.push(
      GoogleProvider({
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
      })
    );
  }

  return {
    providers,
    session: {
      strategy: 'jwt',
      maxAge: 30 * 24 * 60 * 60,
    },
    callbacks: {
      async signIn({ user, profile }) {
        const profileRecord = profile as Record<string, unknown> | undefined;
        const profileEmail =
          typeof profileRecord?.email === 'string' ? profileRecord.email : '';
        const userEmail = typeof user?.email === 'string' ? user.email : '';
        if (!profileEmail || !userEmail || !isProviderEmailVerified(profileRecord)) {
          return false;
        }
        if (normalizeEmail(profileEmail) !== normalizeEmail(userEmail)) {
          return false;
        }

        try {
          const email = normalizeEmail(profileEmail);
          const existingAccount = await accountStore.getAccountByEmail(email);
          if (existingAccount) {
            return existingAccount.status === 'active';
          }

          const enrolled = await accountStore.redeemInvitationForEmail(email);
          return enrolled?.status === 'active';
        } catch (error) {
          const code = error instanceof Error && 'code' in error ? error.code : undefined;
          console.error('Account lookup or invitation redemption failed', code);
          return false;
        }
      },

      async jwt({ token, user }) {
        const email = typeof user?.email === 'string' ? normalizeEmail(user.email) : null;

        if (email) {
          const account = await accountStore.getAccountByEmail(email);
          if (!account || account.status !== 'active') {
            return { ...token, accountId: undefined, sessionVersion: undefined, revoked: true };
          }
          return {
            ...token,
            accountId: account.id,
            userId: account.id,
            email: account.email,
            role: account.role,
            sessionVersion: account.sessionVersion,
            revoked: false,
          };
        }

        const accountId =
          typeof token.accountId === 'string'
            ? token.accountId
            : typeof token.userId === 'string'
              ? token.userId
              : null;

        if (!accountId) {
          return { ...token, accountId: undefined, userId: undefined, revoked: true };
        }

        // Re-check live account state on every token evaluation so suspension takes effect immediately.
        const current = await accountStore.getAccountById(accountId);
        if (
          !current ||
          current.status !== 'active' ||
          token.sessionVersion !== current.sessionVersion
        ) {
          return {
            ...token,
            accountId: undefined,
            userId: undefined,
            sessionVersion: undefined,
            revoked: true,
          };
        }

        return {
          ...token,
          accountId: current.id,
          userId: current.id,
          role: current.role,
          sessionVersion: current.sessionVersion,
          revoked: false,
        };
      },

      async session({ session, token }) {
        if (token.revoked || typeof token.accountId !== 'string') {
          return {
            ...session,
            user: undefined,
            revoked: true,
          } as typeof session & { revoked: boolean };
        }

        const currentUser = session.user ?? {};
        return {
          ...session,
          user: {
            ...currentUser,
            id: token.accountId,
            role: token.role,
            sessionVersion: token.sessionVersion,
          },
          revoked: false,
        } as typeof session & { revoked: boolean };
      },
    },
    pages: {
      signIn: '/auth/signin',
      error: '/auth/error',
    },
    secret: env.NEXTAUTH_SECRET,
  };
}
