import { describe, expect, it } from 'vitest'
import {
  assertSanitizedPayload, buildSanitizedLlmPayload, classifyTrajectory, computeClusterUpperBounds,
  extractTrajectoryRecord, summarizeByStratum,
} from '../p0-attribution-core.mjs'

const metadata = { stratumId: 'base', tier: 'primary', milestone: 'M1', batchId: 'one' }
const row = {
  id: 'tx-self-invocation', model: 'model', arm: 'generated-full', commits: 0, steps: [],
  initial: { cards: 2, overflow: [1], fills: [1.2, 0.8] }, final: {}, exit: 'needs_input',
}
const passing = { exit: 'completed', final: { hardPass: true, layoutHealthy: true } }
const trace = (changes = {}) => extractTrajectoryRecord({ ...metadata, row: { ...row, ...changes } })
const categories = (record: ReturnType<typeof trace>, bound = computeClusterUpperBounds([record])[0]) =>
  classifyTrajectory(record, bound).labels.map((label: { category: string }) => label.category)

describe('P0 attribution', () => {
  it('counts outlines and separates break hints from content edits', () => {
    const block = { id: 'a', type: 'text' }
    const record = extractTrajectoryRecord({ ...metadata, initialDeck: { blocks: [block] }, row: {
      ...row, steps: [{ tools: [{ name: 'outline_source' }] }],
      committedStates: [{ blocks: [{ ...block, breakHint: 'before' }] }],
    } })
    expect(record.execution).toMatchObject({ readCallsBeforeFirstWrite: 1, committedOpSummary: { setBreak: 1, replace: 0 } })
  })

  it('pairs readable identifiers only across matching drafts', () => {
    const core = { ...trace({ draftHash: 'same' }), stratumId: 'S0_cache_80' }
    const flash = { ...core, stratumId: 'S1_M4_multilang', model: 'deepseek-flash' }
    const records = [core, flash, { ...flash, model: 'gpt-6.3-astra', draftClusterKey: 'other' }]
    const bounds = computeClusterUpperBounds(records)
    const payload = buildSanitizedLlmPayload({ classifiedRecords: records, clusterUpperBounds: bounds,
      stratumSummaries: summarizeByStratum(records, bounds) })
    expect(payload.coreClusterContrast).toMatchObject([{ caseId: row.id, m4FlashLayoutHealthy: false, m4Gpt63LayoutHealthy: null }])
    expect(payload.stratumSummaries[1]).toMatchObject({ stratumId: flash.stratumId, model: flash.model })
  })

  it('detects repeated reading and unsplit overflow without a commit', () => {
    const record = extractTrajectoryRecord({
      ...metadata,
      initialDeck: { blocks: [{ id: 'a', type: 'code', code: Array(10).fill('line').join('\n') }] },
      row: {
        ...row, layoutPages: [{ blocks: ['a:code'] }],
        observations: [{ name: 'read_source' }, { name: 'read_source', offset: 0 }],
        steps: Array.from({ length: 3 }, () => ({
          tools: [{ name: 'read_source' }], usage: { promptTokens: 30000, completionTokens: 10 },
        })),
      },
    })
    expect(record.initial).toMatchObject({ overflowHasCodeBlock: true, maxCodeLinesInInitialDeck: 10, avgFill: 1 })
    expect(record.execution).toMatchObject({
      readCallsBeforeFirstWrite: 3, duplicateSourceReads: 1, maxConsecutiveReadOnlyRounds: 3,
    })
    expect(record.tokens).toMatchObject({ totalTokens: 90030, over80kTokens: 10030, physicalRequests: 3 })
    expect(categories(record)).toEqual(expect.arrayContaining([
      'delayed_edit_repeated_reading', 'overflow_without_code_split',
    ]))
    expect(categories(record)).not.toContain('pagination_infeasible')
  })

  it('flags attempted pagination at the card limit but not an untried split with room', () => {
    const record = extractTrajectoryRecord({ ...metadata,
      initialDeck: { blocks: [{ id: 'a', type: 'code', lines: Array(10).fill('line') }] },
      row: { ...row, commits: 1, initial: { cards: 18, overflow: [1] } },
    })
    const [bound] = computeClusterUpperBounds([record])
    expect(bound).toMatchObject({ anyCanvasHardPass: false, anyCommitAttempted: true })
    expect(categories(record, bound)).toContain('pagination_infeasible')
    expect(categories({ ...record, initial: { ...record.initial, cards: 17 } })).not.toContain('pagination_infeasible')
  })

  it('uses 0-based layoutPages for multi-page code overflow and suppresses after-edit omission on zero commits', () => {
    const pages = Array.from({ length: 15 }, (_, idx) => ({
      fill: idx === 7 || idx === 11 ? 1.2 : 0.7,
      blocks: [idx === 7 || idx === 11 ? `b${idx}:code` : `b${idx}:p`],
    }))
    const zeroCommit = extractTrajectoryRecord({
      ...metadata,
      initialDeck: { blocks: [{ id: 'b7', kind: 'code', code: Array(27).fill('x').join('\n') }] },
      row: {
        ...row, id: 'ts-exploration-context', delegateReview: true, commits: 0,
        layoutPages: pages,
        initial: { cards: 16, overflow: [7, 11], checks: { knowledgeCoverage: 0.5 } },
        final: { cards: 16, overflow: [7, 11], checks: { knowledgeCoverage: 0.5 } },
        steps: Array.from({ length: 4 }, () => ({ tools: [{ name: 'read_source' }] })),
      },
    })
    const partialSplitPeer = extractTrajectoryRecord({
      ...metadata,
      initialDeck: { blocks: [{ id: 'b7', kind: 'code', code: Array(27).fill('x').join('\n') }] },
      row: {
        ...row, id: 'ts-exploration-context', model: 'gpt-6.3-astra', commits: 2,
        initial: { cards: 16, overflow: [7, 11], checks: { knowledgeCoverage: 0.5 } },
        final: { cards: 17, overflow: [7], checks: { knowledgeCoverage: 0.5 } },
        steps: [{ tools: [{ name: 'split_code' }] }],
      },
    })
    const [bound] = computeClusterUpperBounds([zeroCommit, partialSplitPeer])
    expect(zeroCommit.initial.overflowHasCodeBlock).toBe(true)
    expect(categories(zeroCommit, bound)).not.toContain('pagination_infeasible')
    expect(categories(zeroCommit, bound)).not.toContain('knowledge_or_fidelity_omission_after_edit')
    expect(categories(partialSplitPeer, bound)).not.toContain('pagination_infeasible')
  })

  it('accepts canvas feasibility even when no run completed', () => {
    const failed = trace({ commits: 1 })
    const [bound] = computeClusterUpperBounds([failed, trace({ final: { hardPass: true } })])
    expect(bound.anyHardPass).toBe(false)
    expect(classifyTrajectory(failed, bound).clusterProvesCanvasHardPass).toBe(true)
    expect(categories(failed, bound)).not.toContain('pagination_infeasible')
  })

  it('tracks unused previews and repeated inspections until a changed round', () => {
    const record = trace({
      note: '连续重复操作',
      steps: [
        { tools: [{ name: 'inspect_deck', page: [1, 2] }] },
        { tools: [{ name: 'inspect_deck', page: 1 }, { name: 'preview_variants' }] },
        { tools: [{ name: 'revise_blocks' }] },
        { tools: [{ name: 'inspect_deck', page: 1 }] },
      ],
      decisions: [{ round: 3, tool: 'revise_blocks', changed: true }],
    })
    expect(record.execution).toMatchObject({
      pausedByRepeatGuard: true, unadoptedPreviewCalls: 1, duplicatePageInspectsWithoutWrite: 1,
    })
    expect(record.missingFields).toContain('preview_variants_io')
    expect(categories(record)).toContain('budget_spent_on_minor_or_noop')
    expect(categories(record)).toContain('tool_capability_limitation')
  })

  it('counts preview adoption only once when both event sources report it', () => {
    const record = trace({
      steps: [
        { tools: [{ name: 'preview_variants' }] },
        { tools: [{ name: 'checkpoint', action: 'apply_variant' }] },
      ],
      decisions: [{ round: 2, tool: 'checkpoint', changed: true }],
    })
    expect(record.execution).toMatchObject({ applyVariantCalls: 1, unadoptedPreviewCalls: 0 })
    expect(categories(record)).not.toContain('tool_capability_limitation')
    const inferred = trace({
      steps: [{ tools: [{ name: 'preview_variants' }] }],
      decisions: [{ round: 2, tool: 'checkpoint', changed: true }],
    })
    expect(inferred.execution.applyVariantCalls).toBe(1)
  })

  it('reports lost knowledge and fidelity failures without copying edited text', () => {
    const block = { id: 'a', type: 'text', text: 'private text' }
    const record = extractTrajectoryRecord({
      ...metadata, initialDeck: { blocks: [block] },
      row: {
        ...row, commits: 1, note: 'CODE_FIDELITY: private text',
        initial: { checks: { knowledge: { old: true }, knowledgeCoverage: 1 } },
        final: { checks: { knowledge: { old: false, new: true }, knowledgeCoverage: 0.5 } },
        committedStates: [{ blocks: [{ ...block, breakBefore: true }, { id: 'b', type: 'code' }] }],
      },
    })
    expect(record.execution.committedOpSummary).toEqual({ insert: 1, remove: 0, replace: 0, setBreak: 1, codeBlocksDelta: 1 })
    expect(record.delta).toMatchObject({ lostKnowledgeKeys: ['old'], gainedKnowledgeKeys: ['new'], knowledgeDelta: -0.5 })
    expect(record.final.codeFidelityFailed).toBe(true)
    expect(categories(record)).toContain('knowledge_or_fidelity_omission_after_edit')
    expect(JSON.stringify(record)).not.toContain('private text')
  })

  it('uses matching M1 physical calls for legacy rows with empty steps', () => {
    const legacy = { ...row, ...passing, arm: 'fixed-legacy', exit: 'done' }
    const call = { id: row.id, label: legacy.arm, model: row.model, prompt: 50, completion: 12, finish: 'length' }
    const record = extractTrajectoryRecord({
      ...metadata, row: legacy,
      batchData: { calls: [call, { ...call, kind: 'draft' }, { ...call, error: true }, { ...call, label: 'other' }] },
    })
    expect(record.tokens).toMatchObject({ physicalRequests: 1, totalTokens: 62, truncations: 1 })
    expect(record.final.passedHardGate).toBe(true)
    expect(computeClusterUpperBounds([record])).toEqual([])
    expect(categories(record)).toEqual(['output_truncated'])
    expect(trace({ arm: legacy.arm }).tokens.totalTokens).toBe(0)
  })

  it('rules out infeasibility when any non-legacy run passes', () => {
    const failed = trace()
    const [bound] = computeClusterUpperBounds([failed, trace({ ...passing, model: 'other' })])
    expect(bound).toMatchObject({ anyHardPass: true, anyLayoutHealthy: true, hardPassCount: 1 })
    expect(categories(failed, bound)).not.toContain('pagination_infeasible')
    expect(classifyTrajectory(failed, bound).clusterProvesFeasibleFullLayout).toBe(true)
  })

  it('weights drafts equally within each stratum even with unequal repeat counts', () => {
    const records = [trace(), trace(passing), trace({ ...passing, draftHash: 'second' }), trace({ autoReviewGate: true })]
    const bounds = computeClusterUpperBounds(records)
    const classified = records.map(record => ({
      ...record, classification: classifyTrajectory(record, bounds.find(item => item.draftClusterKey === record.draftClusterKey)),
    }))
    const summaries = summarizeByStratum(classified, bounds)
    expect(summaries).toHaveLength(2)
    expect(summaries[0]).toMatchObject({
      uniqueDraftClusters: 2, trajectoryCount: 3, mixedHardOutcomeClusters: 1, hardPassRate: 0.75,
    })
  })

  it('bounds the payload and omits arbitrary input text', () => {
    const record = trace({ model: 'Bearer private', condition: 'private prose' })
    const bounds = computeClusterUpperBounds([record])
    const classified = [{ ...record, ...classifyTrajectory(record, bounds[0]) }]
    const [group] = summarizeByStratum(classified, bounds)
    const payload = buildSanitizedLlmPayload({
      stratumSummaries: Array(500).fill(group), clusterUpperBounds: bounds, classifiedRecords: classified,
    })
    expect(() => assertSanitizedPayload(payload)).not.toThrow()
    expect(JSON.stringify(payload).length).toBeLessThan(24000)
    expect(JSON.stringify(payload)).not.toContain('private')
  })

  it.each(['sk-abcdefghijklmnop', 'Bearer token', 'public class Foo', 'import { x }', 'export class Foo'])(
    'rejects unsafe values: %s', value => expect(() => assertSanitizedPayload({ nested: [value] })).toThrow(),
  )
  it.each(['markdown', 'blocks', 'code', 'committedStates', 'summary'])(
    'rejects nested key %s', key => expect(() => assertSanitizedPayload([{ [key]: null }])).toThrow(),
  )
})
