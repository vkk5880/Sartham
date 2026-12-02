'use client'

import * as React from 'react'

import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { FormIsland } from '@/features/forms/client'
import { cn } from '@/lib/utils'
import { getBlockSurfaceClasses, type BlockVariant } from '@/components/blocks/blockShared'

export type ContactFormVariant = BlockVariant

export interface ContactFormSubmissionData {
  name: string
  email: string
  message: string
  /** Anti-spam honeypot value; always empty for real visitors. */
  _hp_website: string
}

export interface ContactFormProps {
  variant?: ContactFormVariant | string | null
  /** Hydrated form definition (or an unresolved relationship id, which is ignored). */
  form?: unknown
  formDefinition?: unknown
  heading?: string | null
  description?: string | null
  submitLabel?: string | null
  successMessage?: string | null
  submitEndpoint?: string | null
  isPreview?: boolean
  onSubmit?: (data: ContactFormSubmissionData) => void | Promise<void>
  className?: string
}

const DEFAULT_ENDPOINT = '/api/forms/submit'
const LEGACY_ENDPOINT = '/api/form-submissions'
const DEFAULT_SUCCESS = 'Thanks! Your message has been sent.'
const HONEYPOT_NAME = '_hp_website'
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u0020\u007f\\]/
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** True only for relative `/api/...` paths (no scheme, host, protocol-relative or dot segments). */
export function isSafeSubmitEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string') return false
  if (!endpoint.startsWith('/api/') || endpoint.length <= '/api/'.length) return false
  if (UNSAFE_CHARS.test(endpoint) || endpoint.startsWith('//')) return false
  const path = endpoint.split(/[?#]/, 1)[0] ?? ''
  return !path.split('/').some((segment) => segment === '.' || segment === '..')
}

/** Maps blank or legacy endpoints to the default and refuses unsafe ones (falls back to the default). */
export function normalizeContactFormEndpoint(rawEndpoint?: string | null): string {
  if (typeof rawEndpoint !== 'string') return DEFAULT_ENDPOINT
  const trimmed = rawEndpoint.trim()
  if (trimmed === '' || trimmed === LEGACY_ENDPOINT) return DEFAULT_ENDPOINT
  return isSafeSubmitEndpoint(trimmed) ? trimmed : DEFAULT_ENDPOINT
}

function isFormDefinition(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type FieldErrors = Partial<Record<'name' | 'email' | 'message', string>>

export function ContactForm({
  variant,
  form,
  formDefinition,
  heading,
  description,
  submitLabel,
  successMessage,
  submitEndpoint,
  isPreview = false,
  onSubmit,
  className,
}: ContactFormProps): React.ReactElement {
  const uid = React.useId()
  const endpoint = normalizeContactFormEndpoint(submitEndpoint)
  const definition = isFormDefinition(formDefinition)
    ? formDefinition
    : isFormDefinition(form)
      ? form
      : null

  const [errors, setErrors] = React.useState<FieldErrors>({})
  const [status, setStatus] = React.useState<'idle' | 'sending' | 'success' | 'error'>('idle')
  const [formError, setFormError] = React.useState<string | null>(null)

  const surface = getBlockSurfaceClasses(variant)
  const title = heading?.trim() || null
  const intro = description?.trim() || null
  const label = submitLabel?.trim() || 'Send Message'

  const header =
    title || intro ? (
      <CardHeader>
        {title ? <CardTitle>{title}</CardTitle> : null}
        {intro ? <CardDescription>{intro}</CardDescription> : null}
      </CardHeader>
    ) : null

  if (definition) {
    return (
      <section className={cn('py-12', surface, className)} data-block="contact-form">
        <Card className="mx-auto max-w-xl">
          {header}
          <CardContent>
            <FormIsland
              // The M3 FormIsland owns the FormDefinition type; the host passes it through.
              form={definition as never}
              submitEndpoint={endpoint}
              isPreview={isPreview}
              hideTitle={Boolean(title)}
            />
          </CardContent>
        </Card>
      </section>
    )
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isPreview || status === 'sending') return
    const data = new FormData(event.currentTarget)
    const value = (key: string) => {
      const v = data.get(key)
      return typeof v === 'string' ? v.trim() : ''
    }
    const payload: ContactFormSubmissionData = {
      name: value('name'),
      email: value('email'),
      message: value('message'),
      _hp_website: value(HONEYPOT_NAME),
    }

    const next: FieldErrors = {}
    if (!payload.name) next.name = 'Name is required.'
    if (!payload.email) next.email = 'Email is required.'
    else if (!EMAIL_PATTERN.test(payload.email)) next.email = 'Enter a valid email address.'
    if (!payload.message) next.message = 'Message is required.'
    setErrors(next)
    setFormError(null)
    if (Object.keys(next).length > 0) return

    // Honeypot filled: act as if sent, send nothing.
    if (payload._hp_website !== '') {
      setStatus('success')
      return
    }

    setStatus('sending')
    try {
      if (onSubmit) {
        await onSubmit(payload)
      } else {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
        if (!response.ok) throw new Error('Request failed')
      }
      setStatus('success')
    } catch {
      setStatus('error')
      setFormError('Something went wrong. Please try again.')
    }
  }

  const fieldId = (name: string) => `${uid}-${name}`
  const errorId = (name: string) => `${uid}-${name}-error`

  return (
    <section className={cn('py-12', surface, className)} data-block="contact-form">
      <Card className="mx-auto max-w-xl">
        {header}
        <CardContent>
          {status === 'success' ? (
            <p role="status">{successMessage?.trim() || DEFAULT_SUCCESS}</p>
          ) : (
            <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-4">
              {(
                [
                  ['name', 'Name', 'text'],
                  ['email', 'Email', 'email'],
                ] as const
              ).map(([name, text, type]) => (
                <div key={name} className="flex flex-col gap-1.5 text-left">
                  <label htmlFor={fieldId(name)} className="text-sm font-medium">
                    {text}
                  </label>
                  <Input
                    id={fieldId(name)}
                    name={name}
                    type={type}
                    autoComplete={name}
                    aria-invalid={errors[name] ? true : undefined}
                    aria-describedby={errors[name] ? errorId(name) : undefined}
                  />
                  {errors[name] ? (
                    <p id={errorId(name)} role="alert" className="text-sm text-destructive">
                      {errors[name]}
                    </p>
                  ) : null}
                </div>
              ))}
              <div className="flex flex-col gap-1.5 text-left">
                <label htmlFor={fieldId('message')} className="text-sm font-medium">
                  Message
                </label>
                <textarea
                  id={fieldId('message')}
                  name="message"
                  rows={5}
                  aria-invalid={errors.message ? true : undefined}
                  aria-describedby={errors.message ? errorId('message') : undefined}
                  className="min-h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive"
                />
                {errors.message ? (
                  <p id={errorId('message')} role="alert" className="text-sm text-destructive">
                    {errors.message}
                  </p>
                ) : null}
              </div>
              <div
                aria-hidden="true"
                style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}
              >
                <input type="text" name={HONEYPOT_NAME} tabIndex={-1} autoComplete="off" defaultValue="" />
              </div>
              {formError ? (
                <p role="alert" className="text-sm text-destructive">
                  {formError}
                </p>
              ) : null}
              <Button type="submit" disabled={status === 'sending'}>
                {label}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </section>
  )
}
