import NextAuth from 'next-auth';
import type { NextAuthOptions } from 'next-auth';
import { createAuthOptions } from '@/lib/auth/nextauth-options';
import { applyPrivateNoStoreHeaders } from '@/lib/auth/access';

async function handler(request: Request, context: unknown) {
  let options: NextAuthOptions;
  try {
    options = createAuthOptions();
  } catch {
    console.error('Unable to configure sign-in. DATABASE_URL is required in production.');
    const path = new URL(request.url).pathname;
    if (path.startsWith('/api/auth/signin') || path.startsWith('/api/auth/callback')) {
      return applyPrivateNoStoreHeaders(new Response(null, {
        status: 303,
        headers: { Location: '/auth/error' },
      }));
    }
    return applyPrivateNoStoreHeaders(Response.json({ error: 'Sign-in unavailable' }, { status: 503 }));
  }
  const nextAuthHandler = NextAuth(options);
  const response = await nextAuthHandler(request, context);
  if (response && typeof response === 'object' && 'headers' in response && response.headers instanceof Headers) {
    applyPrivateNoStoreHeaders(response as Response);
  }
  return response;
}

export { handler as GET, handler as POST };
