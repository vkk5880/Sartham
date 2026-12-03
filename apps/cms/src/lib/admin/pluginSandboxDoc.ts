/**
 * Builds the HTML document and CSP for a Door 3 plugin frame. Browser- and server-safe (no Node imports).
 * The frame runs with an opaque `'null'` origin, so every allowed source names the host origin explicitly.
 */

const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,62}$/
const NONCE_RE = /^[A-Za-z0-9+/=_-]{16,128}$/

export interface BuildPluginSandboxSrcDocOptions {
  pluginId: string
  hostOrigin: string
  cspNonce: string
  assetBaseUrl?: string
}

function assertPluginId(pluginId: string): string {
  if (!PLUGIN_ID_RE.test(pluginId)) throw new Error('Invalid plugin id')
  return pluginId
}

/** Normalises an origin to `scheme://host[:port]` or throws. */
function normalizeOrigin(hostOrigin: string): string {
  const url = new URL(hostOrigin)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Host origin must be http(s)')
  return url.origin
}

function allowedAssetBases(pluginId: string, origin: string): string[] {
  return [`${origin}/_plugins/${pluginId}/dist/`, `${origin}/api/runtime/plugins/${pluginId}/dist/`]
}

/** Accepts only this plugin's dist folder on the host origin; anything else falls back to the Next.js route. */
export function sanitizePluginSandboxAssetBaseUrl(raw: string | undefined, hostOrigin: string, pluginId: string): string {
  const origin = normalizeOrigin(hostOrigin)
  const id = assertPluginId(pluginId)
  const [gateway, nextRoute] = allowedAssetBases(id, origin) as [string, string]
  if (!raw) return nextRoute
  let resolved: string
  try {
    const url = new URL(raw, `${origin}/`)
    if (url.search || url.hash || url.username || url.password) return nextRoute
    resolved = url.href.endsWith('/') ? url.href : `${url.href}/`
  } catch {
    return nextRoute
  }
  return resolved === gateway || resolved === nextRoute ? resolved : nextRoute
}

export function buildPluginSandboxCsp(options: BuildPluginSandboxSrcDocOptions): string {
  const origin = normalizeOrigin(options.hostOrigin)
  const id = assertPluginId(options.pluginId)
  if (!NONCE_RE.test(options.cspNonce)) throw new Error('Invalid CSP nonce')
  const assets = allowedAssetBases(id, origin).join(' ')
  return [
    "default-src 'none'",
    `script-src ${assets} ${origin}/api/runtime/sandbox-shim/ 'nonce-${options.cspNonce}'`,
    `style-src 'unsafe-inline' ${assets}`,
    `img-src data: ${assets}`,
    `font-src ${assets}`,
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

/** JSON for embedding in an inline script: `<`, `>`, `&` and line separators cannot break out of the tag. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

export function buildPluginSandboxSrcDoc(options: BuildPluginSandboxSrcDocOptions): string {
  const origin = normalizeOrigin(options.hostOrigin)
  const pluginId = assertPluginId(options.pluginId)
  const csp = buildPluginSandboxCsp({ ...options, hostOrigin: origin })
  const assetBase = sanitizePluginSandboxAssetBaseUrl(options.assetBaseUrl, origin, pluginId)
  const shim = `${origin}/api/runtime/sandbox-shim/`
  const importMap = {
    imports: {
      react: `${shim}react`,
      'react-dom': `${shim}react-dom`,
      'react-dom/client': `${shim}react-dom/client`,
      'react/jsx-runtime': `${shim}react/jsx-runtime`,
    },
  }
  const nonce = attr(options.cspNonce)
  const config = scriptJson({ pluginId, assetBase })

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${attr(csp)}">
<meta name="referrer" content="no-referrer">
<script type="importmap" nonce="${nonce}">${scriptJson(importMap)}</script>
<style>
  html, body { margin: 0; padding: 0; background: var(--admin-background, transparent); color: var(--admin-foreground, inherit); font-family: var(--admin-font-sans, system-ui, sans-serif); }
  #root { padding: 12px; }
</style>
</head>
<body>
<div id="root" data-plugin-status="booting"></div>
<script type="module" nonce="${nonce}">
const CONFIG = ${config};
const root = document.getElementById('root');
const state = { port: null, nonce: null, seq: 0, pending: new Map() };
const setStatus = (s) => { root.setAttribute('data-plugin-status', s); window.__cmsPluginStatus = s; };

function applyTokens(msg) {
  const el = document.documentElement;
  const vars = msg && typeof msg.vars === 'object' && msg.vars ? msg.vars : {};
  for (const [k, v] of Object.entries(vars)) {
    if (/^--admin-[a-z0-9-]+$/.test(k) && typeof v === 'string' && v.length < 512) el.style.setProperty(k, v);
  }
  if (msg.theme === 'dark' || msg.theme === 'light') el.setAttribute('data-theme', msg.theme);
  else el.removeAttribute('data-theme');
  if (typeof msg.skin === 'string' && /^[a-z0-9-]{1,64}$/.test(msg.skin)) el.setAttribute('data-admin-skin', msg.skin);
}

const rpc = Object.freeze({
  call(action, payload, collection) {
    if (!state.port) return Promise.reject(new Error('RPC channel is not ready'));
    const id = 'r' + (++state.seq);
    return new Promise((resolve, reject) => {
      state.pending.set(id, { resolve, reject });
      state.port.postMessage({ id, nonce: state.nonce, action, ...(collection ? { collection } : {}), ...(payload === undefined ? {} : { payload }) });
    });
  },
});

function onPortMessage(event) {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'cms:tokens') { applyTokens(msg); return; }
  const waiter = typeof msg.id === 'string' ? state.pending.get(msg.id) : undefined;
  if (!waiter) return;
  state.pending.delete(msg.id);
  if (msg.ok) waiter.resolve(msg.data);
  else waiter.reject(Object.assign(new Error(msg.error || 'RPC failed'), { code: msg.error }));
}

async function mount() {
  try {
    const mod = await import(CONFIG.assetBase + 'ui.esm.js');
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const Component = mod.default || mod.PluginUI;
    if (typeof Component !== 'function') throw new Error('Plugin UI has no default export');
    createRoot(root).render(React.createElement(Component, { rpc, pluginId: CONFIG.pluginId }));
    setStatus('mounted');
  } catch (err) {
    root.textContent = 'This plugin could not be loaded.';
    setStatus('error');
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent || state.port) return;
  const data = event.data;
  if (!data || data.type !== 'cms:rpc-init' || typeof data.nonce !== 'string' || !event.ports[0]) return;
  state.port = event.ports[0];
  state.nonce = data.nonce;
  state.port.onmessage = onPortMessage;
  state.port.start();
  setStatus('connected');
  mount();
});

window.cmsPluginRpc = rpc;
// The frame can finish loading before the admin page hydrates and starts listening, so the ready signal
// repeats until the host answers. The host accepts exactly one handshake per mount.
let readyAttempts = 0;
const announce = () => {
  if (state.port || readyAttempts++ > 120) { clearInterval(readyTimer); return; }
  window.parent.postMessage({ type: 'cms:plugin-ready' }, '*');
};
const readyTimer = setInterval(announce, 250);
announce();
</script>
</body>
</html>
`
}
