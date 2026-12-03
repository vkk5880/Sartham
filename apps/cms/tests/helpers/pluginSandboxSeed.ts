/**
 * Test-only seed script for the V2-M1 Door 3 Playwright specs. Runs in its own process (via tsx) so the
 * Payload config is evaluated against this spec's CMS_DATA_DIR even when another spec already loaded it
 * in the same Playwright worker. Input: the JSON in PLUGIN_E2E_SEED.
 */
import { markInstalled } from './installed'

interface SeedInput {
  users: Array<{ email: string; password: string; roles: string[] }>
  schemas: Array<Record<string, unknown>>
  consent: string[]
}

async function main(): Promise<void> {
  const input = JSON.parse(process.env.PLUGIN_E2E_SEED ?? '{}') as SeedInput
  const { runMigrations } = await import('../../src/db/migrations')
  await runMigrations({ driver: 'sqlite' })
  await markInstalled()
  ;(process.env as Record<string, string>).NODE_ENV = 'production' // no dev schema push over the migrated database
  const { getPayload } = await import('payload')
  const { default: config } = await import('../../src/payload.config')
  const payload = await getPayload({ config })
  try {
    for (const user of input.users ?? []) {
      await payload.create({ collection: 'users', data: user as never, overrideAccess: true })
    }
    if ((input.schemas ?? []).length > 0) {
      const { publishSchema } = await import('../../src/lib/schemas/schemaLifecycle')
      for (const definition of input.schemas) await publishSchema(payload, { definition: definition as never })
    }
    const { setPluginConsentState } = await import('../../src/lib/plugins/consentGate')
    for (const pluginId of input.consent ?? []) {
      await setPluginConsentState(payload, { pluginId, enabled: true, actorId: 'e2e' })
    }
  } finally {
    await (payload.db as { destroy?: () => Promise<void> }).destroy?.()
  }
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err)
    process.exit(1)
  },
)
