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
  // QuickJS-Wasm binaries are loaded at runtime, so standalone tracing must copy them explicitly.
  outputFileTracingIncludes: {
    '*': [
      './node_modules/quickjs-emscripten/dist/*.wasm',
      '../../node_modules/.pnpm/@jitl+quickjs-wasmfile-release-sync@*/node_modules/@jitl/quickjs-wasmfile-release-sync/dist/*.wasm',
      '../../packages/sandbox/dist/*.wasm',
    ],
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
