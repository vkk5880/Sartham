'use client';

import * as React from 'react';
import { useField, useFormFields } from '@payloadcms/ui';
import { DynamicModelDropdown } from '@/components/ai/DynamicModelDropdown';
import type { AIProviderId } from '@/lib/ai/providers';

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
