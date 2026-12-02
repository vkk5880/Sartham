import * as React from 'react'

import { QuickDraftCard } from '@/components/admin-shell/QuickDraftCard'
import { SiteHealthCard, SiteHealthSkeleton } from '@/components/admin-shell/SiteHealthCard'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { normalizeUserRoles } from '@/lib/admin/requireAdminRole'
import { fetchSiteHealth } from '@/lib/admin/telemetryClient'

const RECENT_ACTIVITY_LIMIT = 8

/** Minimal Payload surface the dashboard reads. Keeps the view testable without a live Payload. */
interface DashboardPayload {
  collections?: Record<string, unknown>
  count: (args: Record<string, unknown>) => Promise<{ totalDocs: number }>
  find: (args: Record<string, unknown>) => Promise<{ docs: unknown[] }>
}

/** Payload `AdminViewServerProps` subset. Payload mounts this view inside its own `DefaultTemplate`. */
export interface DashboardViewProps {
  payload?: DashboardPayload
  user?: unknown
  initPageResult?: { req?: { payload?: DashboardPayload; user?: unknown } }
  [serverProp: string]: unknown
}

interface ActivityEntry {
  id: string
  action: string
  entityCollection: string
  aiBatchId: string
  createdAt: string
}

/** True when `slug` is a registered collection. Must guard every optional query. */
export function hasCollection(payload: { collections?: Record<string, unknown> } | undefined, slug: string): boolean {
  return Boolean(payload?.collections && Object.prototype.hasOwnProperty.call(payload.collections, slug))
}

async function safeCount(
  payload: DashboardPayload,
  slug: string,
  where: Record<string, unknown> | undefined,
  user: unknown,
  overrideAccess: boolean,
): Promise<number | null> {
  if (!hasCollection(payload, slug)) return null
  try {
    const result = await payload.count({
      collection: slug,
      ...(where ? { where } : {}),
      overrideAccess,
      ...(overrideAccess ? {} : { user }),
    })
    return result.totalDocs
  } catch {
    return null
  }
}

async function loadRecentActivity(payload: DashboardPayload, user: unknown): Promise<ActivityEntry[]> {
  if (!hasCollection(payload, 'audit-logs')) return []
  try {
    const result = await payload.find({
      collection: 'audit-logs',
      limit: RECENT_ACTIVITY_LIMIT,
      sort: '-createdAt',
      depth: 0,
      overrideAccess: false,
      user,
    })
    return result.docs.map((raw) => {
      const doc = raw as Record<string, unknown>
      return {
        id: String(doc.id ?? ''),
        action: typeof doc.action === 'string' ? doc.action : '',
        entityCollection: typeof doc.entityCollection === 'string' ? doc.entityCollection : '',
        aiBatchId: typeof doc.aiBatchId === 'string' ? doc.aiBatchId : '',
        createdAt: typeof doc.createdAt === 'string' ? doc.createdAt : '',
      }
    })
  } catch {
    return []
  }
}

/** Streams in after the dashboard shell. `fetchSiteHealth` never throws and settles within ~550 ms. */
async function SiteHealthLoader({ detailed }: { detailed: boolean }) {
  const health = await fetchSiteHealth()
  return <SiteHealthCard health={health} detailed={detailed} />
}

function CountRow({ label, count, testId }: { label: string; count: number | null; testId: string }) {
  return (
    <li className="flex items-center justify-between gap-3 text-sm" data-glance={testId}>
      <span>{label}</span>
      <Badge variant="secondary" data-count={testId}>
        {count ?? 0}
      </Badge>
    </li>
  )
}

export async function DashboardView(props: DashboardViewProps) {
  const payload = props.payload ?? props.initPageResult?.req?.payload
  const user = props.user ?? props.initPageResult?.req?.user
  if (!payload) return null

  const roles = normalizeUserRoles(user)
  const isSuperadmin = roles.includes('superadmin')
  const isAdminStaff = isSuperadmin || roles.includes('editor')
  const showCustomEntries = isAdminStaff && hasCollection(payload, 'custom_entries')
  const showUsers = isSuperadmin && hasCollection(payload, 'users')

  const [postsPublished, postsDraft, pagesPublished, pagesDraft, customPublished, customDraft, activeUsers, activity] =
    await Promise.all([
      safeCount(payload, 'posts', { _status: { equals: 'published' } }, user, false),
      safeCount(payload, 'posts', { _status: { equals: 'draft' } }, user, false),
      safeCount(payload, 'pages', { _status: { equals: 'published' } }, user, false),
      safeCount(payload, 'pages', { _status: { equals: 'draft' } }, user, false),
      showCustomEntries
        ? safeCount(payload, 'custom_entries', { status: { equals: 'published' } }, user, true)
        : Promise.resolve(null),
      showCustomEntries
        ? safeCount(payload, 'custom_entries', { status: { equals: 'draft' } }, user, true)
        : Promise.resolve(null),
      showUsers ? safeCount(payload, 'users', undefined, user, false) : Promise.resolve(null),
      isSuperadmin ? loadRecentActivity(payload, user) : Promise.resolve([] as ActivityEntry[]),
    ])

  return (
    <div className="cms-admin-surface space-y-6 p-6" data-admin-dashboard="true">
      <div className="grid gap-6 lg:grid-cols-2">
        <Card data-slot="at-a-glance">
          <CardHeader>
            <CardTitle>At a Glance</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2">
              <CountRow label="Posts published" count={postsPublished} testId="posts-published" />
              <CountRow label="Posts draft" count={postsDraft} testId="posts-draft" />
              <CountRow label="Pages published" count={pagesPublished} testId="pages-published" />
              <CountRow label="Pages draft" count={pagesDraft} testId="pages-draft" />
              {showCustomEntries ? (
                <>
                  <CountRow label="Custom Entries published" count={customPublished} testId="custom-entries-published" />
                  <CountRow label="Custom Entries draft" count={customDraft} testId="custom-entries-draft" />
                </>
              ) : null}
              {showUsers ? <CountRow label="Active Users" count={activeUsers} testId="users-active" /> : null}
            </ul>
          </CardContent>
        </Card>

        <QuickDraftCard />
      </div>

      <section data-slot="site-health">
        {/* slot:site-health */}
        <React.Suspense fallback={<SiteHealthSkeleton />}>
          <SiteHealthLoader detailed={isSuperadmin} />
        </React.Suspense>
      </section>

      {isSuperadmin && hasCollection(payload, 'audit-logs') ? (
        <Card data-slot="recent-activity">
          <CardHeader>
            <CardTitle>Recent Activity &amp; AI Batches</CardTitle>
          </CardHeader>
          <CardContent>
            {activity.length === 0 ? (
              <p className="text-sm text-muted-foreground">No recent activity.</p>
            ) : (
              <ul className="space-y-2">
                {activity.map((entry) => (
                  <li key={entry.id} className="flex items-center justify-between gap-3 text-sm" data-activity-id={entry.id}>
                    <span>
                      {entry.action || 'event'}
                      {entry.entityCollection ? ` · ${entry.entityCollection}` : ''}
                      {entry.createdAt ? ` · ${entry.createdAt}` : ''}
                    </span>
                    {entry.aiBatchId ? (
                      <a
                        className="underline"
                        href={`/admin/custom/undo?batchId=${encodeURIComponent(entry.aiBatchId)}`}
                      >
                        Revert Batch
                      </a>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      ) : null}
    </div>
  )
}
