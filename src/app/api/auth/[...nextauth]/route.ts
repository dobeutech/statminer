import NextAuth from 'next-auth';
import { createAuthOptions } from '@/lib/auth/nextauth-options';
import { applyPrivateNoStoreHeaders } from '@/lib/auth/access';

async function handler(request: Request, context: unknown) {
  const nextAuthHandler = NextAuth(createAuthOptions());
  const response = await nextAuthHandler(request, context);
  if (response && typeof response === 'object' && 'headers' in response && response.headers instanceof Headers) {
    applyPrivateNoStoreHeaders(response as Response);
  }
  return response;
}

export { handler as GET, handler as POST };
