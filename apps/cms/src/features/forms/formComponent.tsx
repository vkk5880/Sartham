'use client';

import * as React from 'react';
import { normalizeFormDocument, type FormDefinition, type FormField } from '@sartham/sdk/features/forms';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { HONEYPOT_FIELD_NAMES, HONEYPOT_VISUALLY_HIDDEN_STYLE } from './honeypot';

export const DEFAULT_FORM_SUBMIT_TIMEOUT_MS = 15_000;
const DEFAULT_ENDPOINT = '/api/forms/submit';
const HONEYPOT = HONEYPOT_FIELD_NAMES[0];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u0020\u007f\\]/;

/** Only relative `/api/...` paths. No scheme, host, protocol-relative form, backslash or dot segments. */
export function isSafeFormSubmitEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string') return false;
  if (!endpoint.startsWith('/api/') || endpoint.length <= '/api/'.length || endpoint.startsWith('//')) return false;
  if (UNSAFE.test(endpoint)) return false;
  return !(endpoint.split(/[?#]/, 1)[0] ?? '').split('/').some((s) => s === '.' || s === '..');
}

/** Resolves a confirmation redirect against the page origin. Anything off-origin or malformed returns `null`. */
export function resolveSafeClientRedirectUrl(value: unknown, origin?: string): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  // eslint-disable-next-line no-control-regex
  if (raw === '' || /[\u0000-\u001f\u007f\\]/.test(raw)) return null;
  const base = origin ?? (typeof window !== 'undefined' ? window.location.origin : undefined);
  if (!base) return null;
  try {
    const url = new URL(raw, base);
    if (url.origin !== new URL(base).origin) return null;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

const newRequestId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export interface FormIslandProps {
  /** A `FormDefinition`, or a Payload form document (its `emails` are never read). */
  form: unknown;
  submitEndpoint?: string | null;
  isPreview?: boolean;
  timeoutMs?: number;
  hideTitle?: boolean;
  onNavigate?: (url: string) => void;
  onSuccess?: (result: { submissionId?: string }) => void;
  className?: string;
}

type Values = Record<string, unknown>;
type Status = 'idle' | 'sending' | 'success' | 'error';

const STATUS_MESSAGES: Record<number, string> = {
  400: 'Please check the highlighted fields and try again.',
  403: 'This request was blocked. Reload the page and try again.',
  409: 'This submission conflicts with an earlier one. Reload the page and try again.',
  413: 'Your message is too large. Shorten it and try again.',
  415: 'The form could not be sent. Reload the page and try again.',
  429: 'Too many attempts. Please wait a moment and try again.',
  503: 'The service is busy. Please try again in a moment.',
};

function validateClient(fields: readonly FormField[], values: Values): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const value = values[field.name];
    const empty =
      value === undefined || value === null || value === '' || value === false || (Array.isArray(value) && value.length === 0);
    if (field.required && empty) {
      errors[field.name] = field.type === 'checkbox' ? 'This must be checked.' : 'This field is required.';
      continue;
    }
    if (empty) continue;
    if (field.type === 'email' && !EMAIL_PATTERN.test(String(value).trim())) errors[field.name] = 'Enter a valid email address.';
    if (field.type === 'number' && !Number.isFinite(Number(value))) errors[field.name] = 'Enter a number.';
  }
  return errors;
}

export function FormIsland({
  form,
  submitEndpoint,
  isPreview = false,
  timeoutMs = DEFAULT_FORM_SUBMIT_TIMEOUT_MS,
  hideTitle = false,
  onNavigate,
  onSuccess,
  className,
}: FormIslandProps): React.ReactElement | null {
  const uid = React.useId().replace(/:/g, '');
  const definition = React.useMemo<FormDefinition | null>(() => normalizeFormDocument(form), [form]);
  const endpoint = isSafeFormSubmitEndpoint(submitEndpoint) ? submitEndpoint : DEFAULT_ENDPOINT;

  const [values, setValues] = React.useState<Values>({});
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [status, setStatus] = React.useState<Status>('idle');
  const [notice, setNotice] = React.useState<string>('');
  const requestIdRef = React.useRef<string>('');
  const summaryRef = React.useRef<HTMLDivElement>(null);
  const formRef = React.useRef<HTMLFormElement>(null);

  if (!definition) return null;

  const fieldId = (name: string) => `${uid}-${name}`;
  const errorId = (name: string) => `${uid}-${name}-error`;

  const touch = (name: string, value: unknown) => {
    // Any edit starts a new logical attempt, so a changed payload never replays an old request id.
    requestIdRef.current = '';
    setValues((current) => ({ ...current, [name]: value }));
    setErrors((current) => {
      if (!(name in current)) return current;
      const { [name]: _removed, ...rest } = current;
      void _removed;
      return rest;
    });
  };

  const focusFirstInvalid = (found: Record<string, string>) => {
    const first = definition.fields.find((f) => f.name in found);
    const target = first ? document.getElementById(fieldId(first.name)) : null;
    // Defer so the aria attributes are in the DOM before focus moves.
    setTimeout(() => (target ?? summaryRef.current)?.focus(), 0);
  };

  const finish = (message: string, ok: boolean) => {
    setNotice(message);
    setStatus(ok ? 'success' : 'error');
    if (!ok) setTimeout(() => summaryRef.current?.focus(), 0);
  };

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (status === 'sending') return;
    if (isPreview) {
      setNotice('Preview mode: submissions are disabled.');
      return;
    }
    const found = validateClient(definition!.fields, values);
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setNotice('Please fix the highlighted fields.');
      setStatus('error');
      focusFirstInvalid(found);
      return;
    }

    if (!requestIdRef.current) requestIdRef.current = newRequestId();
    const honeypot = new FormData(event.currentTarget).get(HONEYPOT);
    const data: Values = { ...values, ...(typeof honeypot === 'string' ? { [HONEYPOT]: honeypot } : {}) };

    setStatus('sending');
    setNotice('');
    setErrors({});
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ formId: definition!.id, requestId: requestIdRef.current, data }),
        signal: controller.signal,
      });
      let body: { success?: boolean; submissionId?: string; message?: string; redirectUrl?: string; errors?: Record<string, string> } = {};
      try {
        body = await response.json();
      } catch {
        body = {};
      }
      if (response.status === 200) {
        requestIdRef.current = '';
        setValues({});
        onSuccess?.({ submissionId: body.submissionId });
        const wantsRedirect = definition!.confirmation.type === 'redirect' || typeof body.redirectUrl === 'string';
        const target = wantsRedirect ? resolveSafeClientRedirectUrl(body.redirectUrl ?? (definition!.confirmation as { redirectUrl?: string }).redirectUrl) : null;
        finish(body.message || (definition!.confirmation.type === 'message' ? definition!.confirmation.message : '') || 'Thank you. Your message has been sent.', true);
        if (target) (onNavigate ?? ((u: string) => window.location.assign(u)))(target);
        return;
      }
      if (response.status === 400 && body.errors) {
        const fieldErrors = Object.fromEntries(Object.entries(body.errors).filter(([k]) => definition!.fields.some((f) => f.name === k)));
        setErrors(fieldErrors);
        finish(STATUS_MESSAGES[400], false);
        if (Object.keys(fieldErrors).length > 0) focusFirstInvalid(fieldErrors);
        return;
      }
      finish(STATUS_MESSAGES[response.status] ?? 'Something went wrong. Please try again.', false);
    } catch (error) {
      const aborted = error instanceof DOMException && error.name === 'AbortError';
      finish(aborted ? 'The request timed out. Please try again.' : 'Network error. Check your connection and try again.', false);
    } finally {
      clearTimeout(timer);
      setStatus((s) => (s === 'sending' ? 'error' : s));
    }
  }

  const describedBy = (name: string) => (errors[name] ? errorId(name) : undefined);

  const renderField = (field: FormField) => {
    const id = fieldId(field.name);
    const common = { id, name: field.name, 'aria-invalid': errors[field.name] ? (true as const) : undefined, 'aria-describedby': describedBy(field.name) };
    const label = field.label ?? field.name;
    const labelEl = (
      <label htmlFor={id} className="text-sm font-medium">
        {label}
        {field.required ? <span aria-hidden="true"> *</span> : null}
      </label>
    );
    let control: React.ReactNode;
    switch (field.type) {
      case 'textarea':
        control = (
          <textarea
            {...common}
            rows={5}
            required={field.required}
            placeholder={field.placeholder}
            value={String(values[field.name] ?? '')}
            onChange={(e) => touch(field.name, e.target.value)}
            className="min-h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive"
          />
        );
        break;
      case 'select':
        control = (
          <Select
            name={field.name}
            value={typeof values[field.name] === 'string' ? (values[field.name] as string) : null}
            onValueChange={(v) => touch(field.name, v ?? '')}
          >
            <SelectTrigger id={id} aria-invalid={common['aria-invalid']} aria-describedby={common['aria-describedby']}>
              <SelectValue placeholder={field.placeholder ?? 'Select an option'} />
            </SelectTrigger>
            <SelectContent>
              {(field.options ?? []).map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        );
        break;
      case 'multiselect': {
        const chosen = Array.isArray(values[field.name]) ? (values[field.name] as string[]) : [];
        return (
          <fieldset key={field.name} id={id} tabIndex={-1} aria-describedby={common['aria-describedby']} aria-invalid={common['aria-invalid']} className="flex flex-col gap-1.5 text-left">
            <legend className="text-sm font-medium">
              {label}
              {field.required ? <span aria-hidden="true"> *</span> : null}
            </legend>
            {(field.options ?? []).map((o) => (
              <label key={o.value} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  name={field.name}
                  value={o.value}
                  checked={chosen.includes(o.value)}
                  onChange={(e) => touch(field.name, e.target.checked ? [...chosen, o.value] : chosen.filter((v) => v !== o.value))}
                />
                {o.label}
              </label>
            ))}
            {errors[field.name] ? (
              <p id={errorId(field.name)} className="text-sm text-destructive">
                {errors[field.name]}
              </p>
            ) : null}
          </fieldset>
        );
      }
      case 'checkbox':
        return (
          <div key={field.name} className="flex flex-col gap-1.5 text-left">
            <div className="flex items-center gap-3">
              <Switch
                id={id}
                name={field.name}
                checked={values[field.name] === true}
                onCheckedChange={(v) => touch(field.name, v === true)}
                aria-invalid={common['aria-invalid']}
                aria-describedby={common['aria-describedby']}
                aria-labelledby={`${id}-label`}
              />
              <span id={`${id}-label`} className="text-sm font-medium">
                {label}
                {field.required ? <span aria-hidden="true"> *</span> : null}
              </span>
            </div>
            {errors[field.name] ? (
              <p id={errorId(field.name)} className="text-sm text-destructive">
                {errors[field.name]}
              </p>
            ) : null}
          </div>
        );
      default:
        control = (
          <Input
            {...common}
            type={field.type === 'email' ? 'email' : field.type === 'number' ? 'number' : 'text'}
            required={field.required}
            placeholder={field.placeholder}
            autoComplete={field.type === 'email' ? 'email' : undefined}
            value={String(values[field.name] ?? '')}
            onChange={(e) => touch(field.name, e.target.value)}
          />
        );
    }
    return (
      <div key={field.name} className="flex flex-col gap-1.5 text-left">
        {labelEl}
        {control}
        {errors[field.name] ? (
          <p id={errorId(field.name)} className="text-sm text-destructive">
            {errors[field.name]}
          </p>
        ) : null}
      </div>
    );
  };

  const pending = status === 'sending';
  return (
    <Card className={cn('w-full', className)} data-form-island>
      {!hideTitle ? (
        <CardHeader>
          <CardTitle>{definition.title}</CardTitle>
        </CardHeader>
      ) : null}
      <CardContent>
        <div ref={summaryRef} tabIndex={-1} aria-live="polite" role="status" className="mb-3 text-sm outline-none" data-testid="form-status">
          {notice}
        </div>
        {status === 'success' ? null : (
          <form ref={formRef} noValidate onSubmit={onSubmit} className="flex flex-col gap-4" aria-busy={pending || undefined}>
            {definition.fields.map(renderField)}
            <div aria-hidden="true" style={HONEYPOT_VISUALLY_HIDDEN_STYLE}>
              <input type="text" name={HONEYPOT} tabIndex={-1} autoComplete="off" defaultValue="" />
            </div>
            <Button type="submit" disabled={pending}>
              {pending ? 'Sending...' : (definition.submitButtonLabel ?? 'Submit')}
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
