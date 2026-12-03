import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  AdminAuthError,
  adminErrorResponse,
  assertSameOriginMutation,
  readJsonBody,
  requireAdminRole,
} from '@/lib/admin/requireAdminRole';
import {
  AIProviderDiscoveryError,
  AISsrfError,
  INTERNAL_AI_SECRETS_SYMBOL,
  MASKED_SECRET_PLACEHOLDER,
  discoverProviderModels,
  getActiveAIConfig,
  isValidAIProvider,
  type AIProviderId,
  type DiscoveredAIModel,
} from '@/lib/ai/providers';

export const dynamic = 'force-dynamic';

const CACHE_CONTROL = 'private, no-store';

const ModelsBodySchema = z.strictObject({
  provider: z.string().refine(isValidAIProvider, { message: 'Unsupported provider.' }),
  apiKey: z.string().max(4096).optional(),
  baseUrl: z.string().max(2048).optional(),
});

export type AIModelsRequestBody = { provider: AIProviderId; apiKey?: string; baseUrl?: string };
export type AIModelsResponse = { models: DiscoveredAIModel[] } | { error: string };

function json(body: AIModelsResponse, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': CACHE_CONTROL } });
}

async function storedApiKey(
  payload: Parameters<typeof getActiveAIConfig>[0],
  provider: AIProviderId,
): Promise<string | undefined> {
  const config = await getActiveAIConfig(payload);
  const secrets = (config as unknown as Record<symbol, Partial<Record<AIProviderId, string>> | undefined>)[
    INTERNAL_AI_SECRETS_SYMBOL as symbol
  ];
  const key = secrets?.[provider];
  return typeof key === 'string' && key.length > 0 ? key : undefined;
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    assertSameOriginMutation(req);
    const { payload } = await requireAdminRole(['superadmin'], { json: true });
    const body = await readJsonBody(req, ModelsBodySchema);
    const provider = body.provider as AIProviderId;

    const typedKey = body.apiKey?.trim();
    const useStored = typedKey === undefined || typedKey === '' || typedKey === MASKED_SECRET_PLACEHOLDER;
    const apiKey = useStored ? await storedApiKey(payload, provider) : typedKey;
    const baseUrl = body.baseUrl?.trim() ? body.baseUrl.trim() : undefined;

    try {
      const models = await discoverProviderModels({ provider, apiKey, baseUrl });
      return json({ models }, 200);
    } catch (err) {
      if (err instanceof AISsrfError) return json({ error: 'Provider endpoint is not allowed.' }, 400);
      if (err instanceof AIProviderDiscoveryError) return json({ error: 'Provider model discovery failed.' }, 502);
      throw err;
    }
  } catch (err) {
    const res = adminErrorResponse(err);
    res.headers.set('Cache-Control', CACHE_CONTROL);
    if (!(err instanceof AdminAuthError) && res.status === 500) return json({ error: 'Internal Server Error' }, 500);
    return res;
  }
}
