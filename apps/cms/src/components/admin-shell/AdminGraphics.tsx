import * as React from 'react'

import { cn } from '@/lib/utils'

/**
 * Payload `admin.components.graphics` slots receive ServerProps (payload, i18n, ...).
 * Only `className` is read; every other prop is ignored and never reaches the DOM.
 */
export interface AdminGraphicsProps {
  className?: string
  [serverProp: string]: unknown
}

function resolveClassName(props: AdminGraphicsProps): string | undefined {
  return typeof props.className === 'string' ? props.className : undefined
}

function Emblem({ size }: { size: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      style={{ flexShrink: 0 }}
    >
      <rect
        x="2"
        y="2"
        width="28"
        height="28"
        rx="8"
        fill="var(--admin-primary, currentColor)"
        stroke="currentColor"
        strokeWidth="0"
      />
      <path
        d="M21 11.5C19.8 10.2 18.1 9.5 16 9.5c-2.6 0-4.5 1.2-4.5 3.1 0 4.3 9.5 2 9.5 6.8 0 2-2 3.1-5 3.1-2.2 0-4-.7-5.2-2"
        stroke="var(--admin-primary-foreground, currentColor)"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** 28px emblem plus the `Sartham` wordmark. Slot: `admin.components.graphics.Logo`. */
export function AdminLogo(props: AdminGraphicsProps = {}) {
  return (
    <span
      className={cn('cms-admin-surface inline-flex items-center gap-2', resolveClassName(props))}
      data-slot="admin-logo"
      style={{ color: 'var(--admin-foreground, currentColor)' }}
    >
      <Emblem size={28} />
      <span className="text-lg font-semibold tracking-tight">Sartham</span>
    </span>
  )
}

/** 24px emblem for the compact icon slot and the collapsed rail. Slot: `admin.components.graphics.Icon`. */
export function AdminIcon(props: AdminGraphicsProps = {}) {
  return (
    <span
      className={cn('cms-admin-surface inline-flex items-center', resolveClassName(props))}
      data-slot="admin-icon"
      role="img"
      aria-label="Sartham Admin"
      title="Sartham Admin"
      style={{ color: 'var(--admin-foreground, currentColor)' }}
    >
      <Emblem size={24} />
      <span className="sr-only">Sartham Admin</span>
    </span>
  )
}
