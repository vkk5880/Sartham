/**
 * Test-only helper: marks the temp `CMS_DATA_DIR` as installed by writing a valid `.installed` lockfile.
 *
 * Since V1-M6 the proxy treats a data dir without `.installed` as a fresh install: public routes are
 * `no-store` and the native first-user routes are locked until the setup wizard runs. E2E specs that
 * seed their own database and test an installed site call this right after the migrations.
 * Reads `CMS_DATA_DIR` from the environment, so call it while the env points at the temp data dir.
 */
export async function markInstalled(): Promise<void> {
  const { writeInstalledLockfileAtomic } = await import('../../src/lib/setup/lockfile');
  await writeInstalledLockfileAtomic({
    installedAt: new Date().toISOString(),
    version: 1,
    archetype: 'editorial-newsroom',
    siteName: 'Sartham',
  });
}
