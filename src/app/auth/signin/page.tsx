import type { Metadata } from 'next';
import GoogleSignIn from './google-sign-in';

export const metadata: Metadata = { title: 'Sign in | StatMiner', robots: { index: false } };

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[] }>;
}) {
  const { error } = await searchParams;
  return (
    <>
      <h1 className="text-2xl font-semibold">Sign in to StatMiner</h1>
      {error && <p role="alert">Sign-in was unsuccessful. Please try again.</p>}
      <GoogleSignIn />
    </>
  );
}
