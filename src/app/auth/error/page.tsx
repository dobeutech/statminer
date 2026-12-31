import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = { title: 'Sign-in error | StatMiner', robots: { index: false } };

export default function SignInErrorPage() {
  return (
    <>
      <h1 className="text-2xl font-semibold">Couldn’t sign in to StatMiner</h1>
      <p>Please try again. If the problem continues, contact the site owner.</p>
      <Link href="/auth/signin" className="inline-block font-semibold text-cyan-800 underline dark:text-cyan-300">
        Return to sign-in
      </Link>
    </>
  );
}
