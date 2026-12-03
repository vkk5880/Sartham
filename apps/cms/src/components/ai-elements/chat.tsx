'use client'

import type { ReactNode } from 'react'

import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Card } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'

export type AIChatRole = 'user' | 'assistant' | 'system' | 'tool'

export type AIChatMessage = {
  id: string
  role: AIChatRole
  content: string
  createdAt?: string | number | Date
  name?: string
  status?: 'pending' | 'streaming' | 'complete' | 'error'
}

export type AIChatProps = {
  messages: readonly AIChatMessage[]
  title?: string
  subtitle?: string
  isStreaming?: boolean
  emptyState?: ReactNode
  headerAction?: ReactNode
  footer?: ReactNode
  className?: string
  children?: ReactNode
}

const ROLE_LABEL: Record<AIChatRole, string> = {
  user: 'You',
  assistant: 'Assistant',
  system: 'System',
  tool: 'Tool',
}

function formatTime(value: AIChatMessage['createdAt']): string | null {
  if (value === undefined) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function Message({ message }: { message: AIChatMessage }) {
  const isUser = message.role === 'user'
  const label = message.name ?? ROLE_LABEL[message.role]
  const time = formatTime(message.createdAt)
  return (
    <li
      data-slot="ai-chat-message"
      data-role={message.role}
      className={cn('flex gap-3', isUser && 'flex-row-reverse')}
    >
      <Avatar className="size-7">
        <AvatarFallback className="text-xs">{label.slice(0, 1).toUpperCase()}</AvatarFallback>
      </Avatar>
      <div className={cn('flex min-w-0 max-w-[85%] flex-col gap-1', isUser && 'items-end')}>
        <div className="flex items-center gap-2 text-xs text-[var(--admin-muted-foreground)]">
          <span>{label}</span>
          {time ? <time dateTime={time}>{time}</time> : null}
          {message.status && message.status !== 'complete' ? (
            <Badge variant={message.status === 'error' ? 'destructive' : 'outline'}>{message.status}</Badge>
          ) : null}
        </div>
        <p
          className={cn(
            'whitespace-pre-wrap break-words rounded-lg border border-[var(--admin-border)] px-3 py-2 text-sm',
            isUser
              ? 'bg-[var(--admin-primary)] text-[var(--admin-primary-foreground)]'
              : 'bg-[var(--admin-muted)] text-[var(--admin-foreground)]',
          )}
        >
          {message.content}
        </p>
      </div>
    </li>
  )
}

export function AIChat({
  messages,
  title,
  subtitle,
  isStreaming = false,
  emptyState,
  headerAction,
  footer,
  className,
  children,
}: AIChatProps) {
  const hasHeader = Boolean(title || subtitle || headerAction)
  return (
    <Card
      data-slot="ai-chat"
      className={cn(
        'gap-0 border-[var(--admin-border)] bg-[var(--admin-card)] py-0 text-[var(--admin-card-foreground)]',
        className,
      )}
    >
      {hasHeader ? (
        <>
          <header className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              {title ? <h2 className="truncate text-sm font-semibold">{title}</h2> : null}
              {subtitle ? <p className="truncate text-xs text-[var(--admin-muted-foreground)]">{subtitle}</p> : null}
            </div>
            {headerAction}
          </header>
          <Separator />
        </>
      ) : null}
      <div
        role="log"
        aria-live="polite"
        aria-label={title ?? 'Conversation'}
        aria-busy={isStreaming}
        className="flex max-h-[32rem] min-h-40 flex-col gap-4 overflow-y-auto px-4 py-4"
      >
        {messages.length === 0 ? (
          <div className="text-sm text-[var(--admin-muted-foreground)]">{emptyState ?? 'No messages yet.'}</div>
        ) : (
          <ul className="flex flex-col gap-4">
            {messages.map((message) => (
              <Message key={message.id} message={message} />
            ))}
          </ul>
        )}
        {children}
        {isStreaming ? (
          <Badge variant="outline" role="status" className="self-start">
            Thinking…
          </Badge>
        ) : null}
      </div>
      {footer ? (
        <>
          <Separator />
          <div className="px-4 py-3">{footer}</div>
        </>
      ) : null}
    </Card>
  )
}
