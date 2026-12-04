export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { installPublicHtmlCspResponseHook } = await import('@/lib/runtime/publicHtmlCsp');
  installPublicHtmlCspResponseHook();
  // Apply committed migrations before Payload init and /api/health. Idempotent and lock-guarded across workers.
  if (process.env.CMS_SKIP_BOOT_MIGRATIONS !== '1' && process.env.NEXT_PHASE !== 'phase-production-build') {
    try {
      const { runMigrations } = await import('@/db/migrations');
      await runMigrations();
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', event: 'boot_migrations_failed', message: (error as Error)?.message }));
    }
  }
}
