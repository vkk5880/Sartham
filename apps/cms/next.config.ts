import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { withPayload } from '@payloadcms/next/withPayload';

const dirname = path.dirname(fileURLToPath(import.meta.url));

const nextConfig: NextConfig = {
  output: 'standalone',
  // The public-plane CSP hook must hash plaintext HTML, so Next must not gzip below it. The gateway compresses.
  compress: false,
  outputFileTracingRoot: path.join(dirname, '../../'),
  outputFileTracingExcludes: {
    '*': ['../../data/**/*', '../../starters/**/*', '../../spikes/**/*'],
  },
  experimental: {
    serverActions: {
      bodySizeLimit: '2mb',
    },
  },
  // The first-boot wizard is never cached by a browser or a shared cache.
  async headers() {
    return [
      { source: '/setup', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] },
      { source: '/setup/:path*', headers: [{ key: 'Cache-Control', value: 'private, no-store' }] },
    ];
  },
};

export default withPayload(nextConfig);
