import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  trackActiveWriter: vi.fn(),
  stage: vi.fn(),
  audit: vi.fn(),
  purge: vi.fn(),
  checkpoint: vi.fn(),
  release: vi.fn(),
  llm: vi.fn(),
}))

vi.mock('@/lib/lifecycle/quiesce', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/lifecycle/quiesce')>()
  h.trackActiveWriter.mockImplementation((fn: () => unknown) => actual.trackActiveWriter(fn as never))
  return { ...actual, trackActiveWriter: h.trackActiveWriter }
})

vi.mock('@/mastra', () => ({
  MASTRA_APPROVAL_THRESHOLD: 5,
  createBatchUuid: () => '11111111-1111-4111-8111-111111111111',
  resolveMastraDbDriver: () => 'sqlite',
  resolveMastraLeaseDb: () => null,
  normalizeMastraDocId: (_p: unknown, id: string | number) => id,
  checkpointMastraStep: h.checkpoint,
  releaseMastraLeaseForQuiesce: h.release,
  stageMastraBulkApproval: h.stage,
  writeMastraAuditLog: h.audit,
  dispatchMastraPurge: h.purge,
}))
vi.mock('@/mastra/llmClient', () => ({ invokeMastraJsonPrompt: h.llm }))
vi.mock('@/lib/ai/providers', () => ({ getActiveAIConfig: vi.fn(async () => null) }))

import {
  AiLiveDesignerValidationError,
  DESIGNER_UNIVERSAL_PUCK_TYPES,
  PUCK_TYPE_TO_BLOCK_SLUG,
  convertPuckDataToUniversalBlocks,
  extractLiveSlotTokens,
  runAiLiveDesignerWorkflow,
  validateDesignerPuckOutput,
  type PuckDocumentTree,
} from '@/mastra/workflows/aiLiveDesigner'
import { UNIVERSAL_BLOCK_SLUGS } from '@/blocks'

const BATCH = '11111111-1111-4111-8111-111111111111'
const TOKEN = '{{live:posts:title:1}}'

const doc = (content: Array<{ type: string; props?: Record<string, unknown> }>): PuckDocumentTree =>
  ({ root: {}, content: content.map((c) => ({ type: c.type, props: c.props ?? {} })) }) as PuckDocumentTree

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(AiLiveDesignerValidationError)
    return (error as AiLiveDesignerValidationError).code
  }
  return undefined
}

function makePayload(pages: Array<Record<string, unknown>>, onUpdate?: () => void) {
  const store = new Map(pages.map((p) => [String(p.id), { ...p }]))
  const update = vi.fn(async ({ id, data }: { id: string | number; data: Record<string, unknown> }) => {
    store.set(String(id), { ...store.get(String(id)), ...data })
    onUpdate?.()
    return store.get(String(id))
  })
  const findByID = vi.fn(async ({ id }: { id: string | number }) => store.get(String(id)) ?? null)
  return { payload: { update, findByID } as never, update, store }
}

const pageRow = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  slug: `p${id}`,
  title: `Page ${id}`,
  _status: 'published',
  blocks: [],
  puckData: null,
  ...extra,
})

beforeEach(() => {
  vi.clearAllMocks()
  h.stage.mockResolvedValue('approval-1')
  h.audit.mockResolvedValue('audit-1')
  h.purge.mockResolvedValue({ delivered: true })
  h.checkpoint.mockResolvedValue(undefined)
  h.release.mockResolvedValue(null)
  h.llm.mockResolvedValue({ offline: true })
})

describe('mapping', () => {
  it('maps exactly the 9 universal puck types to the real block slugs', () => {
    expect(DESIGNER_UNIVERSAL_PUCK_TYPES).toHaveLength(9)
    expect(Object.values(PUCK_TYPE_TO_BLOCK_SLUG).sort()).toEqual([...UNIVERSAL_BLOCK_SLUGS].sort())
  })
})

describe('validateDesignerPuckOutput', () => {
  it('accepts the 9 blocks and preserves live tokens byte-for-byte', () => {
    const data = doc([
      { type: 'Hero', props: { id: 'h', variant: 'dusk', heading: `Latest ${TOKEN}` } },
      { type: 'StatsBand', props: { variant: 'veil', stats: [{ value: '{{live:custom:weather:city=Oslo}}', label: 'x' }] } },
    ])
    const out = validateDesignerPuckOutput(data, { requiredLiveSlots: [TOKEN, '{{live:custom:weather:city=Oslo}}'] })
    expect(out.blocks[0]).toEqual({ blockType: 'hero', variant: 'dusk', heading: `Latest ${TOKEN}` })
    expect(out.blocks[1]!.blockType).toBe('stats-band')
    expect(out.preservedLiveSlots).toEqual([TOKEN, '{{live:custom:weather:city=Oslo}}'])
    expect(extractLiveSlotTokens(out.puckData)).toEqual(out.preservedLiveSlots)
    expect(convertPuckDataToUniversalBlocks(out.puckData)).toEqual(out.blocks)
    expect(JSON.stringify(out)).not.toMatch(/#[0-9a-f]{3,8}\b/i)
  })

  it('rejects a dropped required live token', () => {
    const data = doc([{ type: 'Hero', props: { heading: 'No token here' } }])
    expect(codeOf(() => validateDesignerPuckOutput(data, { requiredLiveSlots: [TOKEN] }))).toBe('LIVE_SLOT_DROPPED')
  })

  it('rejects a mangled live token', () => {
    const data = doc([{ type: 'Hero', props: { heading: '{{live:posts:title' } }])
    expect(codeOf(() => validateDesignerPuckOutput(data))).toBe('LIVE_SLOT_MALFORMED')
  })

  it('rejects non-universal block types and non-Puck documents', () => {
    expect(codeOf(() => validateDesignerPuckOutput(doc([{ type: 'CustomHtml', props: {} }])))).toBe('NON_UNIVERSAL_BLOCK')
    expect(codeOf(() => validateDesignerPuckOutput({ blocks: [] }))).toBe('INVALID_DOCUMENT')
    expect(codeOf(() => validateDesignerPuckOutput('not json'))).toBe('INVALID_DOCUMENT')
  })

  it('rejects hex, rgb, hsl, oklch literals and color/style props', () => {
    for (const heading of ['#fff', 'x #FF00aa y', '#ff00aa80', 'rgb(1,2,3)', 'hsl(10 20% 30%)', 'oklch(0.5 0.1 20)']) {
      expect(codeOf(() => validateDesignerPuckOutput(doc([{ type: 'Hero', props: { heading } }])))).toBe('HARDCODED_COLOR')
    }
    expect(codeOf(() => validateDesignerPuckOutput(doc([{ type: 'Hero', props: { backgroundColor: 'red' } }])))).toBe('HARDCODED_COLOR')
    expect(codeOf(() => validateDesignerPuckOutput(doc([{ type: 'Hero', props: { style: { x: 1 } } }])))).toBe('INLINE_STYLE')
    expect(codeOf(() => validateDesignerPuckOutput(doc([{ type: 'Hero', props: { primaryCta: { href: '/a#section' } } }])))).toBeUndefined()
  })

  it('rejects script, event handler and javascript: content in nested props', () => {
    for (const bad of ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', 'javascript:alert(1)']) {
      const data = doc([{ type: 'FAQAccordion', props: { items: [{ question: 'q', answer: bad }] } }])
      expect(codeOf(() => validateDesignerPuckOutput(data))).toBe('UNSAFE_CONTENT')
    }
  })

  it('rejects surface variants outside mist|dusk|veil', () => {
    expect(codeOf(() => validateDesignerPuckOutput(doc([{ type: 'Hero', props: { variant: 'neon' } }])))).toBe('INVALID_VARIANT')
  })
})

describe('runAiLiveDesignerWorkflow', () => {
  it('<= 5 pages: updates with aiBatchId, audit diff, trackActiveWriter, one purge; output uses 9 blocks and keeps tokens', async () => {
    const { payload, update } = makePayload([
      pageRow(1, { puckData: doc([{ type: 'Hero', props: { heading: TOKEN } }]), blocks: [{ blockType: 'hero', heading: TOKEN }] }),
      pageRow(2, { _status: 'draft' }),
    ])
    const result = await runAiLiveDesignerWorkflow({
      payload,
      prompt: 'Make it calm',
      targetPages: [{ id: 1 }, { id: 2 }],
    })
    expect(result.aiBatchId).toBe(BATCH)
    expect(result.pagesUpdated).toBe(2)
    expect(result.pendingApprovalIds).toEqual([])
    expect(h.stage).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledTimes(2)
    for (const call of update.mock.calls) {
      const data = call[0].data as { blocks: Array<{ blockType: string }>; aiBatchId: string }
      expect(data.aiBatchId).toBe(BATCH)
      expect(data.blocks.map((b) => b.blockType).every((t) => (UNIVERSAL_BLOCK_SLUGS as readonly string[]).includes(t))).toBe(true)
      expect(JSON.stringify(data)).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    }
    expect(JSON.stringify(result.blocksPayloads['1'])).toContain(TOKEN)
    expect(h.trackActiveWriter).toHaveBeenCalledTimes(2)
    expect(h.audit).toHaveBeenCalledTimes(2)
    const audit = h.audit.mock.calls[0]![0]
    expect(audit.aiBatchId).toBe(BATCH)
    expect(audit.entityCollection).toBe('pages')
    expect(audit.diffJson).toMatchObject({
      kind: 'ai_mutation',
      source: 'mastra:aiLiveDesigner',
      operation: 'update',
      changedFields: ['blocks', 'puckData'],
      status: 'published',
      before: { blocks: [{ blockType: 'hero', heading: TOKEN }] },
    })
    expect(audit.diffJson.after.blocks).toHaveLength(9)
    expect(h.audit.mock.calls[1]![0].diffJson.status).toBe('draft')
    expect(h.purge).toHaveBeenCalledTimes(1)
    expect(h.purge.mock.calls[0]![0].paths).toEqual(['/p1'])
  })

  it('does not purge when only drafts are updated', async () => {
    const { payload } = makePayload([pageRow(1, { _status: 'draft' })])
    await runAiLiveDesignerWorkflow({ payload, prompt: 'x', targetPages: [{ id: 1 }] })
    expect(h.purge).not.toHaveBeenCalled()
  })

  it('> 5 pages: stages ONE pending approval with aiBatchId and updates nothing', async () => {
    const { payload, update } = makePayload([1, 2, 3, 4, 5, 6].map((n) => pageRow(n)))
    const result = await runAiLiveDesignerWorkflow({
      payload,
      prompt: 'x',
      aiBatchId: '22222222-2222-4222-8222-222222222222',
      targetPages: [1, 2, 3, 4, 5, 6].map((id) => ({ id })),
    })
    expect(update).not.toHaveBeenCalled()
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.purge).not.toHaveBeenCalled()
    expect(h.stage).toHaveBeenCalledTimes(1)
    const staged = h.stage.mock.calls[0]![0]
    expect(staged.aiBatchId).toBe('22222222-2222-4222-8222-222222222222')
    expect(staged.targetCollection).toBe('pages')
    expect(staged.proposedChanges.items).toHaveLength(6)
    expect(Object.keys(staged.proposedChanges.items[0].data).sort()).toEqual(['blocks', 'puckData'])
    expect(result).toMatchObject({ pagesUpdated: 0, pendingApprovalIds: ['approval-1'], pausedOnQuiesce: false })
  })

  it('preserves existing live tokens in the offline fallback layout', async () => {
    const { payload } = makePayload([pageRow(1, { puckData: doc([{ type: 'Hero', props: { heading: TOKEN } }]) })])
    const result = await runAiLiveDesignerWorkflow({ payload, prompt: 'x', targetPages: [{ id: 1 }] })
    expect(extractLiveSlotTokens(result.puckPayloads['1'])).toContain(TOKEN)
  })

  it('uses a valid LLM Puck document when the model returns one', async () => {
    h.llm.mockResolvedValue({ json: doc([{ type: 'Hero', props: { variant: 'veil', heading: 'Hi' } }]) })
    const { payload } = makePayload([pageRow(1)])
    const result = await runAiLiveDesignerWorkflow({ payload, prompt: 'x', targetPages: [{ id: 1 }] })
    expect(result.blocksPayloads['1']).toEqual([{ blockType: 'hero', variant: 'veil', heading: 'Hi' }])
  })

  it('fails closed on invalid LLM output and customPuckPayload, with no writes', async () => {
    h.llm.mockResolvedValue({ json: doc([{ type: 'Hero', props: { heading: '#ff0000' } }]) })
    const { payload, update } = makePayload([pageRow(1)])
    await expect(runAiLiveDesignerWorkflow({ payload, prompt: 'x', targetPages: [{ id: 1 }] })).rejects.toMatchObject({ code: 'HARDCODED_COLOR' })
    await expect(
      runAiLiveDesignerWorkflow({
        payload,
        prompt: 'x',
        targetPages: [{ id: 1 }],
        customPuckPayload: doc([{ type: 'Evil', props: {} }]),
      }),
    ).rejects.toMatchObject({ code: 'NON_UNIVERSAL_BLOCK' })
    expect(update).not.toHaveBeenCalled()
  })

  it('pauses on quiesce with a resumable checkpoint and does not redo finished pages', async () => {
    let quiesce = false
    const { payload, update } = makePayload([1, 2, 3].map((n) => pageRow(n)), () => {
      quiesce = true
    })
    const first = await runAiLiveDesignerWorkflow({
      payload,
      prompt: 'x',
      targetPages: [1, 2, 3].map((id) => ({ id })),
      jobId: 7,
      workerId: 'w',
      leaseToken: 'lease',
      isQuiescing: () => quiesce,
    })
    expect(first.pausedOnQuiesce).toBe(true)
    expect(first.pagesUpdated).toBe(1)
    expect(first.checkpointJson.completedPageIds).toEqual(['1'])
    expect(h.checkpoint).toHaveBeenCalled()
    expect(h.release).toHaveBeenCalledTimes(1)
    expect(h.release.mock.calls[0]![0]).toMatchObject({ jobId: 7, leaseToken: 'lease' })
    expect(h.purge).toHaveBeenCalledTimes(1)

    quiesce = false
    update.mockClear()
    const second = await runAiLiveDesignerWorkflow({
      payload,
      prompt: 'x',
      targetPages: [1, 2, 3].map((id) => ({ id })),
      resumeCheckpoint: JSON.parse(JSON.stringify(first.checkpointJson)),
      isQuiescing: () => false,
    })
    expect(second.aiBatchId).toBe(first.aiBatchId)
    expect(second.pausedOnQuiesce).toBe(false)
    expect(update.mock.calls.map((c) => c[0].id)).toEqual([2, 3])
    expect(second.pagesUpdated).toBe(3)
  })

  it('pauses before any work when already quiescing', async () => {
    const { payload, update } = makePayload([pageRow(1)])
    const result = await runAiLiveDesignerWorkflow({ payload, prompt: 'x', targetPages: [{ id: 1 }], isQuiescing: () => true })
    expect(result.pausedOnQuiesce).toBe(true)
    expect(update).not.toHaveBeenCalled()
    expect(h.release).toHaveBeenCalledTimes(1)
  })
})
