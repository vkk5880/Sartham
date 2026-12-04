'use client';

import * as React from 'react';
import { useField, useFormFields } from '@payloadcms/ui';
import { RefreshCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import type { AIProviderId, DiscoveredAIModel } from '@/lib/ai/providers';

export const DEFAULT_MODELS_ENDPOINT = '/api/admin/ai/models';
export const MODEL_RELOAD_DEBOUNCE_MS = 400;

export interface DynamicModelDropdownProps {
  provider: AIProviderId;
  value: string;
  onChange: (modelId: string) => void;
  apiKey?: string;
  ollamaBaseUrl?: string;
  endpoint?: string;
  initialModels?: readonly DiscoveredAIModel[];
  disabled?: boolean;
  className?: string;
}

export interface ModelOption {
  id: string;
  label: string;
}

/** JSON body for the models endpoint. Empty credentials are omitted so the server uses its stored key. */
export function buildModelsRequestBody(
  provider: AIProviderId,
  apiKey?: string,
  ollamaBaseUrl?: string,
): { provider: AIProviderId; apiKey?: string; baseUrl?: string } {
  const body: { provider: AIProviderId; apiKey?: string; baseUrl?: string } = { provider };
  const key = apiKey?.trim();
  if (key) body.apiKey = key;
  const url = provider === 'ollama' ? ollamaBaseUrl?.trim() : undefined;
  if (url) body.baseUrl = url;
  return body;
}

export function toModelOption(model: DiscoveredAIModel): ModelOption {
  const record = model as unknown as { id: string; label?: unknown; name?: unknown };
  const label = typeof record.label === 'string' ? record.label : typeof record.name === 'string' ? record.name : '';
  return { id: record.id, label: label || record.id };
}

/** Options for the selector. The current value stays selectable even when discovery does not list it. */
export function mergeModelOptions(models: readonly DiscoveredAIModel[], value: string): ModelOption[] {
  const options = models.map(toModelOption);
  if (value && !options.some((o) => o.id === value)) options.unshift({ id: value, label: value });
  return options;
}

export async function requestModels(
  endpoint: string,
  body: { provider: AIProviderId; apiKey?: string; baseUrl?: string },
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<DiscoveredAIModel[]> {
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    let message = `Model discovery failed (${res.status}).`;
    try {
      const data = (await res.json()) as { error?: unknown };
      if (typeof data.error === 'string' && data.error) message = data.error;
    } catch {
      // keep the generic message
    }
    throw new Error(message);
  }
  const data = (await res.json()) as { models?: unknown };
  return Array.isArray(data.models) ? (data.models as DiscoveredAIModel[]) : [];
}

export function DynamicModelDropdown({
  provider,
  value,
  onChange,
  apiKey,
  ollamaBaseUrl,
  endpoint,
  initialModels,
  disabled,
  className,
}: DynamicModelDropdownProps) {
  const url = endpoint ?? DEFAULT_MODELS_ENDPOINT;
  const [models, setModels] = React.useState<readonly DiscoveredAIModel[]>(initialModels ?? []);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [reloadTick, setReloadTick] = React.useState(0);
  const skipFirst = React.useRef(initialModels !== undefined && initialModels.length > 0);

  React.useEffect(() => {
    if (skipFirst.current && reloadTick === 0) {
      skipFirst.current = false;
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        setLoading(true);
        setError(null);
        requestModels(url, buildModelsRequestBody(provider, apiKey, ollamaBaseUrl), controller.signal)
          .then((next) => {
            if (controller.signal.aborted) return;
            setModels(next);
            setLoading(false);
          })
          .catch((err: unknown) => {
            if (controller.signal.aborted) return;
            setError(err instanceof Error ? err.message : 'Model discovery failed.');
            setLoading(false);
          });
      },
      reloadTick > 0 ? 0 : MODEL_RELOAD_DEBOUNCE_MS,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [provider, apiKey, ollamaBaseUrl, url, reloadTick]);

  const options = mergeModelOptions(models, value);

  return (
    <div className={cn('cms-admin-surface flex flex-col gap-2', className)} data-slot="dynamic-model-dropdown">
      <div className="flex items-center gap-2">
        <Select
          value={value || null}
          items={options.map((o) => ({ value: o.id, label: o.label }))}
          onValueChange={(next) => {
            if (typeof next === 'string') onChange(next);
          }}
          disabled={disabled}
        >
          <SelectTrigger aria-label="AI model" aria-busy={loading} className="min-w-56">
            <SelectValue placeholder={loading ? 'Loading models…' : 'Select a model'} />
          </SelectTrigger>
          <SelectContent>
            {options.map((o) => (
              <SelectItem key={o.id} value={o.id}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Reload models"
          disabled={disabled || loading}
          onClick={() => setReloadTick((n) => n + 1)}
        >
          <RefreshCw className={cn('size-4', loading && 'animate-spin')} aria-hidden="true" />
        </Button>
        {loading ? <Badge variant="secondary">Loading</Badge> : null}
        {!loading && !error ? <Badge variant="outline">{options.length} models</Badge> : null}
      </div>
      {error ? (
        <Badge variant="destructive" role="alert" className="w-fit">
          {error}
        </Badge>
      ) : null}
    </div>
  );
}

// Local copy: importing `AI_PROVIDERS` at runtime would pull server-only `node:dns` into the client bundle.
const CLIENT_AI_PROVIDERS: readonly AIProviderId[] = ['gemini', 'openai', 'anthropic', 'ollama'];

interface PayloadTextFieldProps {
  path?: string;
  field?: { label?: unknown; admin?: { readOnly?: boolean } };
  readOnly?: boolean;
}

/** Payload `admin.components.Field` adapter: binds the dropdown to `defaultModel` and its sibling provider fields. */
export function DynamicModelDropdownField(props: PayloadTextFieldProps) {
  const path = props.path ?? 'defaultModel';
  const { value, setValue } = useField<string>({ path });
  const provider = useFormFields(([fields]) => fields.provider?.value) as unknown;
  const ollamaBaseUrl = useFormFields(([fields]) => fields.ollamaBaseUrl?.value) as unknown;
  const resolved = CLIENT_AI_PROVIDERS.find((p) => p === provider) ?? 'gemini';
  return (
    <div className="field-type text">
      <label className="field-label" htmlFor={`field-${path}`}>
        Default model
      </label>
      <DynamicModelDropdown
        provider={resolved}
        value={typeof value === 'string' ? value : ''}
        onChange={(next) => setValue(next)}
        ollamaBaseUrl={typeof ollamaBaseUrl === 'string' && ollamaBaseUrl !== '' ? ollamaBaseUrl : undefined}
        disabled={props.readOnly === true || props.field?.admin?.readOnly === true}
      />
    </div>
  );
}
