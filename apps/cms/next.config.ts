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
      // `/api/runtime/sandbox-shim/[pkg]` reads React's production CommonJS builds from disk.
      './node_modules/react/cjs/react.production.js',
      './node_modules/react/cjs/react-jsx-runtime.production.js',
      './node_modules/react-dom/cjs/react-dom.production.js',
      './node_modules/react-dom/cjs/react-dom-client.production.js',
      '../../node_modules/.pnpm/scheduler@*/node_modules/scheduler/cjs/scheduler.production.js',
      // The runtime image is Alpine (musl) while builds run on glibc, so tracing only finds the glibc
      // native binaries. Copy the musl variants of sharp and libsql explicitly.
      '../../node_modules/.pnpm/@img+sharp-linuxmusl-x64@*/node_modules/@img/sharp-linuxmusl-x64/**/*',
      '../../node_modules/.pnpm/@img+sharp-libvips-linuxmusl-x64@*/node_modules/@img/sharp-libvips-linuxmusl-x64/**/*',
      '../../node_modules/.pnpm/@libsql+linux-x64-musl@*/node_modules/@libsql/linux-x64-musl/**/*',
      // resolveRuntimeDbModule.ts loads these through createRequire, which tracing cannot see.
      '../../node_modules/.pnpm/drizzle-orm@*/node_modules/drizzle-orm/**/*',
      '../../node_modules/.pnpm/@libsql+client@*/node_modules/@libsql/client/**/*',
      '../../node_modules/.pnpm/pg@*/node_modules/pg/**/*',
    ],
  },
  // The sandbox shim route takes one segment, so the two nested React specifiers are rewritten onto it.
  async rewrites() {
    return [
      { source: '/api/runtime/sandbox-shim/react/jsx-runtime', destination: '/api/runtime/sandbox-shim/react-jsx-runtime' },
      { source: '/api/runtime/sandbox-shim/react-dom/client', destination: '/api/runtime/sandbox-shim/react-dom-client' },
    ];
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
