import * as React from 'react'
import Link from 'next/link'
import type { ThemeAuthorProfile } from '@sartham/sdk/themes'

import { sanitizeMediaUrl } from '@/components/blocks/blockShared'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'

export interface AuthorCardProps {
  author: ThemeAuthorProfile
  className?: string
}

function safeSegment(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim()
  if (v === '' || v === '.' || v === '..') return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s/\\?#%]/.test(v)) return null
  return v
}

function safeSocialUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  try {
    const u = new URL(trimmed)
    return u.protocol === 'http:' || u.protocol === 'https:' ? trimmed : null
  } catch {
    return null
  }
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  const first = Array.from(parts[0])[0] ?? ''
  const last = parts.length > 1 ? (Array.from(parts[parts.length - 1])[0] ?? '') : ''
  return (first + last).toUpperCase()
}

export function AuthorCard({ author, className }: AuthorCardProps) {
  const slug = safeSegment(author.slug)
  const avatarUrl = sanitizeMediaUrl(author.avatar?.url ?? author.avatarUrl)
  const socials = (author.socials ?? [])
    .map((s) => ({ label: s.label, url: safeSocialUrl(s.url) }))
    .filter((s): s is { label: string; url: string } => s.url !== null)

  return (
    <Card data-slot="author-card" className={cn('bg-card text-card-foreground border-border', className)}>
      <CardHeader>
        <div className="flex items-center gap-3">
          <Avatar className="size-12">
            {avatarUrl ? <AvatarImage src={avatarUrl} alt={author.avatar?.alt?.trim() || author.name} /> : null}
            <AvatarFallback className="text-foreground">{initials(author.name)}</AvatarFallback>
          </Avatar>
          <div className="flex flex-col gap-1">
            <CardTitle>
              {slug ? (
                <Link href={`/blog/author/${slug}`} className="hover:underline">
                  {author.name}
                </Link>
              ) : (
                author.name
              )}
            </CardTitle>
            {author.role ? <Badge variant="secondary">{author.role}</Badge> : null}
          </div>
        </div>
      </CardHeader>
      {author.bio || socials.length > 0 ? (
        <CardContent className="flex flex-col gap-3">
          {author.bio ? <p className="text-sm text-muted-foreground">{author.bio}</p> : null}
          {socials.length > 0 ? (
            <ul className="flex flex-wrap gap-3 text-sm">
              {socials.map((s) => (
                <li key={s.url}>
                  <a href={s.url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
                    {s.label}
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
        </CardContent>
      ) : null}
    </Card>
  )
}
