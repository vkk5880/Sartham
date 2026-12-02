import {
  REST_DELETE,
  REST_GET,
  REST_OPTIONS,
  REST_PATCH,
  REST_POST,
  REST_PUT,
} from '@payloadcms/next/routes';
import { buildConfig } from 'payload';
import { getBasePayloadConfig } from '@/payload.config';

// Interim binding: `@/payload.config` has no default export until task 1.5.5 registers the core
// collections. 1.5.5 replaces this with the default-exported config.
const config = buildConfig({ ...getBasePayloadConfig(), collections: [] });

export const GET = REST_GET(config);
export const POST = REST_POST(config);
export const DELETE = REST_DELETE(config);
export const PATCH = REST_PATCH(config);
export const PUT = REST_PUT(config);
export const OPTIONS = REST_OPTIONS(config);
