/** @jest-environment node */

import { execFileSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import { GET as authGet, POST as authPost } from '@/app/api/auth/[...nextauth]/route';
import { POST as chat } from '@/app/api/chat/route';
import * as session from '@/app/api/session/route';
import { POST as testKey } from '@/app/api/test-api-key/route';
import * as webhooks from '@/app/api/webhooks/route';
import * as wsChat from '@/app/api/ws/chat/route';
import { PostgresAccountStore, setDefaultAccountStore } from '@/lib/auth/account-store';
import { authorizeSocketAccount } from '@/lib/auth/require-account';
import { sendToLLMProviders } from '@/lib/llm-providers';

const origin = 'http://localhost:5000';
const cookies = new Map<string, string>();
let googleProfile: { sub: string; email: string; email_verified: boolean };

jest.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'localhost:5000' }),
  cookies: async () => ({
    getAll: () => Array.from(cookies, ([name, value]) => ({ name, value })),
  }),
}));
jest.mock('openid-client', () => {
  const actual = jest.requireActual('openid-client');
  return {
    ...actual,
    Issuer: {
      async discover() {
        return {
          Client: class {
            authorizationUrl(query: Record<string, string>) {
              return `https://google.test/authorize?${new URLSearchParams(query)}`;
            }
            callbackParams({ url }: { url: string }) {
              return Object.fromEntries(new URL(url).searchParams);
            }
            async callback(
              _redirect: string,
              params: Record<string, string>,
              checks: Record<string, string>,
            ) {
              expect(params.code).toBe('test-oauth-code');
              expect(checks.state).toBe(params.state);
              expect(checks.code_verifier).toBeTruthy();
              return { claims: () => googleProfile };
            }
          },
        };
      },
    },
  };
});
jest.mock('@/lib/llm-providers', () => ({ sendToLLMProviders: jest.fn() }));

function saveCookies(response: Response) {
  for (const cookie of response.headers.getSetCookie()) {
    const [pair] = cookie.split(';');
    const separator = pair.indexOf('=');
    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (value) cookies.set(name, decodeURIComponent(value));
    else cookies.delete(name);
  }
}

function request(path: string, init?: RequestInit) {
  return new NextRequest(`${origin}${path}`, init);
}

async function googleCallback(email: string, verified = true) {
  cookies.clear();
  googleProfile = { sub: email, email, email_verified: verified };
  const csrf = await authGet(request('/api/auth/csrf'), { params: { nextauth: ['csrf'] } });
  saveCookies(csrf);
  const { csrfToken } = await csrf.json();
  const started = await authPost(request('/api/auth/signin/google', {
    method: 'POST',
    body: new URLSearchParams({ csrfToken, callbackUrl: origin }),
  }), { params: { nextauth: ['signin', 'google'] } });
  saveCookies(started);
  const state = new URL(started.headers.get('location')!).searchParams.get('state');
  const response = await authGet(request(
    `/api/auth/callback/google?code=test-oauth-code&state=${encodeURIComponent(state!)}`
  ), { params: { nextauth: ['callback', 'google'] } });
  saveCookies(response);
  const location = new URL(response.headers.get('location')!, origin);
  if (location.pathname === '/api/auth/error') {
    return authGet(request(`${location.pathname}${location.search}`), { params: { nextauth: ['error'] } });
  }
  return response;
}

const databaseUrl = process.env.STATMINER_AUTH_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

it('routes misconfigured production sign-in to the generic error page', async () => {
  const env = jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: 'production' });
  delete process.env.DATABASE_URL;
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const browser = await authGet(request('/api/auth/callback/google'), { params: { nextauth: ['callback', 'google'] } });
    expect(browser.status).toBe(303);
    expect(browser.headers.get('location')).toBe('/auth/error');
    expect(browser.headers.get('cache-control')).toContain('no-store');
    const api = await authGet(request('/api/auth/session'), { params: { nextauth: ['session'] } });
    expect(api.status).toBe(503);
    await expect(api.json()).resolves.toEqual({ error: 'Sign-in unavailable' });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('DATABASE_URL'));
  } finally {
    log.mockRestore();
    env.restore();
  }
});

describePostgres('Sign-in with disposable PostgreSQL 16', () => {
  let store: PostgresAccountStore;
  let anotherStore: PostgresAccountStore;
  let env: jest.Replaced<typeof process.env>;

  beforeAll(() => {
    const url = new URL(databaseUrl!);
    if (!url.searchParams.get('host')?.startsWith('/') || url.pathname !== '/statminer_auth_test') {
      throw new Error('Run this suite with scripts/db/test-auth.sh and its local Unix socket.');
    }
    env = jest.replaceProperty(process, 'env', {
      ...process.env,
      DATABASE_URL: databaseUrl,
      NEXTAUTH_URL: origin,
      NEXTAUTH_SECRET: 'test-session-secret-only',
      GOOGLE_CLIENT_ID: 'test-client-id',
      GOOGLE_CLIENT_SECRET: 'test-client-secret',
    });
    store = new PostgresAccountStore(databaseUrl!);
    anotherStore = new PostgresAccountStore(databaseUrl!);
    setDefaultAccountStore(store);
  });

  afterAll(async () => {
    await Promise.all([store?.close(), anotherStore?.close()]);
    env?.restore();
  });

  it('locks an invitation across connections and persists the redeemed account across stores', async () => {
    const { invitation, rawToken } = await store.createInvitation({
      email: '  Race@Example.test ', invitedBy: null,
    });
    expect(invitation.email).toBe('race@example.test');
    expect(invitation.tokenHash).not.toBe(rawToken);
    await expect(store.redeemInvitation({ rawToken, verifiedEmail: 'wrong@example.test' }))
      .resolves.toEqual({ ok: false, reason: 'email_mismatch' });
    const results = await Promise.all([
      store.redeemInvitation({ rawToken, verifiedEmail: invitation.email }),
      anotherStore.redeemInvitation({ rawToken, verifiedEmail: invitation.email }),
    ]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results).toContainEqual({ ok: false, reason: 'already_redeemed' });
    expect(await anotherStore.getAccountByEmail(invitation.email)).toMatchObject({
      email: invitation.email, status: 'active', sessionVersion: 1,
    });
    await expect(store.revokeInvitation({ invitationId: invitation.id })).resolves.toBe(false);
  });

  it('allows only one concurrent email-based redemption of a pending invitation', async () => {
    const email = 'email-race@example.test';
    await store.createInvitation({ email, invitedBy: null });
    const results = await Promise.all([
      store.redeemInvitationForEmail(email),
      anotherStore.redeemInvitationForEmail(email),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await anotherStore.getAccountByEmail(email)).toEqual(results.find(Boolean));
  });

  it('denies expired, revoked, uninvited and unverified sign-ins without opening accounts', async () => {
    await store.createInvitation({ email: 'expired@example.test', invitedBy: null, ttlMs: 1 });
    const { invitation } = await store.createInvitation({ email: 'revoked@example.test', invitedBy: null });
    await store.revokeInvitation({ invitationId: invitation.id });
    await store.createInvitation({ email: 'unverified@example.test', invitedBy: null });

    for (const email of ['expired', 'revoked', 'uninvited', 'unverified'].map(name => `${name}@example.test`)) {
      const response = await googleCallback(email, !email.startsWith('unverified'));
      expect(new URL(response.headers.get('location')!, origin).pathname).toBe('/auth/error');
      expect(cookies.has('next-auth.session-token')).toBe(false);
      expect(await store.getAccountByEmail(email)).toBeNull();
    }
  });

  it.each(['getAccountByEmail', 'redeemInvitationForEmail'] as const)(
    'keeps a database error in %s out of the sign-in redirect',
    async method => {
      const failure = jest.spyOn(store, method).mockRejectedValueOnce(
        Object.assign(new Error('internal database details'), { code: 'DATABASE_TEST_FAILURE' })
      );
      const log = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const denied = await googleCallback('database-failure@example.test');
        const location = new URL(denied.headers.get('location')!, origin);
        expect(location.pathname).toBe('/auth/error');
        expect(location.searchParams.get('error')).toBe('AccessDenied');
        expect(cookies.has('next-auth.session-token')).toBe(false);
        expect(log).toHaveBeenCalledWith(
          'Account lookup or invitation redemption failed', 'DATABASE_TEST_FAILURE'
        );
      } finally {
        failure.mockRestore();
        log.mockRestore();
      }
    }
  );

  it('limits webhook registration, listing, delivery and changes to its owner', async () => {
    const owner = 'webhook-owner@example.test';
    const member = 'webhook-member@example.test';
    for (const email of [owner, member]) await store.createInvitation({ email, invitedBy: null });
    await googleCallback(owner);
    const ownerCookies = new Map(cookies);
    const webhookUrl = 'https://webhook.test/events';
    const triggeredEvent = 'session.created';
    const register = await webhooks.POST(request('/api/webhooks', {
      method: 'POST',
      headers: { 'x-webhook-action': 'register' },
      body: JSON.stringify({
        url: webhookUrl,
        events: [triggeredEvent],
        secret: 'synthetic-webhook-secret',
      }),
    }));
    expect(register.status).toBe(200);
    const { webhook } = await register.json();
    const endpointPath = `/api/webhooks?id=${encodeURIComponent(webhook.id)}`;
    const trigger = () => webhooks.POST(request('/api/webhooks', {
      method: 'POST',
      headers: { 'x-webhook-action': 'trigger' },
      body: JSON.stringify({ event: triggeredEvent, payload: {} }),
    }));
    const delivery = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    try {
      await googleCallback(member);
      await expect((await webhooks.GET()).json()).resolves.toMatchObject({ count: 0 });
      expect((await webhooks.PUT(request(endpointPath, {
        method: 'PUT', body: JSON.stringify({ url: 'https://other.test/events' }),
      }))).status).toBe(404);
      expect((await webhooks.DELETE(request(endpointPath, { method: 'DELETE' }))).status).toBe(404);
      await expect((await trigger()).json()).resolves.toMatchObject({ webhooksTriggered: 0 });
      expect(delivery).not.toHaveBeenCalled();

      cookies.clear();
      for (const [name, value] of ownerCookies) cookies.set(name, value);
      await expect((await webhooks.GET()).json()).resolves.toMatchObject({ count: 1 });
      await expect((await trigger()).json()).resolves.toMatchObject({ successCount: 1 });
      expect(delivery).toHaveBeenCalledWith(webhookUrl, expect.anything());
      expect((await webhooks.DELETE(request(endpointPath, { method: 'DELETE' }))).status).toBe(200);
    } finally {
      delivery.mockRestore();
    }
  });

  it('invites with the owner command, signs in with Google, uses chat, then revokes the session', async () => {
    const email = 'member@example.test';
    const owner = (command: string, target: string) => execFileSync(
      process.execPath,
      ['--experimental-strip-types', 'scripts/auth-owner.mjs', command, target],
      { encoding: 'utf8', env: process.env },
    );
    const revokedInviteId = /inv_[a-f0-9]+/.exec(owner('invite', 'cli-revoked@example.test'))![0];
    expect(owner('revoke-invite', revokedInviteId)).toContain('Revoked');
    expect(owner('invite', email)).toContain('Created');
    const response = await googleCallback(email);
    expect(new URL(response.headers.get('location')!).pathname).toBe('/');
    const issuedCookies = new Map(cookies);
    expect(issuedCookies.has('next-auth.session-token')).toBe(true);
    const account = await anotherStore.getAccountByEmail(email);
    expect(account?.status).toBe('active');

    jest.mocked(sendToLLMProviders).mockResolvedValue([]);
    const chatRequest = () => request('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ message: 'Test chat', providers: ['openai'], streaming: false }),
    });
    expect((await chat(chatRequest())).status).toBe(200);
    expect(sendToLLMProviders).toHaveBeenCalledTimes(1);
    const socketRequest = request('/api/ws/chat', {
      headers: { cookie: `next-auth.session-token=${issuedCookies.get('next-auth.session-token')}` },
    });
    await expect(authorizeSocketAccount(socketRequest)).resolves.toMatchObject({ allowed: true });

    expect(owner('suspend', email)).toContain('suspended');
    await expect(authorizeSocketAccount(socketRequest)).resolves.toMatchObject({
      allowed: false, reason: 'account_suspended',
    });
    const blockedRoutes: Array<[string, () => Promise<Response>]> = [
      ['chat POST', () => chat(chatRequest())],
      ['test-api-key POST', () => testKey(request('/api/test-api-key', { method: 'POST' }))],
      ['session GET', () => session.GET(request('/api/session'))],
      ['session POST', () => session.POST(request('/api/session', { method: 'POST' }))],
      ['session PUT', () => session.PUT(request('/api/session', { method: 'PUT' }))],
      ['session DELETE', () => session.DELETE(request('/api/session', { method: 'DELETE' }))],
      ['webhooks GET', () => webhooks.GET()],
      ['webhooks register', () => webhooks.POST(request('/api/webhooks', {
        method: 'POST', headers: { 'x-webhook-action': 'register' },
      }))],
      ['webhooks trigger', () => webhooks.POST(request('/api/webhooks', {
        method: 'POST', headers: { 'x-webhook-action': 'trigger' },
      }))],
      ['webhooks PUT', () => webhooks.PUT(request('/api/webhooks', { method: 'PUT' }))],
      ['webhooks DELETE', () => webhooks.DELETE(request('/api/webhooks', { method: 'DELETE' }))],
      ['ws/chat GET', () => wsChat.GET(request('/api/ws/chat'))],
      ['ws/chat polling POST', () => wsChat.POST(request('/api/ws/chat?transport=polling', { method: 'POST' }))],
    ];
    for (const [name, call] of blockedRoutes) {
      expect({ route: name, status: (await call()).status }).toEqual({ route: name, status: 401 });
    }
    expect(sendToLLMProviders).toHaveBeenCalledTimes(1);
    const denied = await googleCallback(email);
    expect(new URL(denied.headers.get('location')!, origin).pathname).toBe('/auth/error');

    expect(owner('restore', email)).toContain('active');
    for (const [name, value] of issuedCookies) cookies.set(name, value);
    expect((await chat(chatRequest())).status).toBe(401);
    await expect(authorizeSocketAccount(socketRequest)).resolves.toMatchObject({
      allowed: false, reason: 'session_revoked',
    });
    await googleCallback(email);
    expect((await chat(chatRequest())).status).toBe(200);
  });
});
