/**
 * Playwright global setup: a local stand-in for the Go gateway's `/internal/purge` receiver.
 *
 * The production CMS fails closed when a post-commit purge cannot be delivered, and the specs seed
 * and publish content under `NODE_ENV=production`. Without a reachable gateway every such write
 * would throw. The stub accepts any purge with `200`, binds an ephemeral loopback port and exports
 * `GATEWAY_INTERNAL_URL` and `INTERNAL_HMAC_SECRET` so spawned servers and workers inherit them.
 * Operator-provided values win, so a real gateway can still be targeted.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export default async function globalSetup(): Promise<() => Promise<void>> {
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
