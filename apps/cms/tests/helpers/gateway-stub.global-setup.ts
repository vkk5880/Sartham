/**
 * Playwright global setup: a local stand-in for the Go gateway's `/internal/purge` receiver.
 *
 * The production CMS fails closed when a post-commit purge cannot be delivered, and the specs seed
 * and publish content under `NODE_ENV=production`. Without a reachable gateway every such write
 * would throw. The stub accepts any purge with `200`, binds an ephemeral loopback port and exports
 * `GATEWAY_INTERNAL_URL` and `INTERNAL_HMAC_SECRET` so spawned servers and workers inherit them.
 * Operator-provided values win, so a real gateway can still be targeted.
 *
 * It also mirrors the deploy image for specs that spawn `.next/standalone/apps/cms/server.js`: Next's
 * standalone output omits `.next/static` and `public`, so they are copied in when missing.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CMS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function prepareStandaloneAssets(): void {
  const standalone = path.join(CMS_ROOT, '.next/standalone/apps/cms');
  if (!fs.existsSync(path.join(standalone, 'server.js'))) return;
  for (const [src, dest] of [
    [path.join(CMS_ROOT, '.next/static'), path.join(standalone, '.next/static')],
    [path.join(CMS_ROOT, 'public'), path.join(standalone, 'public')],
  ] as const) {
    if (fs.existsSync(src) && !fs.existsSync(dest)) fs.cpSync(src, dest, { recursive: true });
  }
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  prepareStandaloneAssets();
  if (process.env.GATEWAY_INTERNAL_URL?.trim()) return async () => {};

  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(req.method === 'POST' && req.url === '/internal/purge' ? 200 : 404, {
        'content-type': 'application/json',
      });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  process.env.GATEWAY_INTERNAL_URL = `http://127.0.0.1:${port}`;
  process.env.INTERNAL_HMAC_SECRET ||= 'e2e-gateway-stub-hmac-secret-0123456789abcdef';

  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}
