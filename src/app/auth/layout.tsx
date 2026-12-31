import type { ReactNode } from 'react';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <main className="grid min-h-screen place-items-center bg-gray-50 px-4 py-12 text-gray-900 dark:bg-gray-900 dark:text-gray-100">
      <section className="w-full max-w-sm space-y-5 rounded-xl border border-gray-200 bg-white p-8 dark:border-gray-700 dark:bg-gray-800">
        {children}
      </section>
    </main>
  );
}
