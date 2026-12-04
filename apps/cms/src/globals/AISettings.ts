import type {
  GlobalAfterReadHook,
  GlobalBeforeChangeHook,
  GlobalBeforeValidateHook,
  GlobalConfig,
} from 'payload';
import { isAdmin } from '@/lib/auth/access';
import {
  AI_PROVIDERS,
  AI_SETTINGS_RAW_CONTEXT_KEY,
  DEFAULT_AI_MODEL,
  decryptProviderSecret,
  encryptProviderSecret,
  isEncryptedSecretEnvelope,
  isMaskedProviderSecret,
  maskProviderSecret,
  type AIProviderId,
} from '@/lib/ai/providers';

type KeyMap = Partial<Record<AIProviderId, unknown>>;

function asKeyMap(value: unknown): KeyMap {
  return typeof value === 'object' && value !== null ? { ...(value as KeyMap) } : {};
}

/** Raw (unmasked) stored envelopes: the adapter skips hooks, so nothing is masked there. */
async function loadStoredKeys(req: unknown, originalDoc: unknown): Promise<KeyMap> {
  const payload = (req as { payload?: { db?: { findGlobal?: (args: Record<string, unknown>) => Promise<unknown> } } })
    ?.payload;
  if (typeof payload?.db?.findGlobal === 'function') {
    try {
      const row = (await payload.db.findGlobal({ slug: 'ai-settings', req })) as { apiKeys?: unknown } | null;
      return asKeyMap(row?.apiKeys);
    } catch {
      /* fall through to originalDoc */
    }
  }
  const fromDoc = asKeyMap((originalDoc as { apiKeys?: unknown } | undefined)?.apiKeys);
  const out: KeyMap = {};
  for (const p of AI_PROVIDERS) if (isEncryptedSecretEnvelope(fromDoc[p])) out[p] = fromDoc[p];
  return out;
}

function isDecryptableEnvelope(value: unknown): boolean {
  if (!isEncryptedSecretEnvelope(value)) return false;
  try {
    decryptProviderSecret(value);
    return true;
  } catch {
    return false;
  }
}

async function protectKeys(data: Record<string, unknown>, req: unknown, originalDoc: unknown) {
  if (data.apiKeys === undefined) return data;
  const incoming = asKeyMap(data.apiKeys);
  const stored = await loadStoredKeys(req, originalDoc);
  const next: Record<string, unknown> = {};
  for (const p of AI_PROVIDERS) {
    const value = incoming[p];
    if (value === undefined) {
      next[p] = stored[p] ?? null;
    } else if (value === null || (typeof value === 'string' && value.trim() === '')) {
      next[p] = null;
    } else if (isMaskedProviderSecret(value)) {
      next[p] = stored[p] ?? null;
    } else if (typeof value === 'string') {
      next[p] = encryptProviderSecret(value.trim());
    } else if (isDecryptableEnvelope(value)) {
      next[p] = value; // already encrypted (stored, or produced by beforeValidate)
    } else {
      throw new Error(`Invalid API key value for provider "${p}".`);
    }
  }
  return { ...data, apiKeys: next };
}

export const AISettingsBeforeValidateHook: GlobalBeforeValidateHook = async ({ data, req, originalDoc }) => {
  if (!data) return data;
  return protectKeys(data as Record<string, unknown>, req, originalDoc);
};

export const AISettingsBeforeChangeHook: GlobalBeforeChangeHook = async ({ data, req, originalDoc }) => {
  const protectedData = await protectKeys((data ?? {}) as Record<string, unknown>, req, originalDoc);
  const previous = Number((originalDoc as { settingsVersion?: unknown } | undefined)?.settingsVersion);
  return { ...protectedData, settingsVersion: (Number.isFinite(previous) && previous > 0 ? previous : 0) + 1 };
};

export const AISettingsAfterReadHook: GlobalAfterReadHook = ({ doc, context }) => {
  // Server-only raw read used by getActiveAIConfig when only a hook-running findGlobal is available.
  if ((context as Record<string, unknown> | undefined)?.[AI_SETTINGS_RAW_CONTEXT_KEY] === true) return doc;
  const apiKeys = asKeyMap((doc as { apiKeys?: unknown } | undefined)?.apiKeys);
  const masked: Record<string, string> = {};
  for (const p of AI_PROVIDERS) {
    masked[p] = maskProviderSecret(apiKeys[p] ? 'set' : '');
  }
  return { ...doc, apiKeys: masked };
};

const keyField = (name: AIProviderId) => ({
  name,
  type: 'json' as const,
  admin: { description: 'AES-256-GCM encrypted. Submit a new key to replace it; "***" keeps the stored key.' },
});

export const AISettings: GlobalConfig = {
  slug: 'ai-settings',
  dbName: 'ai_settings',
  admin: { group: 'Settings' },
  access: { read: isAdmin, update: isAdmin },
  hooks: {
    beforeValidate: [AISettingsBeforeValidateHook],
    beforeChange: [AISettingsBeforeChangeHook],
    afterRead: [AISettingsAfterReadHook],
  },
  fields: [
    {
      name: 'provider',
      type: 'select',
      defaultValue: 'gemini',
      options: AI_PROVIDERS.map((value) => ({ label: value, value })),
    },
    {
      name: 'defaultModel',
      type: 'text',
      defaultValue: DEFAULT_AI_MODEL,
      admin: { components: { Field: '@/components/ai/DynamicModelDropdownField#DynamicModelDropdownField' } },
    },
    { name: 'ollamaBaseUrl', type: 'text' },
    {
      name: 'apiKeys',
      type: 'group',
      fields: AI_PROVIDERS.map((p) => keyField(p)),
    },
    {
      name: 'aiBatchTrigger',
      type: 'ui',
      admin: { components: { Field: '@/components/ai/AiBatchTriggerCard#AiBatchTriggerCard' } },
    },
    {
      name: 'settingsVersion',
      type: 'number',
      defaultValue: 0,
      admin: { readOnly: true },
    },
  ],
};
