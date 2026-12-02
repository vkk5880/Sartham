'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Search } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { buttonVariants } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export interface CommandPaletteProps {
  className?: string
}

type CommandSearchGroup = 'Documents' | 'Content Types' | 'Admin Routes'

/** Mirrors the shape returned by `GET /api/admin/command-search` (route.ts exports). */
interface CommandSearchResultItem {
  id: string
  group: CommandSearchGroup
  label: string
  href: string
  description?: string
}

const GROUP_ORDER: readonly CommandSearchGroup[] = ['Documents', 'Content Types', 'Admin Routes']
const DEBOUNCE_MS = 120
const MIN_QUERY = 2
const LISTBOX_ID = 'cms-command-palette-listbox'

function isCommandSearchItem(value: unknown): value is CommandSearchResultItem {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.id === 'string' &&
    typeof v.label === 'string' &&
    typeof v.href === 'string' &&
    typeof v.group === 'string' &&
    (GROUP_ORDER as readonly string[]).includes(v.group)
  )
}

export function CommandPalette({ className }: CommandPaletteProps) {
  const router = useRouter()
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [items, setItems] = React.useState<CommandSearchResultItem[]>([])
  const [active, setActive] = React.useState(0)
  const triggerRef = React.useRef<HTMLButtonElement | null>(null)
  const skipFocusBack = React.useRef(false)
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const controllerRef = React.useRef<AbortController | null>(null)

  const cancelPending = React.useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (controllerRef.current) {
      controllerRef.current.abort()
      controllerRef.current = null
    }
  }, [])

  // Global shortcut: registered only while the dialog is closed, removed on open and on unmount.
  React.useEffect(() => {
    if (open) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        skipFocusBack.current = false
        setOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open])

  // Debounced search with request cancellation.
  React.useEffect(() => {
    cancelPending()
    if (!open) return undefined
    const trimmed = query.trim()
    if (trimmed.length < MIN_QUERY) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset results when the query is below the minimum length
      setItems([])
      setActive(0)
      return undefined
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      const controller = new AbortController()
      controllerRef.current = controller
      void (async () => {
        try {
          const response = await fetch(`/api/admin/command-search?q=${encodeURIComponent(trimmed)}`, {
            credentials: 'same-origin',
            signal: controller.signal,
            headers: { accept: 'application/json' },
          })
          if (!response.ok) {
            setItems([])
            return
          }
          const data = (await response.json()) as { items?: unknown }
          if (controller.signal.aborted) return
          const raw = Array.isArray(data.items) ? data.items.filter(isCommandSearchItem) : []
          const ordered = GROUP_ORDER.flatMap((group) => raw.filter((item) => item.group === group))
          setItems(ordered)
          setActive(0)
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') return
          if (controller.signal.aborted) return
          setItems([])
        } finally {
          if (controllerRef.current === controller) controllerRef.current = null
        }
      })()
    }, DEBOUNCE_MS)
    return cancelPending
  }, [open, query, cancelPending])

  React.useEffect(() => cancelPending, [cancelPending])

  const handleOpenChange = React.useCallback(
    (next: boolean) => {
      setOpen(next)
      if (!next) {
        cancelPending()
        setQuery('')
        setItems([])
        setActive(0)
      }
    },
    [cancelPending],
  )

  const choose = React.useCallback(
    (item: CommandSearchResultItem) => {
      skipFocusBack.current = true
      handleOpenChange(false)
      router.push(item.href)
    },
    [handleOpenChange, router],
  )

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' && items.length > 0) {
      event.preventDefault()
      setActive((index) => (index + 1) % items.length)
    } else if (event.key === 'ArrowUp' && items.length > 0) {
      event.preventDefault()
      setActive((index) => (index - 1 + items.length) % items.length)
    } else if (event.key === 'Enter') {
      const item = items[active]
      if (item) {
        event.preventDefault()
        choose(item)
      }
    }
  }

  const optionId = (index: number) => `cms-command-palette-option-${index}`
  const activeId = items[active] ? optionId(active) : undefined
  const hasQuery = query.trim().length >= MIN_QUERY

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+K Meta+K"
        data-slot="command-palette-trigger"
        className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), className)}
        onClick={() => {
          skipFocusBack.current = false
          setOpen(true)
        }}
      >
        <Search className="size-4" aria-hidden="true" />
        <span>Search</span>
        <kbd className="text-xs text-muted-foreground">⌘K</kbd>
      </button>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          showCloseButton={false}
          className="top-24 translate-y-0 gap-3 p-4"
          initialFocus={true}
          finalFocus={() => (skipFocusBack.current ? false : (triggerRef.current ?? true))}
        >
          <DialogTitle className="sr-only">Command palette</DialogTitle>
          <DialogDescription className="sr-only">Search documents and admin pages.</DialogDescription>
          <Input
            role="combobox"
            aria-label="Search documents and admin pages"
            aria-expanded={items.length > 0}
            aria-controls={LISTBOX_ID}
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            autoComplete="off"
            placeholder="Search…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onInputKeyDown}
          />
          <div id={LISTBOX_ID} role="listbox" aria-label="Results" className="max-h-80 overflow-y-auto">
            {GROUP_ORDER.map((group) => {
              const groupItems = items.filter((item) => item.group === group)
              if (groupItems.length === 0) return null
              return (
                <div key={group} role="group" aria-label={group} data-slot="command-palette-group">
                  <div className="px-2 py-1">
                    <Badge variant="secondary">{group}</Badge>
                  </div>
                  {groupItems.map((item) => {
                    const index = items.indexOf(item)
                    const selected = index === active
                    return (
                      <div
                        key={`${item.group}:${item.id}`}
                        id={optionId(index)}
                        role="option"
                        aria-selected={selected}
                        data-active={selected ? 'true' : undefined}
                        className={cn(
                          'flex cursor-pointer flex-col rounded-md px-2 py-1.5 text-sm',
                          selected && 'bg-accent text-accent-foreground',
                        )}
                        onMouseMove={() => setActive(index)}
                        onClick={() => choose(item)}
                      >
                        <span>{item.label}</span>
                        {item.description ? (
                          <span className="text-xs text-muted-foreground">{item.description}</span>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              )
            })}
          </div>
          {hasQuery && items.length === 0 ? (
            <p role="status" className="px-2 text-sm text-muted-foreground">
              No results
            </p>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}
