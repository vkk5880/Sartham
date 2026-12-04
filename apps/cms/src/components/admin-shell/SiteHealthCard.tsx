import * as React from 'react'

import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'
import type { SiteHealthSnapshot } from '@/lib/admin/telemetryClient'

const MAX_LAYER_BADGES = 3
const MAX_TOP_ROUTES = 5

export interface SiteHealthCardProps {
  /** Sanitized snapshot only. Never pass secrets or internal service URLs. */
  health: SiteHealthSnapshot
  /** `true` for superadmin. Defaults to the safe summary. */
  detailed?: boolean
  className?: string
}

type HealthStatus = 'active' | 'partial' | 'offline'

function resolveStatus(health: SiteHealthSnapshot): HealthStatus {
  const gateway = health.gateway.status === 'online'
  const analytics = health.analytics.status === 'online'
  if (gateway && analytics) return 'active'
  if (gateway || analytics) return 'partial'
  return 'offline'
}

const STATUS_LABEL: Record<HealthStatus, string> = {
  active: 'Online — Telemetry Active',
  partial: 'Online — Partial',
  offline: 'Offline — Standalone Mode',
}

const STATUS_SUMMARY: Record<HealthStatus, string> = {
  active: 'All systems operational.',
  partial: 'Some monitoring services are unavailable. The site continues to operate.',
  offline: 'Running in standalone mode without live monitoring.',
}

function Metric({ label, value, id }: { label: string; value: string; id: string }) {
  return (
    <div className="flex flex-col gap-0.5" data-metric={id}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium">{value}</dd>
    </div>
  )
}

function formatNumber(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '—'
}

function formatMs(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 100) / 100} ms` : '—'
}

export function SiteHealthCard({ health, detailed = false, className }: SiteHealthCardProps) {
  const status = resolveStatus(health)
  const { gateway, analytics } = health
  const layers = (analytics.layers ?? []).slice(0, MAX_LAYER_BADGES)
  const routes = (analytics.topRoutes ?? []).slice(0, MAX_TOP_ROUTES)

  return (
    <Card
      className={cn('cms-admin-surface min-h-[220px]', className)}
      data-slot="site-health-card"
      data-health-status={status}
      data-detailed={detailed ? 'true' : 'false'}
    >
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <CardTitle>Site Health</CardTitle>
        <Badge variant={status === 'offline' ? 'outline' : 'secondary'} data-slot="site-health-status">
          {STATUS_LABEL[status]}
        </Badge>
      </CardHeader>
      <CardContent className="space-y-4">
        {!detailed ? (
          <p className="text-sm text-muted-foreground" data-slot="site-health-summary">
            {STATUS_SUMMARY[status]}
          </p>
        ) : (
          <>
            {status === 'offline' ? (
              <p className="text-sm text-muted-foreground" data-slot="site-health-summary">
                {STATUS_SUMMARY[status]}
              </p>
            ) : null}
            {gateway.status === 'online' ? (
              <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-slot="site-health-gateway">
                <Metric id="hit-ratio" label="L1 Cache Hit Ratio" value={`${formatNumber(gateway.hitRatioPercent)}%`} />
                <Metric id="hits" label="Hits" value={formatNumber(gateway.cacheHits)} />
                <Metric id="misses" label="Misses" value={formatNumber(gateway.cacheMisses)} />
                <Metric id="evictions" label="Evictions" value={formatNumber(gateway.evictions)} />
              </dl>
            ) : null}
            {analytics.status === 'online' ? (
              <div className="space-y-3" data-slot="site-health-analytics">
                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <Metric id="p95-ttfb" label="p95 TTFB" value={formatMs(analytics.p95TtfbMs)} />
                  <Metric id="total-requests" label="Total Requests" value={formatNumber(analytics.totalRequests)} />
                  <Metric
                    id="error-rate"
                    label="Error Rate"
                    value={typeof analytics.errorRatePercent === 'number' ? `${formatNumber(Math.round(analytics.errorRatePercent * 100) / 100)}%` : '—'}
                  />
                </dl>
                {layers.length > 0 ? (
                  <div className="flex flex-wrap gap-2" data-slot="site-health-layers">
                    {layers.map((l) => (
                      <Badge key={l.layer} variant="outline" data-layer={l.layer}>
                        {l.layer}
                      </Badge>
                    ))}
                  </div>
                ) : null}
                {routes.length > 0 ? (
                  <ul className="space-y-1 text-sm" data-slot="site-health-routes">
                    {routes.map((r) => (
                      <li key={r.route} className="flex items-center justify-between gap-3">
                        <span className="truncate">{r.route}</span>
                        <span className="text-muted-foreground">
                          {formatNumber(r.requests)} req · {formatMs(r.p95TtfbMs)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  )
}

export function SiteHealthSkeleton({ className }: { className?: string }) {
  return (
    <Card
      className={cn('cms-admin-surface min-h-[220px]', className)}
      data-slot="site-health-skeleton"
      aria-busy="true"
    >
      <CardHeader>
        <CardTitle>Site Health</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="h-4 w-1/3 animate-pulse rounded bg-muted" />
        <div className="h-4 w-2/3 animate-pulse rounded bg-muted" />
        <div className="h-4 w-1/2 animate-pulse rounded bg-muted" />
      </CardContent>
    </Card>
  )
}
