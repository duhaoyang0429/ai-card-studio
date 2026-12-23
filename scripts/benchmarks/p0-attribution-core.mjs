import { isDeepStrictEqual } from 'node:util'

export const JAVA_CASE_IDS = new Set([
  'tx-self-invocation', 'lock-release-boundary', 'retry-state-machine', 'overlong-scheduler',
  'java-threadpool-reject', 'java-cache-breakdown', 'java-optimistic-cas',
])

const writes = new Set(['revise_blocks', 'split_code', 'adjust_settings', 'revise_cover'])
const sum = values => values.reduce((total, value) => total + (value ?? 0), 0)
const mean = values => values.length ? sum(values) / values.length : null
const isCode = block => (block.type ?? block.kind) === 'code'

function tokenMetrics(row, calls, steps) {
  const matched = calls.filter(call => !call.error && call.kind !== 'draft' && (row.rowRef
    ? call.rowRef === row.rowRef
    : call.id === row.id && call.label === row.arm && call.model === row.model))
  const requests = matched.length ? matched : steps.map(step => ({
    prompt: step.usage?.promptTokens, completion: step.usage?.completionTokens, finish: step.finishReason,
  }))
  const promptTokens = sum(requests.map(call => call.prompt))
  const completionTokens = sum(requests.map(call => call.completion))
  const totalTokens = promptTokens + completionTokens
  return {
    promptTokens, cachedPromptTokens: sum(requests.map(call => call.cached)), completionTokens,
    reasoningTokens: sum(requests.map(call => call.reasoning)), totalTokens,
    over80kTokens: Math.max(0, totalTokens - 80000), physicalRequests: requests.length,
    truncations: requests.filter(call => /^(length|max_tokens|max_output_tokens)$/i.test(call.finish)).length,
  }
}

function snapshot(state = {}) {
  const { checks = {}, fills = [] } = state
  return {
    cards: state.cards ?? 0, overflowPages: state.overflow ?? [], thinPages: state.thin ?? [],
    minFill: fills.length ? Math.min(...fills) : null, avgFill: mean(fills),
    hardPass: Boolean(state.hardPass), layoutHealthy: Boolean(state.layoutHealthy),
    keyFact: checks.keyFact ?? null, knowledgeCoverage: checks.knowledgeCoverage ?? null,
    sourceRefAccuracy: checks.sourceRefAccuracy ?? null,
    honestMissingAnnotation: checks.honestMissingAnnotation ?? null, groundingOk: checks.groundingOk ?? null,
  }
}

function blockMap(blocks) {
  return new Map(blocks.map(({ id, breakHint, breakBefore, pageBreakBefore, ...content }) =>
    [id, { boundary: breakHint ?? breakBefore ?? pageBreakBefore ?? null, content }]))
}

function committedOps(initialBlocks, states) {
  const counts = { insert: 0, replace: 0, remove: 0, setBreak: 0, codeBlocksDelta: 0 }
  let previous = initialBlocks && blockMap(initialBlocks)
  for (const { blocks } of states) {
    const current = blockMap(blocks)
    if (previous) {
      for (const [id, block] of current) {
        const old = previous.get(id)
        if (!old) counts.insert++
        else {
          if (old.boundary !== block.boundary) counts.setBreak++
          if (!isDeepStrictEqual(old.content, block.content)) counts.replace++
        }
        if (isCode(block.content)) counts.codeBlocksDelta++
      }
      for (const [id, block] of previous) {
        if (!current.has(id)) counts.remove++
        if (isCode(block.content)) counts.codeBlocksDelta--
      }
    }
    previous = current
  }
  return counts
}

function executionMetrics(row, steps, initialDeck) {
  const decisions = row.decisions ?? []
  const changed = new Set(decisions.filter(item => item.changed === true).map(item => item.round))
  const observations = row.observations ?? []
  const sources = new Set(observations.map(item => `${item.name}:${item.unit ?? ''}:${item.offset ?? 0}`))
  const seenPages = new Set()
  const toolCounts = Object.create(null)
  const toolSequence = []
  let readCallsBeforeFirstWrite = 0
  let maxConsecutiveReadOnlyRounds = 0
  let readStreak = 0
  let duplicatePageInspectsWithoutWrite = 0
  let invalidWriteCalls = 0
  let redundantMeasureLayoutCalls = 0
  let measured = false
  const explicitApplies = new Map()
  let firstPreviewRound = Infinity
  let commitOnlyRounds = 0
  for (const [index, step] of steps.entries()) {
    const round = index + 1
    if (/^commit[-_]?only$/i.test(step.stepPhase)) commitOnlyRounds++
    const tools = step.tools ?? []
    let reads = 0
    for (const { name, page, action, invalid } of tools) {
      toolCounts[name] = (toolCounts[name] ?? 0) + 1
      toolSequence.push(name)
      if (/^(outline_|read_|inspect_|search_|list_|measure_layout|preview_variants|delegate_review)/.test(name)) reads++
      if (writes.has(name) && invalid) invalidWriteCalls++
      if (name === 'preview_variants') firstPreviewRound = Math.min(firstPreviewRound, round)
      if (name === 'checkpoint' && action === 'apply_variant') {
        explicitApplies.set(round, (explicitApplies.get(round) ?? 0) + 1)
      }
      if (name === 'inspect_deck') {
        for (const number of Array.isArray(page) ? page : [page]) {
          if (!Number.isFinite(number)) continue
          if (seenPages.has(number)) duplicatePageInspectsWithoutWrite++
          seenPages.add(number)
        }
      }
      if (name === 'measure_layout') {
        if (measured) redundantMeasureLayoutCalls++
        measured = true
      }
    }
    if (round < (row.firstEffectiveWrite ?? Infinity)) readCallsBeforeFirstWrite += reads
    readStreak = reads && reads === tools.length && !changed.has(round) ? readStreak + 1 : 0
    maxConsecutiveReadOnlyRounds = Math.max(maxConsecutiveReadOnlyRounds, readStreak)
    if (changed.has(round)) {
      seenPages.clear()
      measured = false
    }
  }
  const previewCalls = toolCounts.preview_variants ?? 0
  let applyVariantCalls = sum([...explicitApplies.values()])
  for (const { round, tool, changed: adopted } of decisions) {
    if (tool !== 'checkpoint' || adopted !== true || round <= firstPreviewRound) continue
    const matched = explicitApplies.get(round) ?? 0
    if (matched) explicitApplies.set(round, matched - 1)
    else applyVariantCalls++
  }
  const writeDecisions = decisions.filter(item => writes.has(item.tool))
  return {
    rounds: steps.length, workRounds: steps.length - commitOnlyRounds, commitOnlyRounds,
    commits: row.commits ?? 0, firstEffectiveWriteRound: row.firstEffectiveWrite ?? null,
    toolCounts, toolSequence, readCallsBeforeFirstWrite, maxConsecutiveReadOnlyRounds,
    duplicateSourceReads: observations.length - sources.size, duplicatePageInspectsWithoutWrite,
    previewCalls, applyVariantCalls, unadoptedPreviewCalls: Math.max(0, previewCalls - applyVariantCalls),
    invalidWriteCalls, blockedWriteCalls: writeDecisions.filter(item => item.status === 'blocked').length,
    noopWriteCalls: writeDecisions.filter(item => item.status === 'executed' && !item.changed).length,
    redundantMeasureLayoutCalls, rejectedFinishCount: steps.filter(step => step.rejectedFinish).length,
    pausedByRepeatGuard: row.exit === 'needs_input' && /连续重复操作/.test(row.note || ''),
    committedOpSummary: committedOps(initialDeck?.blocks, row.committedStates ?? []),
  }
}

export function extractTrajectoryRecord({
  stratumId, tier, milestone, batchId, repeatRound = null, batchData = {}, row, rowIndex = 0, initialDeck = null,
}) {
  const { id, arm, model, steps = [], note = '' } = row
  const agentMode = arm.endsWith('legacy') ? 'legacy' : arm.endsWith('full') ? 'full' : 'explore'
  const draftOrigin = arm.startsWith('generated-') ? 'frozen-generated' : 'fixed-fixture'
  const execution = executionMetrics(row, steps, initialDeck)
  const initial = snapshot(row.initial)
  const codeBlocks = (initialDeck?.blocks ?? []).filter(isCode)
  initial.codeBlockCount = codeBlocks.length
  initial.maxCodeLinesInInitialDeck = Math.max(0, ...codeBlocks.map(block => {
    const body = block.code ?? block.text ?? block.content ?? block.lines ?? block.markdown ?? ''
    return Array.isArray(body) ? body.length : String(body).split(/\r?\n/).length
  }))
  initial.overflowHasCodeBlock = false
  if (initial.overflowPages.length) {
    if (!execution.commits && row.layoutPages) {
      initial.overflowHasCodeBlock = initial.overflowPages.some(page => {
        const slot = page < row.layoutPages.length ? row.layoutPages[page] : row.layoutPages[page - 1]
        return slot?.blocks.some(block => block.includes(':code'))
      })
    } else {
      initial.overflowHasCodeBlock = initial.maxCodeLinesInInitialDeck >= 10 ? true : null
    }
  }
  const final = snapshot(row.final)
  final.passedHardGate = row.exit === (agentMode === 'legacy' ? 'done' : 'completed') && final.hardPass
  final.passedFullLayout = final.passedHardGate && final.layoutHealthy
  final.codeFidelityFailed = /CODE_FIDELITY/.test(note)
  final.groundingFailed = row.verifyCodeGrounding?.ok === false || final.groundingOk === false ||
    /SOURCE_REF|CODE_GROUNDING/.test(note)
  final.failureNoteCode = note?.match(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/)?.[0] ?? null
  const before = row.initial?.checks?.knowledge ?? {}
  const after = row.final?.checks?.knowledge ?? {}
  const delta = {
    overflowDelta: final.overflowPages.length - initial.overflowPages.length,
    thinDelta: final.thinPages.length - initial.thinPages.length,
    cardsDelta: final.cards - initial.cards,
    knowledgeDelta: final.knowledgeCoverage === null || initial.knowledgeCoverage === null
      ? null : final.knowledgeCoverage - initial.knowledgeCoverage,
    gainedKnowledgeKeys: Object.keys(after).filter(key => after[key] && !before[key]),
    lostKnowledgeKeys: Object.keys(before).filter(key => before[key] && !after[key]),
  }
  const missingFields = ['assistant_reasoning_or_text']
  if (execution.invalidWriteCalls + execution.blockedWriteCalls + execution.noopWriteCalls > 0) {
    missingFields.push('uncommitted_patch_payload')
  }
  if (execution.previewCalls) missingFields.push('preview_variants_io')
  if (!row.summary && execution.toolCounts.finish) missingFields.push('finish_summary_text')
  if (initial.overflowPages.length && execution.commits > 0) missingFields.push('initial_page_block_map')
  return {
    traceId: `${stratumId}:${batchId}:${row.rowRef || `${model}|${arm}|${id}#${rowIndex}`}`,
    stratumId, tier, milestone, batchId, repeatRound, caseId: id, model, arm, condition: row.condition ?? null,
    taskDomain: id.startsWith('ts-') ? 'code-ts' : JAVA_CASE_IDS.has(id) ? 'code-java' : 'article',
    agentMode, draftOrigin, draftClusterKey: row.draftHash || `${id}:${draftOrigin}`,
    delegateReview: Boolean(row.delegateReview), autoReviewGate: Boolean(row.autoReviewGate),
    tokens: tokenMetrics(row, batchData.calls ?? [], steps), initial, execution, final, delta, missingFields,
  }
}

function groupBy(records, keyOf) {
  const groups = new Map()
  for (const record of records) {
    const key = keyOf(record)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(record)
  }
  return groups
}

const draftKey = record => record.draftClusterKey

export function computeClusterUpperBounds(records) {
  const clusters = groupBy(records.filter(record => record.agentMode !== 'legacy'), draftKey)
  return Array.from(clusters, ([draftClusterKey, runs]) => {
    const { caseId, taskDomain, initial } = runs[0]
    const hardPassCount = runs.filter(run => run.final.passedHardGate).length
    const layoutHealthyCount = runs.filter(run => run.final.passedFullLayout).length
    const coverage = runs.map(run => run.final.knowledgeCoverage).filter(Number.isFinite)
    return {
      draftClusterKey, caseId, taskDomain, totalRuns: runs.length,
      models: [...new Set(runs.map(run => run.model))].sort(),
      strata: [...new Set(runs.map(run => run.stratumId))].sort(),
      anyHardPass: hardPassCount > 0, anyLayoutHealthy: layoutHealthyCount > 0,
      anyCanvasHardPass: runs.some(run => run.final.hardPass),
      anyCommitAttempted: runs.some(run => run.execution.commits > 0),
      maxKnowledgeCoverage: coverage.length ? Math.max(...coverage) : null,
      initialKnowledgeCoverage: initial.knowledgeCoverage,
      anySplitCodeUsed: runs.some(run => run.execution.toolCounts.split_code > 0),
      anyPreviewAdopted: runs.some(run => run.execution.applyVariantCalls > 0),
      hardPassCount, layoutHealthyCount,
    }
  })
}

const dispositions = {
  delayed_edit_repeated_reading: 'skill_optimizable',
  overflow_without_code_split: 'skill_optimizable',
  budget_spent_on_minor_or_noop: 'skill_optimizable',
  knowledge_or_fidelity_omission_after_edit: 'worth_verifying',
  tool_capability_limitation: 'fix_tool_first',
  pagination_infeasible: 'fix_algorithm_first',
  output_truncated: 'analyze_separately',
}

export function classifyTrajectory(record, clusterBound) {
  const { initial, execution, final, delta } = record
  const { toolCounts, readCallsBeforeFirstWrite } = execution
  const labels = []
  const add = category => labels.push({ category, disposition: dispositions[category] })
  if ((!initial.hardPass || !initial.layoutHealthy) && (
    (execution.commits === 0 && readCallsBeforeFirstWrite >= 3) ||
    ((execution.firstEffectiveWriteRound ?? 0) >= 5 && readCallsBeforeFirstWrite >= 4)
  )) add('delayed_edit_repeated_reading')
  if ((initial.overflowPages.length || final.overflowPages.length) && initial.codeBlockCount > 0 &&
    initial.maxCodeLinesInInitialDeck >= 10 && (!toolCounts.split_code || execution.committedOpSummary.codeBlocksDelta <= 0) &&
    !final.passedHardGate) {
    add('overflow_without_code_split')
  }
  const wasted = execution.noopWriteCalls + execution.duplicatePageInspectsWithoutWrite + execution.duplicateSourceReads
  if (execution.pausedByRepeatGuard || (!final.passedFullLayout && (execution.unadoptedPreviewCalls > 0 || wasted >= 2))) {
    add('budget_spent_on_minor_or_noop')
  }
  if (execution.commits > 0 && (delta.lostKnowledgeKeys.length || final.codeFidelityFailed || final.groundingFailed ||
    (final.knowledgeCoverage !== null && final.knowledgeCoverage < 0.8 && record.delegateReview &&
      !toolCounts.delegate_review && !record.autoReviewGate))) add('knowledge_or_fidelity_omission_after_edit')
  if ((execution.previewCalls > 0 && clusterBound?.anyPreviewAdopted === false && record.taskDomain !== 'article') ||
    execution.invalidWriteCalls > 0) add('tool_capability_limitation')
  const splittableWithinLimit = initial.overflowHasCodeBlock === true && initial.cards > 0 &&
    initial.cards + initial.overflowPages.length <= 18 &&
    (!toolCounts.split_code || final.overflowPages.length < initial.overflowPages.length)
  if (!final.passedHardGate && clusterBound && !clusterBound.anyHardPass && !clusterBound.anyCanvasHardPass &&
    clusterBound.anyCommitAttempted && !splittableWithinLimit) add('pagination_infeasible')
  if (record.tokens.truncations > 0) add('output_truncated')
  return {
    outcomeClass: final.passedFullLayout ? 'full_layout' : final.passedHardGate ? 'hard_only' : 'failed',
    primaryCategory: labels[0]?.category ?? null,
    clusterProvesFeasibleHardPass: Boolean(clusterBound?.anyHardPass),
    clusterProvesCanvasHardPass: Boolean(clusterBound?.anyCanvasHardPass),
    clusterProvesFeasibleFullLayout: Boolean(clusterBound?.anyLayoutHealthy), labels,
  }
}

export function summarizeByStratum(classifiedRecords, clusterBounds) {
  const bounds = new Map(clusterBounds.map(bound => [draftKey(bound), bound]))
  const groups = groupBy(classifiedRecords, record =>
    `${record.stratumId}|${record.model}|${record.agentMode}|autoGate=${record.autoReviewGate}`)
  return Array.from(groups, ([key, records]) => {
    const { stratumId, milestone, model, agentMode, autoReviewGate } = records[0]
    const clusters = [...groupBy(records, draftKey).values()]
    const average = metric => mean(clusters.map(runs => mean(runs.map(metric))))
    const hard = run => Number(run.final.passedHardGate)
    return {
      key, stratumId, milestone, model, agentMode, autoReviewGate,
      uniqueDraftClusters: clusters.length, trajectoryCount: records.length,
      mixedHardOutcomeClusters: clusters.filter(runs => runs.some(hard) && !runs.every(hard)).length,
      hardPassRate: average(hard), fullLayoutRate: average(run => Number(run.final.passedFullLayout)),
      avgTotalTokens: average(run => run.tokens.totalTokens), avgCommits: average(run => run.execution.commits),
      feasibleHardPassClusters: clusters.filter(([run]) => bounds.get(draftKey(run))?.anyHardPass).length,
      categoryRates: Object.fromEntries(Object.keys(dispositions).map(category => [category,
        average(run => Number((run.classification ?? run).labels?.some(label => label.category === category) ?? false)),
      ])),
    }
  })
}

const forbiddenKeys = new Set(['markdown', 'blocks', 'code', 'committedStates', 'summary'])
const unsafeText = /sk-[A-Za-z0-9_-]{16,}|Bearer\s+|\b(?:public|export|private)\s+(?:class|static|function)\b|\bimport\s*\{|\b(?:const|let|var)\s+\w+\s*=|=>|\bfunction\s*\w*\s*\(/i

export function assertSanitizedPayload(payload) {
  const json = JSON.stringify(payload, (key, value) => {
    if (forbiddenKeys.has(key) || unsafeText.test(key) || (typeof value === 'string' && unsafeText.test(value))) {
      throw new Error('Unsafe attribution payload')
    }
    return value
  })
  if (json.length >= 24000) throw new Error('Attribution payload exceeds size limit')
  return true
}

export function buildSanitizedLlmPayload({ stratumSummaries, clusterUpperBounds, classifiedRecords }) {
  const categories = Object.keys(dispositions)
  const safe = value => typeof value === 'string' && /^[\w.-]{1,96}$/.test(value) && !unsafeText.test(value) ? value : null
  const numeric = value => Number.isFinite(value) ? value : null
  const core = classifiedRecords.filter(run => run.stratumId === 'S0_cache_80')
  const m4 = classifiedRecords.filter(run => run.stratumId === 'S1_M4_multilang')
  const pair = run => JSON.stringify([run.caseId, run.draftClusterKey])
  const missing = classifiedRecords.flatMap(run => run.missingFields ?? []).map(safe).filter(Boolean)
  const payload = {
    trajectoryCount: classifiedRecords.length,
    stratumCount: stratumSummaries.length,
    clusterUpperBounds: {
      total: clusterUpperBounds.length,
      hardPass: clusterUpperBounds.filter(bound => bound.anyHardPass).length,
      fullLayout: clusterUpperBounds.filter(bound => bound.anyLayoutHealthy).length,
      previewAdopted: clusterUpperBounds.filter(bound => bound.anyPreviewAdopted).length,
      splitCodeUsed: clusterUpperBounds.filter(bound => bound.anySplitCodeUsed).length,
    },
    categories,
    trajectoryLabelCounts: categories.map(category => classifiedRecords.filter(record =>
      (record.classification ?? record).labels?.some(label => label.category === category)).length),
    missingFields: [...new Set(missing)], knowledgeDeltaByGroup: [], coreClusterContrast: [], stratumSummaries: [],
  }
  for (const [groupKey, runs] of groupBy([...core, ...m4], run => `${run.stratumId}|${safe(run.model) ?? 'unknown'}`)) {
    payload.knowledgeDeltaByGroup.push({
      groupKey, runs: runs.length,
      avgInitialKnowledge: mean(runs.map(run => run.initial.knowledgeCoverage).filter(Number.isFinite)),
      avgFinalKnowledge: mean(runs.map(run => run.final.knowledgeCoverage).filter(Number.isFinite)),
      gainedRuns: runs.filter(run => run.delta.knowledgeDelta > 0).length,
      lostRuns: runs.filter(run => run.delta.knowledgeDelta < 0).length,
    })
    if (JSON.stringify(payload).length >= 24000) {
      payload.knowledgeDeltaByGroup.pop()
      break
    }
  }
  for (const [key, runs] of groupBy(core, pair)) {
    const { caseId, taskDomain, initial } = runs[0]
    const outcome = model => m4.find(run => pair(run) === key && run.model === model)?.final
    const flash = outcome('deepseek-flash')
    const gpt = outcome('gpt-6.3-astra')
    const coverage = runs.map(run => run.final.knowledgeCoverage).filter(Number.isFinite)
    const totals = Object.create(null)
    for (const run of runs) {
      for (const [name, count] of Object.entries(run.execution.toolCounts)) {
        if (safe(name) && !forbiddenKeys.has(name)) totals[name] = (totals[name] ?? 0) + numeric(count)
      }
    }
    const addedCode = runs.filter(run => run.execution.committedOpSummary.codeBlocksDelta > 0)
    payload.coreClusterContrast.push({
      passCodeBlocksDeltaPositiveRuns: addedCode.filter(run => run.final.passedHardGate).length,
      failCodeBlocksDeltaPositiveRuns: addedCode.filter(run => !run.final.passedHardGate).length,
      splitCodeTotalCalls: totals.split_code ?? 0,
      previewTotalCalls: sum(runs.map(run => numeric(run.execution.previewCalls))),
      previewAdoptedCalls: sum(runs.map(run => numeric(run.execution.applyVariantCalls))),
      repeatGuardPauses: runs.filter(run => run.execution.pausedByRepeatGuard).length,
      caseId: safe(caseId), taskDomain: safe(taskDomain), initialCards: numeric(initial.cards),
      initialOverflowPages: initial.overflowPages.filter(Number.isFinite), initialThinPages: initial.thinPages.filter(Number.isFinite),
      initialKnowledgeCoverage: numeric(initial.knowledgeCoverage), s0Runs: runs.length,
      s0HardPassCount: runs.filter(run => run.final.passedHardGate).length,
      s0FullLayoutCount: runs.filter(run => run.final.passedFullLayout).length,
      s0ZeroCommitRuns: runs.filter(run => !run.execution.commits).length,
      s0FirstWriteRounds: runs.map(run => numeric(run.execution.firstEffectiveWriteRound)), s0ToolTotals: totals,
      s0FailureCodes: runs.filter(run => !run.final.passedHardGate).map(run => safe(run.final.failureNoteCode)),
      s0FinalKnowledgeRange: coverage.length ? [Math.min(...coverage), Math.max(...coverage)] : null,
      m4FlashLayoutHealthy: flash?.layoutHealthy ?? null, m4Gpt63LayoutHealthy: gpt?.layoutHealthy ?? null,
      m4FlashKnowledge: numeric(flash?.knowledgeCoverage), m4Gpt63Knowledge: numeric(gpt?.knowledgeCoverage),
      primaryCategories: [...new Set(runs.map(run => safe((run.classification ?? run).primaryCategory)).filter(Boolean))],
    })
    if (JSON.stringify(payload).length >= 24000) {
      payload.coreClusterContrast.pop()
      break
    }
  }
  for (const group of stratumSummaries) {
    payload.stratumSummaries.push({
      stratumId: safe(group.stratumId), milestone: safe(group.milestone), model: safe(group.model),
      agentMode: ['legacy', 'explore', 'full'].includes(group.agentMode) ? group.agentMode : null,
      autoReviewGate: Boolean(group.autoReviewGate),
      uniqueDraftClusters: numeric(group.uniqueDraftClusters), trajectoryCount: numeric(group.trajectoryCount),
      mixedHardOutcomeClusters: numeric(group.mixedHardOutcomeClusters),
      hardPassRate: numeric(group.hardPassRate), fullLayoutRate: numeric(group.fullLayoutRate),
      avgTotalTokens: numeric(group.avgTotalTokens), avgCommits: numeric(group.avgCommits),
      categoryRates: categories.map(category => numeric(group.categoryRates?.[category])),
    })
    if (JSON.stringify(payload).length >= 24000) {
      payload.stratumSummaries.pop()
      break
    }
  }
  assertSanitizedPayload(payload)
  return payload
}
