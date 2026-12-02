'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { useAuth, useTheme } from '@payloadcms/ui'
import { Moon, Sun } from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'

export const ADMIN_SKIN_SWITCHER_OPTIONS = [
  { value: 'default', label: 'Default' },
  { value: 'midnight', label: 'Midnight' },
  { value: 'paper', label: 'Paper' },
  { value: 'contrast', label: 'High contrast' },
] as const

export type AdminSkinOptionValue = (typeof ADMIN_SKIN_SWITCHER_OPTIONS)[number]['value']

export interface AdminSkinSwitcherProps {
  className?: string
}

const SKIN_ATTRIBUTE = 'data-admin-skin'

function toSkin(value: unknown): AdminSkinOptionValue {
  return ADMIN_SKIN_SWITCHER_OPTIONS.some((option) => option.value === value)
    ? (value as AdminSkinOptionValue)
    : 'default'
}

export function AdminSkinSwitcher({ className }: AdminSkinSwitcherProps) {
  const router = useRouter()
  const { user } = useAuth() as { user?: { id?: string | number; adminSkin?: unknown } | null }
  const { theme, setTheme } = useTheme()

  const userId = user?.id
  const hasUser = userId !== undefined && userId !== null && String(userId) !== ''
  const [skin, setSkin] = React.useState<AdminSkinOptionValue>(toSkin(user?.adminSkin))
  const [error, setError] = React.useState('')

  const userSkin = user?.adminSkin
  React.useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync local selection when the server-provided skin changes
    setSkin(toSkin(userSkin))
  }, [userSkin])

  const handleSkinChange = React.useCallback(
    async (value: unknown) => {
      if (!hasUser) return
      const nextSkin = toSkin(value)
      const root = document.documentElement
      const previousAttr = root.getAttribute(SKIN_ATTRIBUTE)
      const previousSkin = skin

      const restore = () => {
        if (previousAttr === null) root.removeAttribute(SKIN_ATTRIBUTE)
        else root.setAttribute(SKIN_ATTRIBUTE, previousAttr)
        setSkin(previousSkin)
        setError('Could not save your skin. Please try again.')
      }

      setError('')
      setSkin(nextSkin)
      root.setAttribute(SKIN_ATTRIBUTE, nextSkin)

      try {
        const response = await fetch(`/api/users/${encodeURIComponent(String(userId))}`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ adminSkin: nextSkin }),
        })
        if (response.status === 200) {
          router.refresh()
        } else {
          restore()
        }
      } catch {
        restore()
      }
    },
    [hasUser, router, skin, userId],
  )

  const isDark = theme === 'dark'
  const toggleLabel = isDark ? 'Switch to light mode' : 'Switch to dark mode'

  return (
    <div className={cn('cms-admin-surface flex items-center gap-2', className)} data-slot="admin-skin-switcher">
      <Select
        value={skin}
        items={ADMIN_SKIN_SWITCHER_OPTIONS.map((option) => ({ ...option }))}
        onValueChange={handleSkinChange}
        disabled={!hasUser}
      >
        <SelectTrigger size="sm" aria-label="Admin skin" className="w-36">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {ADMIN_SKIN_SWITCHER_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={toggleLabel}
        onClick={() => setTheme(isDark ? 'light' : 'dark')}
      >
        {isDark ? <Sun className="size-4" aria-hidden="true" /> : <Moon className="size-4" aria-hidden="true" />}
      </Button>
      <span role="status" aria-live="polite" className="text-xs text-destructive empty:hidden">
        {error}
      </span>
    </div>
  )
}
