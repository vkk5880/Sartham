'use client'
/* eslint-disable @next/next/no-html-link-for-pages -- after install the links need full page loads: /admin is a separate plane and / must render fresh. */

import * as React from 'react'

import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import {
  ARCHETYPE_METADATA,
  SETUP_PRESET_IDS,
  STRONG_PASSWORD_RULES,
  SetupPayloadSchema,
  validateStrongPassword,
  type HeadlessSetupSummary,
  type SetupArchetypeId,
  type SetupPresetId,
} from '@/lib/setup/contracts'
import { THEME_PRESETS } from '@/lib/themes/presets'

import { ArchetypeCardGrid } from './ArchetypeCardGrid'

export type SetupCmsMode = 'visual' | 'studio' | 'headless'

export interface SetupWizardClientProps {
  cmsMode?: SetupCmsMode
}

export const PRESET_LABELS: Readonly<Record<SetupPresetId, string>> = Object.freeze({
  'newsroom-classic': 'Newsroom Classic',
  'midnight-ink': 'Midnight Ink',
  'editorial-serif': 'Editorial Serif',
  'minimal-saas': 'Minimal SaaS',
  'warm-paper': 'Warm Paper',
  'high-contrast': 'High Contrast',
})

type FieldName =
  | 'adminName'
  | 'adminEmail'
  | 'adminPassword'
  | 'bootstrapToken'
  | 'siteName'
  | 'tagline'
  | 'siteUrl'
  | 'presetId'
  | 'archetype'

const STEP_FIELDS: Readonly<Record<1 | 2 | 3, readonly FieldName[]>> = {
  1: ['adminName', 'adminEmail', 'adminPassword', 'bootstrapToken'],
  2: ['siteName', 'tagline', 'siteUrl', 'presetId'],
  3: ['archetype'],
}

const FIELD_LABELS: Readonly<Record<FieldName, string>> = {
  adminName: 'Full name',
  adminEmail: 'Email address',
  adminPassword: 'Password',
  bootstrapToken: 'Bootstrap token',
  siteName: 'Site name',
  tagline: 'Tagline',
  siteUrl: 'Site URL',
  presetId: 'Theme style',
  archetype: 'Starter site',
}

const STEP_TITLES = ['Root superadmin', 'Site details', 'Starter site archetype', 'Review and install'] as const

const fieldId = (name: FieldName) => `setup-${name}`
const errorId = (name: FieldName) => `setup-${name}-error`
const stepOf = (name: FieldName): 1 | 2 | 3 => (STEP_FIELDS[1].includes(name) ? 1 : STEP_FIELDS[2].includes(name) ? 2 : 3)
const isFieldName = (key: string): key is FieldName => key in FIELD_LABELS

type Step = 1 | 2 | 3 | 4
type FieldErrors = Partial<Record<FieldName, string>>

interface Completion {
  archetype: SetupArchetypeId
  siteName: string
  seededCounts?: Record<string, number>
  headlessSummary?: HeadlessSetupSummary
}

const COUNT_LABELS: Readonly<Record<string, string>> = {
  pages: 'Pages',
  posts: 'Posts',
  forms: 'Forms',
  navigationMenus: 'Menus',
  templateRoutes: 'Cache routes',
  customSchemas: 'Custom schemas',
  customEntries: 'Entries',
  tableRows: 'Table rows',
}

function messageForIssue(field: FieldName, code: string): string {
  if (field === 'adminPassword') return 'Choose a password that meets every rule below.'
  if (field === 'bootstrapToken') return 'Enter the bootstrap token.'
  if (field === 'adminEmail') return 'Enter a valid email address.'
  if (field === 'siteUrl') return 'Enter an http or https URL without credentials, query or fragment.'
  if (code === 'too_small') return `${FIELD_LABELS[field]} is too short.`
  if (code === 'too_big') return `${FIELD_LABELS[field]} is too long.`
  return `Check the ${FIELD_LABELS[field].toLowerCase()}.`
}

interface FieldProps {
  name: FieldName
  value: string
  onChange: (value: string) => void
  error?: string
  type?: string
  autoComplete?: string
  helper?: React.ReactNode
  required?: boolean
  trailing?: React.ReactNode
}

function Field({ name, value, onChange, error, type = 'text', autoComplete, helper, required, trailing }: FieldProps) {
  const helperId = `${fieldId(name)}-help`
  const describedBy = [error ? errorId(name) : null, helper ? helperId : null].filter(Boolean).join(' ') || undefined
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={fieldId(name)} className="text-sm font-medium">
        {FIELD_LABELS[name]}
        {required ? <span aria-hidden="true"> *</span> : null}
      </label>
      <div className="flex items-center gap-2">
        <Input
          id={fieldId(name)}
          name={name}
          type={type}
          value={value}
          autoComplete={autoComplete}
          required={required}
          aria-required={required || undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => onChange(event.target.value)}
        />
        {trailing}
      </div>
      {helper ? (
        <div id={helperId} className="text-xs text-muted-foreground">
          {helper}
        </div>
      ) : null}
      {error ? (
        <p id={errorId(name)} className="text-xs font-medium text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}

function RevealToggle({ shown, onToggle, label }: { shown: boolean; onToggle: () => void; label: string }) {
  return (
    <Button type="button" variant="outline" size="sm" aria-pressed={shown} aria-label={`${shown ? 'Hide' : 'Show'} ${label}`} onClick={onToggle}>
      {shown ? 'Hide' : 'Show'}
    </Button>
  )
}

/**
 * Four-step first-boot wizard. Secrets live only in component state, are masked by default, are never
 * written to storage or the URL, never appear in the review or completion view, and are cleared on
 * `201`, on `403` and on unmount.
 */
export function SetupWizardClient({ cmsMode = 'visual' }: SetupWizardClientProps) {
  const [step, setStep] = React.useState<Step>(1)
  const [adminName, setAdminName] = React.useState('')
  const [adminEmail, setAdminEmail] = React.useState('')
  const [adminPassword, setAdminPassword] = React.useState('')
  const [bootstrapToken, setBootstrapToken] = React.useState('')
  const [showPassword, setShowPassword] = React.useState(false)
  const [showToken, setShowToken] = React.useState(false)
  const [siteName, setSiteName] = React.useState('')
  const [tagline, setTagline] = React.useState('')
  const [siteUrl, setSiteUrl] = React.useState('')
  const [archetype, setArchetype] = React.useState<SetupArchetypeId>('editorial-newsroom')
  const [presetId, setPresetId] = React.useState<SetupPresetId>(ARCHETYPE_METADATA['editorial-newsroom'].defaultPresetId)
  const [presetTouched, setPresetTouched] = React.useState(false)
  const [errors, setErrors] = React.useState<FieldErrors>({})
  const [formError, setFormError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const [completion, setCompletion] = React.useState<Completion | null>(null)

  const inFlight = React.useRef(false)
  const headingRef = React.useRef<HTMLHeadingElement | null>(null)
  const summaryRef = React.useRef<HTMLDivElement | null>(null)
  const firstRender = React.useRef(true)
  const pendingFocus = React.useRef<FieldName | null>(null)

  const clearSecrets = React.useCallback(() => {
    setAdminPassword('')
    setBootstrapToken('')
    setShowPassword(false)
    setShowToken(false)
  }, [])

  // Secrets never outlive the component.
  React.useEffect(() => () => clearSecrets(), [clearSecrets])

  React.useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false
      return
    }
    if (pendingFocus.current) {
      document.getElementById(fieldId(pendingFocus.current))?.focus()
      pendingFocus.current = null
      return
    }
    headingRef.current?.focus()
  }, [step, completion])

  const passwordCheck = validateStrongPassword(adminPassword)

  const candidate = () => ({
    adminName,
    adminEmail,
    adminPassword,
    bootstrapToken,
    siteName,
    ...(tagline.trim() ? { tagline } : {}),
    ...(siteUrl.trim() ? { siteUrl: siteUrl.trim() } : {}),
    archetype,
    presetId,
  })

  /** Validates the fields of the given steps without echoing any value. */
  const validate = (steps: ReadonlyArray<1 | 2 | 3>): FieldErrors => {
    const wanted = new Set(steps.flatMap((s) => STEP_FIELDS[s]))
    const result = SetupPayloadSchema.safeParse(candidate())
    const found: FieldErrors = {}
    if (!result.success) {
      for (const issue of result.error.issues) {
        const key = String(issue.path[0] ?? '')
        if (isFieldName(key) && wanted.has(key) && !found[key]) found[key] = messageForIssue(key, issue.code)
      }
    }
    return found
  }

  const showErrors = (found: FieldErrors) => {
    setErrors(found)
    if (Object.keys(found).length > 0) {
      requestAnimationFrame(() => summaryRef.current?.focus())
    }
  }

  const goTo = (next: Step) => {
    setFormError(null)
    setStep(next)
  }

  const onNext = () => {
    if (step === 4) return
    const found = validate([step])
    showErrors(found)
    if (Object.keys(found).length === 0) goTo((step + 1) as Step)
  }

  const onBack = () => {
    if (step > 1) {
      setErrors({})
      goTo((step - 1) as Step)
    }
  }

  const focusField = (name: FieldName) => {
    const target = stepOf(name)
    if (target !== step) {
      pendingFocus.current = name
      setStep(target)
    } else {
      document.getElementById(fieldId(name))?.focus()
    }
  }

  const reconcileInstalled = async (): Promise<boolean> => {
    try {
      const res = await fetch('/api/setup', { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
      if (!res.ok) return false
      const body = (await res.json()) as { installed?: boolean; metadata?: { archetype?: SetupArchetypeId; siteName?: string } }
      if (body.installed !== true) return false
      clearSecrets()
      setCompletion({
        archetype: body.metadata?.archetype ?? archetype,
        siteName: body.metadata?.siteName ?? siteName,
      })
      return true
    } catch {
      return false
    }
  }

  const submit = async () => {
    if (inFlight.current) return
    const found = validate([1, 2, 3])
    if (Object.keys(found).length > 0) {
      showErrors(found)
      return
    }
    inFlight.current = true
    setPending(true)
    setFormError(null)
    try {
      let res: Response
      try {
        res = await fetch('/api/setup', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          // A typed Blob sets `Content-Type: application/json` on the request.
          body: new Blob([JSON.stringify(candidate())], { type: 'application/json' }),
        })
      } catch {
        if (!(await reconcileInstalled())) setFormError('The server could not be reached. Check that it is running, then try again.')
        return
      }
      if (res.status === 201) {
        const body = (await res.json().catch(() => ({}))) as Partial<Completion>
        clearSecrets()
        setCompletion({
          archetype: (body.archetype as SetupArchetypeId | undefined) ?? archetype,
          siteName: body.siteName ?? siteName,
          seededCounts: body.seededCounts,
          headlessSummary: body.headlessSummary,
        })
        return
      }
      if (res.status === 403) {
        clearSecrets()
        const body = (await res.json().catch(() => ({}))) as { error?: string }
        setFormError(body.error ?? 'Setup was refused. Check the bootstrap token and try again.')
        return
      }
      if (res.status === 400) {
        const body = (await res.json().catch(() => ({}))) as { fieldErrors?: Record<string, unknown> }
        const mapped: FieldErrors = {}
        for (const key of Object.keys(body.fieldErrors ?? {})) {
          if (isFieldName(key)) mapped[key] = messageForIssue(key, '')
        }
        if (Object.keys(mapped).length > 0) showErrors(mapped)
        else setFormError('The request was not valid. Review your answers and try again.')
        return
      }
      if (res.status === 409) {
        setFormError('Setup is already running. Wait a moment, then reload this page.')
        return
      }
      if (res.status === 429) {
        setFormError('Too many attempts. Wait a minute, then try again.')
        return
      }
      if (res.status === 408 || res.status >= 500) {
        if (!(await reconcileInstalled())) setFormError('The server is temporarily unavailable. Try again shortly.')
        return
      }
      setFormError('Setup did not complete. Try again.')
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }

  const onSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (step === 4) void submit()
    else onNext()
  }

  const onArchetypeChange = (id: SetupArchetypeId) => {
    setArchetype(id)
    if (!presetTouched) setPresetId(ARCHETYPE_METADATA[id].defaultPresetId)
  }

  const errorEntries = (Object.entries(errors) as Array<[FieldName, string]>).filter(([, message]) => Boolean(message))

  if (completion) {
    const showSiteLink = cmsMode === 'visual' && completion.archetype !== 'headless-api'
    const showApiHints = Boolean(completion.headlessSummary) || cmsMode === 'headless' || cmsMode === 'studio'
    const counts = Object.entries(completion.seededCounts ?? {}).filter(([key, value]) => COUNT_LABELS[key] && value > 0)
    return (
      <section aria-labelledby="setup-complete-heading" className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-4 py-10">
        <h2 id="setup-complete-heading" ref={headingRef} tabIndex={-1} className="text-2xl font-semibold outline-none">
          Setup complete
        </h2>
        <p role="status">
          {completion.siteName} is ready with the {ARCHETYPE_METADATA[completion.archetype].title} starter.
        </p>
        {counts.length > 0 ? (
          <ul data-testid="setup-seeded-counts" className="grid grid-cols-2 gap-2 text-sm">
            {counts.map(([key, value]) => (
              <li key={key}>
                {COUNT_LABELS[key]}: {value}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex flex-wrap gap-3">
          <a href="/admin" className="font-semibold text-primary underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Open the admin panel
          </a>
          {showSiteLink ? (
            <a href="/" className="font-semibold text-primary underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring">
              View your site
            </a>
          ) : (
            <a
              href="/admin/custom/schema-builder"
              className="font-semibold text-primary underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Open the schema builder
            </a>
          )}
        </div>
        {showApiHints ? (
          <div data-testid="setup-api-hints" className="rounded-md border border-border p-4 text-sm">
            <p className="font-medium">API endpoints</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>
                Sign in: <code>POST {completion.headlessSummary?.authLoginEndpoint ?? '/api/users/login'}</code>
              </li>
              <li>
                Send <code>{completion.headlessSummary?.authHeader ?? 'Authorization: JWT <token>'}</code> on each request
              </li>
              {completion.headlessSummary ? (
                <li>
                  Entries: <code>GET {completion.headlessSummary.extEndpoint}</code>
                </li>
              ) : (
                <li>
                  Content: <code>GET /api/pages</code> and <code>GET /api/posts</code>
                </li>
              )}
            </ul>
          </div>
        ) : null}
      </section>
    )
  }

  const presetPreview = THEME_PRESETS[presetId]

  return (
    <Card className="mx-auto w-full max-w-3xl">
      <CardHeader>
        <CardTitle>
          <h1 className="text-xl font-semibold">Set up your site</h1>
        </CardTitle>
        <CardDescription>
          Step {step} of 4: {STEP_TITLES[step - 1]}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form noValidate onSubmit={onSubmit} className="flex flex-col gap-6" aria-labelledby="setup-step-heading">
          <h2 id="setup-step-heading" ref={headingRef} tabIndex={-1} className="text-lg font-semibold outline-none">
            {STEP_TITLES[step - 1]}
          </h2>

          {errorEntries.length > 0 ? (
            <div ref={summaryRef} role="alert" tabIndex={-1} data-testid="setup-error-summary" className="rounded-md border border-destructive p-4 outline-none">
              <p className="font-medium">Please fix the following:</p>
              <ul className="mt-2 list-disc pl-5 text-sm">
                {errorEntries.map(([name, message]) => (
                  <li key={name}>
                    <a
                      href={`#${fieldId(name)}`}
                      className="underline underline-offset-4"
                      onClick={(event) => {
                        event.preventDefault()
                        focusField(name)
                      }}
                    >
                      {FIELD_LABELS[name]}: {message}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {formError ? (
            <p role="alert" data-testid="setup-form-error" className="rounded-md border border-destructive p-3 text-sm font-medium text-destructive">
              {formError}
            </p>
          ) : null}

          {step === 1 ? (
            <div className="flex flex-col gap-4">
              <Field name="adminName" value={adminName} onChange={setAdminName} error={errors.adminName} autoComplete="name" required />
              <Field name="adminEmail" value={adminEmail} onChange={setAdminEmail} error={errors.adminEmail} type="email" autoComplete="email" required />
              <Field
                name="adminPassword"
                value={adminPassword}
                onChange={setAdminPassword}
                error={errors.adminPassword}
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                required
                trailing={<RevealToggle shown={showPassword} onToggle={() => setShowPassword((v) => !v)} label="password" />}
                helper={
                  <ul aria-label="Rules for a strong password" data-testid="password-checklist" className="mt-1 space-y-0.5">
                    {STRONG_PASSWORD_RULES.map((rule) => {
                      const ok = passwordCheck.rules[rule.id]
                      return (
                        <li key={rule.id} data-rule={rule.id} data-passed={ok ? 'true' : 'false'}>
                          <span aria-hidden="true">{ok ? '✓' : '○'} </span>
                          {rule.label}
                          <span className="sr-only">{ok ? ' (met)' : ' (not met)'}</span>
                        </li>
                      )
                    })}
                  </ul>
                }
              />
              <Field
                name="bootstrapToken"
                value={bootstrapToken}
                onChange={setBootstrapToken}
                error={errors.bootstrapToken}
                type={showToken ? 'text' : 'password'}
                autoComplete="off"
                required
                trailing={<RevealToggle shown={showToken} onToggle={() => setShowToken((v) => !v)} label="bootstrap token" />}
                helper={
                  <>
                    Find the one-time token in the server startup logs, or in <code>SETUP_BOOTSTRAP_TOKEN</code> if you set it.
                    Lost it? Run <code>pnpm --filter cms setup:reset-token</code> on the server.
                  </>
                }
              />
            </div>
          ) : null}

          {step === 2 ? (
            <div className="flex flex-col gap-4">
              <Field name="siteName" value={siteName} onChange={setSiteName} error={errors.siteName} required />
              <Field name="tagline" value={tagline} onChange={setTagline} error={errors.tagline} />
              <Field name="siteUrl" value={siteUrl} onChange={setSiteUrl} error={errors.siteUrl} type="url" autoComplete="url" helper="Optional. For example https://example.com" />
              <div className="flex flex-col gap-1.5">
                <span id={fieldId('presetId')} className="text-sm font-medium">
                  {FIELD_LABELS.presetId}
                </span>
                <Select
                  name="presetId"
                  items={SETUP_PRESET_IDS.map((id) => ({ value: id, label: PRESET_LABELS[id] }))}
                  value={presetId}
                  onValueChange={(value) => {
                    if (!value) return
                    setPresetTouched(true)
                    setPresetId(value as SetupPresetId)
                  }}
                >
                  <SelectTrigger aria-labelledby={fieldId('presetId')} aria-describedby="setup-preset-preview" data-testid="setup-preset-select" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SETUP_PRESET_IDS.map((id) => (
                      <SelectItem key={id} value={id}>
                        {PRESET_LABELS[id]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div id="setup-preset-preview" data-testid="setup-preset-preview" className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>Preview:</span>
                  {(['background', 'foreground', 'primary', 'accent'] as const).map((token) => (
                    <span
                      key={token}
                      aria-hidden="true"
                      className="inline-block size-5 rounded border border-border"
                      style={{ background: presetPreview.lightTokens[token] }}
                    />
                  ))}
                  <span>
                    {PRESET_LABELS[presetId]}, {presetPreview.typography.headingFont}
                  </span>
                </div>
              </div>
            </div>
          ) : null}

          {step === 3 ? (
            <div className="flex flex-col gap-3">
              <p id="setup-archetype-label" className="text-sm font-medium">
                Choose a starter site
              </p>
              <ArchetypeCardGrid
                value={archetype}
                onChange={onArchetypeChange}
                labelledBy="setup-archetype-label"
                presetLabels={PRESET_LABELS}
                invalid={Boolean(errors.archetype)}
                describedBy={errors.archetype ? errorId('archetype') : undefined}
              />
              {errors.archetype ? (
                <p id={errorId('archetype')} className="text-xs font-medium text-destructive">
                  {errors.archetype}
                </p>
              ) : null}
            </div>
          ) : null}

          {step === 4 ? (
            <dl data-testid="setup-review" className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
              <dt className="font-medium">Name</dt>
              <dd>{adminName}</dd>
              <dt className="font-medium">Email</dt>
              <dd>{adminEmail.trim().toLowerCase()}</dd>
              <dt className="font-medium">Site name</dt>
              <dd>{siteName}</dd>
              {tagline.trim() ? (
                <>
                  <dt className="font-medium">Tagline</dt>
                  <dd>{tagline}</dd>
                </>
              ) : null}
              {siteUrl.trim() ? (
                <>
                  <dt className="font-medium">Site URL</dt>
                  <dd>{siteUrl.trim()}</dd>
                </>
              ) : null}
              <dt className="font-medium">Theme style</dt>
              <dd>{PRESET_LABELS[presetId]}</dd>
              <dt className="font-medium">Starter site</dt>
              <dd>{ARCHETYPE_METADATA[archetype].title}</dd>
            </dl>
          ) : null}

          <Separator />
          <div className="flex items-center justify-between gap-3">
            <Button type="button" variant="outline" onClick={onBack} disabled={step === 1 || pending}>
              Back
            </Button>
            {step < 4 ? (
              <Button type="submit">Continue</Button>
            ) : (
              <Button type="submit" disabled={pending} aria-busy={pending || undefined}>
                {pending ? 'Installing…' : 'Install site'}
              </Button>
            )}
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
