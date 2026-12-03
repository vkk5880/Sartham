import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { getPayload } from 'payload'

import config from '@/payload.config'
import { getCmsMode } from '@/lib/cms-mode'
import { readInstalledMetadata } from '@/lib/setup/lockfile'
import { getSetupStatus } from '@/lib/setup/wizard'

import { SetupWizardClient, type SetupCmsMode } from './SetupWizardClient'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export const metadata: Metadata = {
  title: 'First-Boot Setup | Sartham',
  robots: { index: false, follow: false },
}

/** Thrown when install state cannot be proven. Caught by `setup/error.tsx`, never renders the wizard. */
class SetupServiceUnavailableError extends Error {
  readonly status = 503
  constructor() {
    super('Setup is temporarily unavailable.')
    this.name = 'SetupServiceUnavailableError'
  }
}

function resolveMode(): SetupCmsMode {
  try {
    return getCmsMode()
  } catch {
    return 'visual'
  }
}

/** Decides install state before any JSX, so an installed system gets a real 404 with zero wizard bytes. */
async function isInstalled(): Promise<boolean> {
  try {
    if ((await readInstalledMetadata()) !== null) return true
    const payload = await getPayload({ config })
    return (await getSetupStatus({ payload })).installed
  } catch {
    throw new SetupServiceUnavailableError()
  }
}

export default async function SetupPage() {
  if (await isInstalled()) notFound()
  return (
    <main id="main-content" className="flex min-h-screen items-start justify-center bg-background px-4 py-10 text-foreground">
      <SetupWizardClient cmsMode={resolveMode()} />
    </main>
  )
}
