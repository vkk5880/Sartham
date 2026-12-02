import fs from 'node:fs'
import path from 'node:path'
import type { Metadata } from 'next'
import { BackupManagerClient, type BackupManagerInitialData } from '@/components/backups/BackupManagerClient'
import { renderAdminCustomView, type RawRouteParams } from '@/lib/admin/renderAdminCustomView'
import { getDbPath, getUploadsDir } from '@/lib/paths'
import { listRecentBackupJobs } from '@/lib/backups/scheduler'
import { getBackupScheduleState } from '@/lib/backups/scheduleStore'
import { listRegisteredBackupStorageDrivers } from '@/lib/backups/storageRegistry'
import { listTrustedBackupArchives, toBackupArchivePublicDto } from '@/lib/backups/zipExporter'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Backups',
  robots: { index: false, follow: false },
}

export interface BackupsAdminPageProps {
  params?: Promise<RawRouteParams> | RawRouteParams
  searchParams?: Promise<RawRouteParams> | RawRouteParams
}

function fileSize(p: string): number {
  try {
    const st = fs.lstatSync(p)
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

function dirSize(root: string): number {
  let total = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) stack.push(full)
      else if (e.isFile()) total += fileSize(full)
    }
  }
  return total
}

export default async function BackupsAdminPage(props: BackupsAdminPageProps = {}) {
  return renderAdminCustomView({
    allowedRoles: ['superadmin'],
    route: '/admin/custom/backups',
    segments: ['backups'],
    params: props.params,
    searchParams: props.searchParams,
    // Loaded only after the superadmin check. Public DTOs only: no paths, secrets or ciphertext.
    render: async ({ payload }) => {
      const schedule = await getBackupScheduleState(payload)
      const archives = listTrustedBackupArchives().map(toBackupArchivePublicDto)
      const driver = process.env.DB_DRIVER?.trim().toLowerCase() === 'postgres' ? 'postgres' : 'sqlite'
      const initial: BackupManagerInitialData = {
        stats: {
          lastBackupAt: archives[0]?.createdAt ?? null,
          archiveCount: archives.length,
          databaseSizeBytes: driver === 'sqlite' ? fileSize(getDbPath()) + fileSize(`${getDbPath()}-wal`) : null,
          uploadsSizeBytes: dirSize(getUploadsDir()),
          driver,
          storageTarget: schedule.storageDriverId,
        },
        schedule: {
          frequency: schedule.frequency,
          retention: schedule.retention,
          storageDriverId: schedule.storageDriverId,
          ...(schedule.target ? { target: schedule.target } : {}),
          hasCredentials: schedule.hasCredentials,
          credentialSource: schedule.credentialSource,
          ...(schedule.nextDueAt ? { nextDueAt: schedule.nextDueAt } : {}),
        },
        availableStorageDrivers: listRegisteredBackupStorageDrivers(),
        archives,
        recentJobs: (await listRecentBackupJobs(payload, 20)).map((j) => ({ id: j.id, kind: j.kind, status: j.status, stage: j.stage, ...(j.filename ? { filename: j.filename } : {}), ...(j.error ? { error: j.error } : {}) })),
      }
      return <BackupManagerClient initial={initial} />
    },
  })
}
