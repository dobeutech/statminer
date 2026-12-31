import { redirect } from 'next/navigation';
import AccountChat from '@/components/AccountChat';
import { requireAuthorizedAccount } from '@/lib/auth/require-account';

export const dynamic = 'force-dynamic';

export default async function Home() {
  const auth = await requireAuthorizedAccount();
  if (!auth.allowed) redirect('/auth/signin');
  return <AccountChat />;
}
