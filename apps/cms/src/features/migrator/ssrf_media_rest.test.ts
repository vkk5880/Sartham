import { describe, expect, it } from 'vitest'
import {
  MAX_MEDIA_DOWNLOAD_CONCURRENCY,
  MigratorFetchError,
  MigratorSsrfError,
  assertSafeMigratorUrl,
  downloadMigratorMediaBatch,
  isBlockedMigratorIp,
  safeMigratorFetch,
  type MigratorDnsLookupFn,
} from '@/features/migrator/mediaDownloader'
import { fetchWpRestTaxonomies, streamWpRestPages, type WpRestPageBatch } from '@/features/migrator/restImporter'

const publicDns: MigratorDnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }]
const dnsByHost =
  (map: Record<string, string[]>): MigratorDnsLookupFn =>
  async (host) => {
    const answers = map[host]
    if (!answers) throw new Error('ENOTFOUND')
    return answers.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  }

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)])
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function imageResponse(body: Buffer = PNG, headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(body), { status: 200, headers: { 'content-type': 'image/png', ...headers } })
}

function fakePayload() {
  const calls: Array<{ args: Record<string, unknown>; start: number; end: number }> = []
  let active = 0
  let overlap = false
  let id = 0
  return {
    calls,
    get overlapped() {
      return overlap
    },
    payload: {
      create: async (args: Record<string, unknown>) => {
        active += 1
        if (active > 1) overlap = true
        const start = calls.length
        calls.push({ args, start, end: -1 })
        await sleep(2)
        active -= 1
        id += 1
        return { id, filename: (args.file as { name: string }).name, url: `/api/media/file/${(args.file as { name: string }).name}` }
      },
    } as never,
  }
}

const PROBES = [
  'http://169.254.169.254/latest/meta-data',
  'http://127.0.0.1:3010/internal',
  'http://10.0.0.5/secret.png',
  'http://192.168.1.10/img.jpg',
  'http://172.16.0.1/x',
  'http://localhost/x',
  'http://0.0.0.0/x',
  'http://[::1]/x',
  'http://[::ffff:127.0.0.1]/x',
  'file:///etc/passwd',
  'ftp://x',
  'http://user:pw@example.com/x',
]

describe('assertSafeMigratorUrl', () => {
  it.each(PROBES)('blocks %s', async (probe) => {
    await expect(assertSafeMigratorUrl(probe, { dnsLookup: publicDns })).rejects.toMatchObject({ status: 403, code: 'SSRF_BLOCKED' })
    await expect(assertSafeMigratorUrl(probe, { dnsLookup: publicDns })).rejects.toBeInstanceOf(MigratorSsrfError)
  })

  it('blocks private, mixed (rebinding) and unresolvable hosts, allows public', async () => {
    const dns = dnsByHost({
      'priv.example': ['10.1.2.3'],
      'mixed.example': ['93.184.216.34', '192.168.0.9'],
      'ok.example': ['93.184.216.34'],
    })
    await expect(assertSafeMigratorUrl('http://priv.example/a', { dnsLookup: dns })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
    await expect(assertSafeMigratorUrl('http://mixed.example/a', { dnsLookup: dns })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
    await expect(assertSafeMigratorUrl('http://gone.example/a', { dnsLookup: dns })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' })
    await expect(assertSafeMigratorUrl('https://ok.example/a', { dnsLookup: dns })).resolves.toBeInstanceOf(URL)
    expect(isBlockedMigratorIp('169.254.169.254')).toBe(true)
    expect(isBlockedMigratorIp('93.184.216.34')).toBe(false)
  })
})

describe('safeMigratorFetch', () => {
  it('blocks a public host that redirects to the metadata IP', async () => {
    const seen: string[] = []
    const ssrfFetch = (async (url: string) => {
      seen.push(String(url))
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })
    }) as unknown as typeof fetch
    await expect(safeMigratorFetch('http://pub.example/a.png', { ssrfFetch, dnsLookup: publicDns })).rejects.toMatchObject({ status: 403, code: 'SSRF_BLOCKED' })
    expect(seen).toEqual(['http://pub.example/a.png'])
  })

  it('allows 3 redirect hops and blocks the 4th', async () => {
    let n = 0
    const ssrfFetch = (async () => {
      n += 1
      return new Response(null, { status: 301, headers: { location: `http://pub.example/hop${n}` } })
    }) as unknown as typeof fetch
    await expect(safeMigratorFetch('http://pub.example/start', { ssrfFetch, dnsLookup: publicDns })).rejects.toBeInstanceOf(MigratorSsrfError)
    expect(n).toBe(4)
    let m = 0
    const ok = (async () => {
      m += 1
      return m <= 3 ? new Response(null, { status: 302, headers: { location: `/h${m}` } }) : imageResponse()
    }) as unknown as typeof fetch
    const res = await safeMigratorFetch('http://pub.example/start', { ssrfFetch: ok, dnsLookup: publicDns })
    expect(res.status).toBe(200)
  })

  it('rejects an oversize content-length early and aborts a streaming overflow', async () => {
    const big = (async () => imageResponse(PNG, { 'content-length': '999999' })) as unknown as typeof fetch
    await expect(safeMigratorFetch('http://pub.example/a', { ssrfFetch: big, dnsLookup: publicDns, maxBytes: 100 })).rejects.toMatchObject({ code: 'TOO_LARGE' })
    const chunked = (async () => new Response(new Uint8Array(500))) as unknown as typeof fetch
    const res = await safeMigratorFetch('http://pub.example/a', { ssrfFetch: chunked, dnsLookup: publicDns, maxBytes: 100 })
    await expect(res.arrayBuffer()).rejects.toBeInstanceOf(MigratorFetchError)
  })

  it('times out', async () => {
    const hang = ((_u: string, init?: RequestInit) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'TimeoutError' })))
      })) as unknown as typeof fetch
    await expect(safeMigratorFetch('http://pub.example/a', { ssrfFetch: hang, dnsLookup: publicDns, timeoutMs: 30 })).rejects.toMatchObject({ code: 'TIMEOUT' })
  })
})

describe('downloadMigratorMediaBatch', () => {
  it('never exceeds 5 in-flight downloads (20 queued) and clamps concurrency 50 to 5', async () => {
    for (const requested of [undefined, 50]) {
      let inFlight = 0
      let peak = 0
      const ssrfFetch = (async () => {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        await sleep(10)
        inFlight -= 1
        return imageResponse()
      }) as unknown as typeof fetch
      const fp = fakePayload()
      const targets = Array.from({ length: 20 }, (_, i) => ({ url: `http://pub.example/img${i}.png` }))
      const result = await downloadMigratorMediaBatch({ payload: fp.payload, targets, concurrency: requested, ssrfFetch, dnsLookup: publicDns })
      expect(result.downloadedByUrl.size).toBe(20)
      expect(result.warnings).toEqual([])
      expect(peak).toBeLessThanOrEqual(MAX_MEDIA_DOWNLOAD_CONCURRENCY)
      expect(peak).toBeGreaterThan(1)
      expect(fp.overlapped).toBe(false)
    }
  })

  it('turns SSRF probes into warnings without calling the transport; good URL still downloads', async () => {
    const dns = dnsByHost({
      'pub.example': ['93.184.216.34'],
      'priv.example': ['10.9.9.9'],
      'mixed.example': ['93.184.216.34', '10.0.0.1'],
      'redir.example': ['93.184.216.34'],
    })
    const requested: string[] = []
    const ssrfFetch = (async (url: string) => {
      requested.push(String(url))
      if (String(url).startsWith('http://redir.example')) return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })
      return imageResponse()
    }) as unknown as typeof fetch
    const fp = fakePayload()
    const bad = [...PROBES, 'http://priv.example/a.png', 'http://mixed.example/a.png', 'http://redir.example/a.png?token=SECRET']
    const targets = [...bad.map((url) => ({ url })), { url: 'http://pub.example/good.png', alt: 'Good' }]
    const result = await downloadMigratorMediaBatch({ payload: fp.payload, targets, ssrfFetch, dnsLookup: dns })
    expect([...result.downloadedByUrl.keys()]).toEqual(['http://pub.example/good.png'])
    expect(result.downloadedByUrl.get('http://pub.example/good.png')).toMatchObject({ mediaId: 1, filename: 'good.png' })
    expect(result.warnings).toHaveLength(bad.length)
    expect(result.warnings.every((w) => w.includes('SSRF_BLOCKED'))).toBe(true)
    expect(result.warnings.join('\n')).not.toContain('SECRET')
    expect([...requested].sort()).toEqual(['http://pub.example/good.png', 'http://redir.example/a.png?token=SECRET'])
    expect(fp.calls).toHaveLength(1)
    expect(fp.calls[0]!.args).toMatchObject({ collection: 'media', data: { alt: 'Good' }, overrideAccess: true, context: { disableRevalidate: true } })
  })

  it('dedupes URLs and records size, timeout, 404 and empty-body failures as warnings', async () => {
    const ssrfFetch = (async (url: string, init?: RequestInit) => {
      const u = String(url)
      if (u.endsWith('/big.png')) return imageResponse(Buffer.alloc(500, 1))
      if (u.endsWith('/missing.png')) return new Response('nope', { status: 404 })
      if (u.endsWith('/empty.png')) return imageResponse(Buffer.alloc(0))
      if (u.endsWith('/doc.pdf')) return new Response('x', { status: 200, headers: { 'content-type': 'application/pdf' } })
      if (u.endsWith('/slow.png')) {
        return new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('t'), { name: 'TimeoutError' }))))
      }
      return imageResponse()
    }) as unknown as typeof fetch
    const fp = fakePayload()
    const urls = ['big', 'missing', 'empty', 'slow', 'ok'].map((n) => `http://pub.example/${n}.png`)
    const result = await downloadMigratorMediaBatch({
      payload: fp.payload,
      targets: [...urls, urls[4]!, 'http://pub.example/doc.pdf'].map((url) => ({ url })),
      ssrfFetch,
      dnsLookup: publicDns,
      maxMediaBytes: 100,
      timeoutMs: 50,
    })
    expect([...result.downloadedByUrl.keys()]).toEqual(['http://pub.example/ok.png'])
    expect(fp.calls).toHaveLength(1)
    expect(result.warnings).toHaveLength(5)
    const joined = result.warnings.join('\n')
    expect(joined).toContain('TOO_LARGE')
    expect(joined).toContain('HTTP 404')
    expect(joined).toContain('TIMEOUT')
    expect(joined).toContain('empty body')
    expect(joined).toContain('content type')
  })

  it('records a payload.create failure as a warning', async () => {
    const payload = { create: async () => { throw new Error('boom with body') } } as never
    const ssrfFetch = (async () => imageResponse()) as unknown as typeof fetch
    const result = await downloadMigratorMediaBatch({ payload, targets: [{ url: 'http://pub.example/a.png' }], ssrfFetch, dnsLookup: publicDns })
    expect(result.downloadedByUrl.size).toBe(0)
    expect(result.warnings).toEqual(['media import failed: pub.example/a.png'])
  })

  it.skipIf(!process.env.RUN_BENCHMARKS)('benchmark placeholder: 500 downloads timing', () => {
    expect(true).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------
// REST importer
// ---------------------------------------------------------------------------------------------

const restItem = (id: number, type: string, extra: Record<string, unknown> = {}) => ({
  id,
  type,
  title: { rendered: `Title &amp; <b>${id}</b>` },
  slug: `slug-${id}`,
  status: 'publish',
  link: `https://wp.example/slug-${id}/`,
  date: '2024-01-01T00:00:00',
  date_gmt: '2024-01-01T00:00:00',
  content: { rendered: `<p>Body ${id}</p>` },
  excerpt: { rendered: '<p>Ex</p>' },
  categories: [1, 99],
  tags: [7],
  parent: 0,
  ...extra,
})

function json(body: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

function restFetch(log: string[] = []): typeof fetch {
  return (async (input: string) => {
    const url = new URL(String(input))
    log.push(`${url.pathname}?page=${url.searchParams.get('page')}`)
    const page = Number(url.searchParams.get('page'))
    if (url.pathname.endsWith('/posts')) {
      if (page > 2) return json({ code: 'rest_post_invalid_page_number', message: 'x' }, {}, 400)
      return json([restItem(page * 10 + 1, 'post'), restItem(page * 10 + 2, 'post')], { 'x-wp-totalpages': '2' })
    }
    if (url.pathname.endsWith('/pages')) {
      if (page > 1) return json({ code: 'rest_post_invalid_page_number' }, {}, 400)
      return json([restItem(50, 'page', { parent: 12 }), { id: 51, type: 'page', slug: '../bad', title: { rendered: 'x' }, status: 'publish', link: 'https://wp.example/x', content: { rendered: '' } }], { 'x-wp-totalpages': '1' })
    }
    if (url.pathname.endsWith('/categories')) return json([{ id: 1, name: 'News &amp; Views' }], { 'x-wp-totalpages': '1' })
    if (url.pathname.endsWith('/tags')) return json([{ id: 7, name: 'tagseven' }], { 'x-wp-totalpages': '1' })
    return json({ code: 'rest_no_route' }, {}, 404)
  }) as unknown as typeof fetch
}

async function collect(gen: AsyncGenerator<WpRestPageBatch>): Promise<WpRestPageBatch[]> {
  const out: WpRestPageBatch[] = []
  for await (const b of gen) out.push(b)
  return out
}

describe('restImporter', () => {
  const common = { baseUrl: 'https://wp.example/', dnsLookup: publicDns }

  it('paginates posts and pages and normalizes items with taxonomy names', async () => {
    const log: string[] = []
    const ssrfFetch = restFetch(log)
    const taxonomies = await fetchWpRestTaxonomies({ ...common, ssrfFetch })
    expect(taxonomies.categoriesById.get(1)).toBe('News & Views')
    expect(taxonomies.tagsById.get(7)).toBe('tagseven')
    const batches = await collect(streamWpRestPages({ ...common, ssrfFetch, taxonomies }))
    expect(batches.map((b) => [b.postType, b.page, b.totalPages, b.items.length])).toEqual([
      ['posts', 1, 2, 2],
      ['posts', 2, 2, 2],
      ['pages', 1, 1, 1],
    ])
    const first = batches[0]!.items[0]!
    expect(first).toMatchObject({ wpId: 11, postType: 'post', title: 'Title & 11', slug: 'slug-11', categories: ['News & Views'], tags: ['tagseven'], pubDate: '2024-01-01T00:00:00' })
    expect(batches[2]!.skippedCount).toBe(1)
    expect(batches[2]!.items[0]).toMatchObject({ postType: 'page', parentWpId: 12 })
    expect(log.some((l) => l.includes('/wp-json/wp/v2/posts'))).toBe(true)
  })

  it('resumes from (startPostType, startPage)', async () => {
    const log: string[] = []
    const batches = await collect(streamWpRestPages({ ...common, ssrfFetch: restFetch(log), startPostType: 'posts', startPage: 2 }))
    expect(batches.map((b) => [b.postType, b.page])).toEqual([['posts', 2], ['pages', 1]])
    expect(log[0]).toBe('/wp-json/wp/v2/posts?page=2')
    const onlyPages = await collect(streamWpRestPages({ ...common, ssrfFetch: restFetch(), startPostType: 'pages', startPage: 1 }))
    expect(onlyPages.map((b) => b.postType)).toEqual(['pages'])
  })

  it('rejects invalid postTypes and unknown start types', async () => {
    const ssrfFetch = restFetch()
    await expect(collect(streamWpRestPages({ ...common, ssrfFetch, postTypes: ['posts/../users'] }))).rejects.toMatchObject({ code: 'rest_invalid_post_type' })
    await expect(collect(streamWpRestPages({ ...common, ssrfFetch, postTypes: ['posts?x=1'] }))).rejects.toMatchObject({ code: 'rest_invalid_post_type' })
    await expect(collect(streamWpRestPages({ ...common, ssrfFetch, startPostType: 'nope' }))).rejects.toMatchObject({ code: 'rest_invalid_start_post_type' })
  })

  it('treats a 400 past the last page as the end, and other HTTP errors as WpRestError', async () => {
    const batches = await collect(streamWpRestPages({ ...common, ssrfFetch: restFetch(), postTypes: ['posts'], startPage: 3 }))
    expect(batches).toEqual([])
    await expect(collect(streamWpRestPages({ ...common, ssrfFetch: restFetch(), postTypes: ['unknown'] }))).rejects.toMatchObject({ name: 'WpRestError', status: 404, code: 'rest_no_route' })
  })

  it.each(['http://169.254.169.254/', 'http://127.0.0.1:3010/', 'http://10.0.0.5/', 'http://192.168.1.10/'])('blocks SSRF baseUrl %s', async (baseUrl) => {
    const calls: string[] = []
    const ssrfFetch = (async (u: string) => {
      calls.push(String(u))
      return json([])
    }) as unknown as typeof fetch
    await expect(collect(streamWpRestPages({ baseUrl, ssrfFetch, dnsLookup: publicDns }))).rejects.toMatchObject({ status: 403, code: 'SSRF_BLOCKED' })
    await expect(fetchWpRestTaxonomies({ baseUrl, ssrfFetch, dnsLookup: publicDns })).rejects.toMatchObject({ status: 403, code: 'SSRF_BLOCKED' })
    expect(calls).toEqual([])
  })
})
