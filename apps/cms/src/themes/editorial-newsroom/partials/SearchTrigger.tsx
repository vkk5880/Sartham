'use client'

import Link from 'next/link'
import { Search } from 'lucide-react'

import { Button, buttonVariants } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export interface SearchTriggerProps {
  className?: string
  /** Accessible label. Defaults to `Search articles`. */
  label?: string
  /** When set, called on click instead of navigating to `/blog?q=`. */
  onOpenSearch?: () => void
}

export function SearchTrigger({ className, label = 'Search articles', onOpenSearch }: SearchTriggerProps) {
  if (onOpenSearch) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={className}
        aria-label={label}
        data-slot="newsroom-search-trigger"
        onClick={() => onOpenSearch()}
      >
        <Search aria-hidden="true" className="size-4" />
      </Button>
    )
  }

  return (
    <Link
      href="/blog?q="
      aria-label={label}
      data-slot="newsroom-search-trigger"
      className={cn(buttonVariants({ variant: 'ghost', size: 'icon' }), className)}
    >
      <Search aria-hidden="true" className="size-4" />
    </Link>
  )
}
