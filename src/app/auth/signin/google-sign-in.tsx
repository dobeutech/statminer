'use client';

import { useState } from 'react';
import { signIn } from 'next-auth/react';
import { useRouter } from 'next/navigation';

export default function GoogleSignIn() {
  const [pending, setPending] = useState(false);
  const router = useRouter();

  async function handleSignIn() {
    setPending(true);
    try {
      await signIn('google', { callbackUrl: '/' });
    } catch {
      router.push('/auth/error');
    }
  }

  return (
    <button
      type="button"
      disabled={pending}
      onClick={handleSignIn}
      className="w-full rounded-lg bg-cyan-700 px-4 py-3 font-semibold text-white hover:bg-cyan-800 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-cyan-700 disabled:opacity-70"
    >
      {pending ? 'Connecting to Google…' : 'Continue with Google'}
    </button>
  );
}
