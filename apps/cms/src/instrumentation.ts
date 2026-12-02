export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { installPublicHtmlCspResponseHook } = await import('@/lib/runtime/publicHtmlCsp');
  installPublicHtmlCspResponseHook();
}
