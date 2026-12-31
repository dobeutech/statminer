/** @jest-environment node */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyPrivateNoStoreHeaders,
  authorizeAccountAction,
  PRIVATE_CACHE_CONTROL,
} from '@/lib/auth/access';
import {
  hashInvitationToken,
  InMemoryAccountStore,
} from '@/lib/auth/account-store';
import {
  decryptProviderKey,
  encryptProviderKey,
  InMemoryAccountKeyStore,
  parseMasterEncryptionKey,
} from '@/lib/auth/key-vault';
import { createAuthOptions } from '@/lib/auth/nextauth-options';
import {
  clearPrivateStateOnAccountSwitch,
  CURRENT_STATIC_CACHE_NAME,
  evictLegacyAndPrivateCaches,
  isCacheablePublicAsset,
  isPrivateRequestOrResponse,
} from '@/lib/pwa/private-cache';
import type { CacheLike, CacheStorageLike } from '@/lib/pwa/private-cache';

const TEST_MASTER_KEY_HEX = crypto.randomBytes(32).toString('hex');

describe('Section 5 — Durable invitations, verified sign-in, and immediate suspension', () => {
  it('requires a database in production and selects PostgreSQL when configured', async () => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'production' });
    delete process.env.DATABASE_URL;
    try {
      await jest.isolateModulesAsync(async () => {
        const { getDefaultAccountStore, PostgresAccountStore } = jest.requireActual('@/lib/auth/account-store');
        expect(() => getDefaultAccountStore()).toThrow('DATABASE_URL is required');
        process.env.DATABASE_URL = 'postgresql://localhost/statminer_test';
        const store = getDefaultAccountStore();
        expect(store).toBeInstanceOf(PostgresAccountStore);
        await store.close();
      });
    } finally {
      env.restore();
    }
  });

  it('enforces single-use email-bound invitations even under concurrent redemption', async () => {
    let nowMs = Date.parse('2026-06-01T12:00:00.000Z');
    const store = new InMemoryAccountStore({ now: () => nowMs });

    const { invitation, rawToken } = await store.createInvitation({
      email: 'Alice@Example.com',
      invitedBy: null,
      ttlMs: 24 * 60 * 60 * 1000,
    });

    expect(invitation.email).toBe('alice@example.com');
    expect(invitation.tokenHash).toBe(hashInvitationToken(rawToken));
    expect(invitation.tokenHash).not.toBe(rawToken);

    // Wrong email cannot redeem the invite.
    const wrongEmail = await store.redeemInvitation({
      rawToken,
      verifiedEmail: 'bob@example.com',
    });
    expect(wrongEmail).toEqual({ ok: false, reason: 'email_mismatch' });

    // Concurrent redemptions for the right email: exactly one succeeds.
    const results = await Promise.all([
      store.redeemInvitation({ rawToken, verifiedEmail: 'alice@example.com' }),
      store.redeemInvitation({ rawToken, verifiedEmail: 'alice@example.com' }),
      store.redeemInvitation({ rawToken, verifiedEmail: 'alice@example.com' }),
    ]);

    const successes = results.filter((r) => r.ok);
    const alreadyRedeemed = results.filter((r) => !r.ok && r.reason === 'already_redeemed');
    expect(successes).toHaveLength(1);
    expect(alreadyRedeemed).toHaveLength(2);

    // Revoking an already redeemed invite returns false.
    expect(await store.revokeInvitation({ invitationId: invitation.id })).toBe(false);

    // Unused invite revocation and expiration.
    const { invitation: revocable, rawToken: revocableToken } = await store.createInvitation({
      email: 'carol@example.com',
      invitedBy: null,
    });
    expect(await store.revokeInvitation({ invitationId: revocable.id })).toBe(true);
    expect(
      await store.redeemInvitation({
        rawToken: revocableToken,
        verifiedEmail: 'carol@example.com',
      })
    ).toEqual({ ok: false, reason: 'revoked' });

    const { rawToken: expiringToken } = await store.createInvitation({
      email: 'dave@example.com',
      invitedBy: null,
      ttlMs: 60_000,
    });
    nowMs += 60_001;
    expect(
      await store.redeemInvitation({
        rawToken: expiringToken,
        verifiedEmail: 'dave@example.com',
      })
    ).toEqual({ ok: false, reason: 'expired' });
  });

  it('requires provider-verified email on NextAuth signIn and revokes active tokens immediately on suspension', async () => {
    const store = new InMemoryAccountStore();
    const { rawToken } = await store.createInvitation({
      email: 'member@example.com',
      invitedBy: null,
    });
    const redeemed = await store.redeemInvitation({
      rawToken,
      verifiedEmail: 'member@example.com',
    });
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) return;

    const authOptions = createAuthOptions({
      accountStore: store,
      env: { NEXTAUTH_SECRET: 'test-secret-value' },
    });

    const signIn = authOptions.callbacks!.signIn!;
    const jwt = authOptions.callbacks!.jwt!;
    const session = authOptions.callbacks!.session!;

    // Unverified email is rejected (fail closed).
    expect(
      await signIn({
        user: { id: 'u1', email: 'member@example.com' },
        account: null,
        profile: { email: 'member@example.com', email_verified: false } as never,
      })
    ).toBe(false);

    // Uninvited verified email is rejected (no self-service signup).
    expect(
      await signIn({
        user: { id: 'u2', email: 'stranger@example.com' },
        account: null,
        profile: { email: 'stranger@example.com', email_verified: true } as never,
      })
    ).toBe(false);

    // Active verified account is accepted.
    expect(
      await signIn({
        user: { id: 'u1', email: 'member@example.com' },
        account: null,
        profile: { email: 'member@example.com', email_verified: true } as never,
      })
    ).toBe(true);

    // Issue initial JWT token.
    const issuedToken = await jwt({
      token: {},
      user: { id: 'u1', email: 'member@example.com' },
      account: null,
    } as never);
    expect(issuedToken.accountId).toBe(redeemed.account.id);
    expect(issuedToken.revoked).toBe(false);

    // Suspend the account: previously issued token loses access immediately.
    await store.suspendAccount(redeemed.account.id);

    const recheckedToken = await jwt({ token: issuedToken } as never);
    expect(recheckedToken.revoked).toBe(true);
    expect(recheckedToken.accountId).toBeUndefined();

    const clearedSession = (await session({
      session: { user: { name: 'Member' }, expires: '2099-01-01T00:00:00.000Z' },
      token: recheckedToken,
    } as never)) as { user?: unknown; revoked?: boolean };
    expect(clearedSession.revoked).toBe(true);
    expect(clearedSession.user).toBeUndefined();

    // Even after restoring the account, the pre-suspension token stays revoked due to sessionVersion bump.
    await store.restoreAccount(redeemed.account.id);
    const staleAfterRestore = await jwt({ token: issuedToken } as never);
    expect(staleAfterRestore.revoked).toBe(true);
  });

  it('enforces live account status, sessionVersion, and resource ownership in authorizeAccountAction', async () => {
    const store = new InMemoryAccountStore();
    const { rawToken } = await store.createInvitation({
      email: 'owner@example.com',
      invitedBy: null,
    });
    const redeemed = await store.redeemInvitation({
      rawToken,
      verifiedEmail: 'owner@example.com',
    });
    if (!redeemed.ok) throw new Error('expected redemption');

    const ok = await authorizeAccountAction(
      store,
      { accountId: redeemed.account.id, sessionVersion: 1 },
      { resourceOwnerId: redeemed.account.id }
    );
    expect(ok.allowed).toBe(true);

    // Cross-account access is denied.
    const wrongOwner = await authorizeAccountAction(
      store,
      { accountId: redeemed.account.id, sessionVersion: 1 },
      { resourceOwnerId: 'acct_other' }
    );
    expect(wrongOwner).toEqual({ allowed: false, status: 403, reason: 'forbidden_owner' });

    // Non-admin cannot perform admin actions.
    const wrongRole = await authorizeAccountAction(
      store,
      { accountId: redeemed.account.id, sessionVersion: 1 },
      { requiredRole: 'admin' }
    );
    expect(wrongRole).toEqual({ allowed: false, status: 403, reason: 'forbidden_role' });

    // Suspended account is blocked immediately.
    await store.suspendAccount(redeemed.account.id);
    const suspended = await authorizeAccountAction(store, {
      accountId: redeemed.account.id,
      sessionVersion: 1,
    });
    expect(suspended).toEqual({ allowed: false, status: 403, reason: 'account_suspended' });

    // Private cache-control headers helper.
    const fakeResponse = { headers: new Headers() };
    applyPrivateNoStoreHeaders(fakeResponse);
    expect(fakeResponse.headers.get('Cache-Control')).toBe(PRIVATE_CACHE_CONTROL);
    expect(fakeResponse.headers.get('Vary')).toContain('Cookie');
    expect(fakeResponse.headers.get('Vary')).toContain('Authorization');
  });
});

describe('Section 5 — Encrypted account/provider key vault', () => {
  it('encrypts keys at rest with account+provider AAD and prevents cross-account decryption', async () => {
    const masterKey = parseMasterEncryptionKey(TEST_MASTER_KEY_HEX);
    const keyStore = new InMemoryAccountKeyStore(masterKey);

    const secretKey = 'sk-live-test-example-key-987654321';
    const meta = await keyStore.setKey({
      accountId: 'acct_alpha',
      providerId: 'OpenAI',
      plaintextKey: secretKey,
    });

    // Metadata never exposes the secret.
    expect(meta.providerId).toBe('openai');
    expect(JSON.stringify(meta)).not.toContain(secretKey);

    // Stored record is encrypted ciphertext, not plaintext.
    const raw = keyStore.getRawRecordForInspection('acct_alpha', 'openai');
    expect(raw).not.toBeNull();
    expect(raw!.ciphertext.toString('utf8')).not.toContain(secretKey);

    // Owning account can decrypt.
    expect(
      await keyStore.getDecryptedKey({ accountId: 'acct_alpha', providerId: 'openai' })
    ).toBe(secretKey);

    // Another account cannot read or decrypt acct_alpha's key.
    expect(
      await keyStore.getDecryptedKey({ accountId: 'acct_beta', providerId: 'openai' })
    ).toBeNull();

    // Even if a stored ciphertext record is tampered with to claim acct_beta, AAD verification fails.
    const tampered = { ...raw!, accountId: 'acct_beta' };
    expect(() =>
      decryptProviderKey(masterKey, {
        accountId: 'acct_beta',
        providerId: 'openai',
        record: tampered,
      })
    ).toThrow();

    // Replace and delete work per account.
    await keyStore.setKey({
      accountId: 'acct_alpha',
      providerId: 'openai',
      plaintextKey: 'sk-replaced-key-1234567890',
    });
    expect(
      await keyStore.getDecryptedKey({ accountId: 'acct_alpha', providerId: 'openai' })
    ).toBe('sk-replaced-key-1234567890');

    expect(await keyStore.deleteKey({ accountId: 'acct_alpha', providerId: 'openai' })).toBe(true);
    expect(await keyStore.listKeyMetadata('acct_alpha')).toEqual([]);
  });

  it('fails closed when master encryption key is missing or malformed', () => {
    expect(() => parseMasterEncryptionKey(undefined)).toThrow();
    expect(() => parseMasterEncryptionKey('too-short')).toThrow();
    expect(() =>
      encryptProviderKey(Buffer.alloc(16), {
        accountId: 'acct_1',
        providerId: 'openai',
        plaintextKey: 'sk-12345',
      })
    ).toThrow(RangeError);
  });
});

describe('Section 5 — Private response cache bypass and account-switch eviction', () => {
  function createMockCacheStorage(initial: Record<string, string[]>): CacheStorageLike & {
    snapshot(): Record<string, string[]>;
  } {
    const stores = new Map<string, Set<string>>();
    for (const [name, urls] of Object.entries(initial)) {
      stores.set(name, new Set(urls));
    }

    return {
      async keys() {
        return Array.from(stores.keys());
      },
      async open(cacheName: string): Promise<CacheLike> {
        if (!stores.has(cacheName)) {
          stores.set(cacheName, new Set());
        }
        const entries = stores.get(cacheName)!;
        return {
          async keys() {
            return Array.from(entries).map((url) => ({ url }));
          },
          async delete(req) {
            const url = typeof req === 'string' ? req : req.url;
            return entries.delete(url);
          },
        };
      },
      async delete(cacheName: string) {
        return stores.delete(cacheName);
      },
      snapshot() {
        const out: Record<string, string[]> = {};
        for (const [name, set] of stores.entries()) {
          out[name] = Array.from(set).sort();
        }
        return out;
      },
    };
  }

  it('classifies API, auth, personalized, and no-store responses as private', () => {
    expect(isCacheablePublicAsset('/offline.html')).toBe(true);
    expect(isCacheablePublicAsset('/_next/static/chunks/main.js')).toBe(true);
    expect(isCacheablePublicAsset('/')).toBe(false);
    expect(isCacheablePublicAsset('/api/session')).toBe(false);

    expect(isPrivateRequestOrResponse({ pathname: '/api/session' })).toBe(true);
    expect(isPrivateRequestOrResponse({ pathname: '/auth/signin' })).toBe(true);
    expect(
      isPrivateRequestOrResponse({
        pathname: '/offline.html',
        requestHeaders: { Authorization: 'Bearer token' },
      })
    ).toBe(true);
    expect(
      isPrivateRequestOrResponse({
        pathname: '/offline.html',
        responseHeaders: { 'Cache-Control': 'private, no-store' },
      })
    ).toBe(true);
    expect(isPrivateRequestOrResponse({ pathname: '/offline.html' })).toBe(false);
  });

  it('evicts legacy v1 cache and any private entries from the active static cache', async () => {
    const cacheStorage = createMockCacheStorage({
      'statminer-v1.0.0': [
        'https://statminer.example/api/session',
        'https://statminer.example/',
      ],
      [CURRENT_STATIC_CACHE_NAME]: [
        'https://statminer.example/offline.html',
        'https://statminer.example/api/chat',
        'https://statminer.example/',
      ],
    });

    const result = await evictLegacyAndPrivateCaches(cacheStorage);
    expect(result.deletedCaches).toEqual(['statminer-v1.0.0']);
    expect(result.evictedUrls).toEqual([
      'https://statminer.example/api/chat',
      'https://statminer.example/',
    ]);
    expect(cacheStorage.snapshot()).toEqual({
      [CURRENT_STATIC_CACHE_NAME]: ['https://statminer.example/offline.html'],
    });
  });

  it('clears all caches and browser storage on account switch so offline requests cannot disclose prior account data', async () => {
    const cacheStorage = createMockCacheStorage({
      [CURRENT_STATIC_CACHE_NAME]: ['https://statminer.example/offline.html'],
      'legacy-cache': ['https://statminer.example/api/session'],
    });

    let localCleared = false;
    let sessionCleared = false;

    const result = await clearPrivateStateOnAccountSwitch({
      cacheStorage,
      localStorage: { clear: () => { localCleared = true; } },
      sessionStorage: { clear: () => { sessionCleared = true; } },
    });

    expect(localCleared).toBe(true);
    expect(sessionCleared).toBe(true);
    expect(result.deletedCaches.sort()).toEqual([CURRENT_STATIC_CACHE_NAME, 'legacy-cache'].sort());
    expect(cacheStorage.snapshot()).toEqual({});
  });

  it('public/sw.js uses v2 static cache and never caches /api/ responses', () => {
    const swSource = fs.readFileSync(path.join(process.cwd(), 'public/sw.js'), 'utf8');
    expect(swSource).toContain("const CACHE_NAME = 'statminer-static-v2'");
    expect(swSource).toContain("cache: 'no-store'");
    expect(swSource).not.toContain('Cache successful API responses');
  });
});
