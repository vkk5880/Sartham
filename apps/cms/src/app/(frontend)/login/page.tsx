import type { Metadata } from 'next';
import { MemberAuthForm } from '@/components/islands/MemberAuthForm';

export const metadata: Metadata = {
  title: 'Sign in',
  robots: { index: false, follow: false },
};

/** Public member sign-in. Cache-pure: no request APIs, no Payload, no admin shell, no admin links. */
export default function LoginPage() {
  return (
    <main className="mx-auto flex min-h-[60vh] max-w-md flex-col justify-center px-4 py-12">
      <MemberAuthForm />
    </main>
  );
}
