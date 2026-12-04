/**
 * Test-only helper: free-port probing for specs that spawn their own standalone CMS server.
 *
 * The servers run with `HOSTNAME=localhost`, which Node resolves to `::1` on some hosts (GitHub runners) and to
 * `127.0.0.1` on others. A probe that only binds `127.0.0.1` reports a port as free while another server holds it on
 * `::1`, so every loopback family is probed. Specs also address the server as `localhost` (see `LOCAL_HOST`), so
 * health checks and browsers reach it whichever family it bound.
 */
import net from 'node:net';

export const LOCAL_HOST = 'localhost';

function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (err: NodeJS.ErrnoException) => {
      // The address family is not configured on this host: it cannot conflict.
      resolve(err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT');
    });
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

export async function isPortFree(port: number): Promise<boolean> {
  return (await canBind(port, '127.0.0.1')) && (await canBind(port, '::1'));
}

/** Returns the first port in `min..max` that is free on every loopback family. */
export async function pickFreePort(min: number, max: number): Promise<number> {
  for (let port = min; port <= max; port += 1) {
    if (await isPortFree(port)) return port;
  }
  throw new Error(`No free port in ${min}..${max}`);
}
