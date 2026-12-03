'use client'

import { useState, type KeyboardEvent, type ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export type AIPromptInputProps = {
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  onSubmit: (prompt: string) => void | Promise<void>
  onStop?: () => void
  placeholder?: string
  disabled?: boolean
  isLoading?: boolean
  submitLabel?: string
  maxLength?: number
  helperText?: string
  toolbar?: ReactNode
  ariaLabel?: string
  className?: string
}

export function AIPromptInput({
  value,
  defaultValue = '',
  onValueChange,
  onSubmit,
  onStop,
  placeholder = 'Ask the assistant…',
  disabled = false,
  isLoading = false,
  submitLabel = 'Send',
  maxLength,
  helperText,
  toolbar,
  ariaLabel = 'Prompt',
  className,
}: AIPromptInputProps) {
  const [internal, setInternal] = useState(defaultValue)
  const controlled = value !== undefined
  const text = controlled ? value : internal

  const setText = (next: string) => {
    const bounded = maxLength !== undefined ? next.slice(0, maxLength) : next
    if (!controlled) setInternal(bounded)
    onValueChange?.(bounded)
  }

  const submit = () => {
    const prompt = text.trim()
    if (!prompt || disabled || isLoading) return
    void onSubmit(prompt)
    if (!controlled) setInternal('')
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    submit()
  }

  return (
    <form
      data-slot="ai-prompt-input"
      className={cn(
        'flex flex-col gap-2 rounded-lg border border-[var(--admin-border)] bg-[var(--admin-card)] p-2',
        className,
      )}
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <textarea
        aria-label={ariaLabel}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        disabled={disabled}
        maxLength={maxLength}
        rows={3}
        className="w-full resize-none rounded-md border border-[var(--admin-input)] bg-[var(--admin-background)] px-3 py-2 text-sm text-[var(--admin-foreground)] outline-none placeholder:text-[var(--admin-muted-foreground)] focus-visible:ring-2 focus-visible:ring-[var(--admin-ring)] disabled:cursor-not-allowed disabled:opacity-50"
      />
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--admin-muted-foreground)]">
          {toolbar}
          {helperText ? <span>{helperText}</span> : null}
        </div>
        <div className="flex items-center gap-2">
          {maxLength !== undefined ? (
            <span className="text-xs text-[var(--admin-muted-foreground)]">
              {text.length}/{maxLength}
            </span>
          ) : null}
          {isLoading && onStop ? (
            <Button type="button" variant="outline" size="sm" onClick={onStop}>
              Stop
            </Button>
          ) : (
            <Button type="submit" size="sm" disabled={disabled || isLoading || text.trim().length === 0}>
              {submitLabel}
            </Button>
          )}
        </div>
      </div>
    </form>
  )
}
