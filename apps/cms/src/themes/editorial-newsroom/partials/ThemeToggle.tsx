'use client'

import { useSyncExternalStore } from 'react'
import { Moon, Sun } from 'lucide-react'

import { Button } from '@/components/ui/button'

export const THEME_MODE_STORAGE_KEY = 'cms-theme-mode'

export interface ThemeToggleProps {
  className?: string
  /** Accessible label while the light scheme is active. */
  labelLight?: string
  /** Accessible label while the dark scheme is active. */
  labelDark?: string
}

function subscribe(onChange: () => void): () => void {
  if (typeof MutationObserver === 'undefined') return () => {}
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  return () => observer.disconnect()
}

function getSnapshot(): boolean {
  return document.documentElement.classList.contains('dark')
}

function getServerSnapshot(): boolean {
  return false
}

export function ThemeToggle({
  className,
  labelLight = 'Switch to dark mode',
  labelDark = 'Switch to light mode',
}: ThemeToggleProps) {
  const isDark = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)

  const handleClick = () => {
    const next = !document.documentElement.classList.contains('dark')
    document.documentElement.classList.toggle('dark', next)
    try {
      window.localStorage.setItem(THEME_MODE_STORAGE_KEY, next ? 'dark' : 'light')
    } catch {
      // Storage may be unavailable (privacy mode); the class flip still applies.
    }
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={className}
      aria-pressed={isDark}
      aria-label={isDark ? labelDark : labelLight}
      data-slot="newsroom-theme-toggle"
      onClick={handleClick}
    >
      {isDark ? <Sun aria-hidden="true" className="size-4" /> : <Moon aria-hidden="true" className="size-4" />}
    </Button>
  )
}
