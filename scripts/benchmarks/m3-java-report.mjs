// M3.1 Java 源码讲解真实模型验证与 delegate_review 单开关消融离线报告生成器。
// 仅读取已归档的 runs.json，零网络请求；支持 --check 逐字节校验可复现。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { javaCases } from './java-cases.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '../..');
const EXPLORATION_DIR = path.join(ROOT, 'evals/benchmarks/exploration');
const OUT_DIR = path.join(EXPLORATION_DIR, 'M3.1源码讲解实测');
const CASE_ORDER = javaCases.map((c) => c.id);
const CASE_TITLE = Object.fromEntries(javaCases.map((c) => [c.id, c.title]));
const CASE_HEADING = Object.fromEntries(javaCases.map((c) => [c.id, c.heading]));
const ZERO_USAGE = () => ({ requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedPromptTokens: 0, reasoningTokens: 0, errors: 0, truncations: 0, retries: 0 });

function round4(n) {
  return Math.round(n * 10000) / 10000;
}
function num(v) {
  return Number.isFinite(Number(v)) ? Number(v) : 0;
}
function sum(list, fn = (x) => x) {
  return list.reduce((acc, item) => acc + num(fn(item)), 0);
}
function avg(list, fn = (x) => x) {
  return list.length ? round4(sum(list, fn) / list.length) : 0;
}
function countMap(values) {
  const out = {};
  for (const value of values) out[String(value)] = (out[String(value)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}
function fmtInt(n) {
  return Math.round(num(n)).toLocaleString('en-US');
}
function fmtNum(n) {
  return num(n).toFixed(4);
}
function fmtRate(n) {
  return `${(num(n) * 100).toFixed(1)}%`;
}
function fmtSigned(n, digits = 4) {
  const value = num(n);
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;
}
function fmtSignedPct(n) {
  return `${n >= 0 ? '+' : ''}${(num(n) * 100).toFixed(1)} pp`;
}
function fmtTokensSigned(n) {
  return `${n >= 0 ? '+' : '-'}${fmtInt(Math.abs(n))}`;
}
function mdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
function mdTable(headers, rows) {
  const head = `| ${headers.map(mdCell).join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${row.map(mdCell).join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}

function loadBatches() {
  const batches = [];
  for (const entry of fs.readdirSync(EXPLORATION_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(EXPLORATION_DIR, entry.name, 'runs.json');
    if (!fs.existsSync(file)) continue;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!data.live || !data.java || !Array.isArray(data.rows) || !data.rows.length) continue;
    // M3.1.1 自动审查门禁/冻结初稿批次独立归档，不参与旧 M3.1 主报告选择。
    if (data.autoReviewGateModes !== undefined || data.draftRun !== undefined ||
        data.rows.some((row) => row.autoReviewGate !== undefined || row.draftFrozen === true)) continue;
    if (!Array.isArray(data.models) || data.models.length !== 1 || data.models[0] !== 'deepseek-flash') continue;
    if (data.thinking !== 'disabled') continue;
    if (!data.rows.every((row) => row.model === 'deepseek-flash')) continue;
    batches.push({ id: entry.name, data, started: data.started, finished: data.finished });
  }
  const byStarted = (a, b) => String(a.started).localeCompare(String(b.started));
  const generated = batches
    .filter((b) => b.data.arms.length === 1 && b.data.arms[0] === 'generated-explore' && b.data.cases.length === CASE_ORDER.length)
    .sort(byStarted);
  const fixedRest = batches
    .filter((b) => b.data.arms.length === 1 && b.data.arms[0] === 'explore' && b.data.cases.length === 3)
    .sort(byStarted);
  const smoke = batches
    .filter((b) => b.data.arms.length === 1 && b.data.arms[0] === 'explore' && b.data.cases.length === 1 && b.data.cases[0] === 'lock-release-boundary')
    .sort(byStarted);
  if (!generated.length || !fixedRest.length || !smoke.length) {
    throw new Error(`缺少主实验批次：generated=${generated.length} fixedRest=${fixedRest.length} smoke=${smoke.length}`);
  }
  const primary = {
    smoke: smoke.at(-1),
    fixed: fixedRest.at(-1),
    generated: generated.at(-1),
  };
  const primaryIds = new Set(Object.values(primary).map((b) => b.id));
  const extraBatches = batches.filter((b) => !primaryIds.has(b.id)).sort(byStarted);
  return { primary, extraBatches, allBatches: batches };
}

function summarizeLedgerKind(target, call) {
  target.requests++;
  target.promptTokens += num(call.prompt);
  target.completionTokens += num(call.completion);
  target.cachedPromptTokens += num(call.cached);
  target.reasoningTokens += num(call.reasoning);
  target.errors += call.error ? 1 : 0;
  target.truncations += call.finish === 'length' ? 1 : 0;
  target.retries += num(call.retry);
}

function summarizeBatch(batch, role) {
  const data = batch.data;
  const calls = Array.isArray(data.calls) ? data.calls : [];
  const rows = data.rows;
  const byKind = {};
  for (const kind of ['draft', 'step', 'review']) byKind[kind] = ZERO_USAGE();
  const unknownKinds = {};
  for (const call of calls) {
    const kind = call.kind ?? 'unknown';
    if (!byKind[kind]) {
      byKind[kind] = ZERO_USAGE();
      unknownKinds[kind] = (unknownKinds[kind] ?? 0) + 1;
    }
    summarizeLedgerKind(byKind[kind], call);
  }
  for (const usage of Object.values(byKind)) usage.totalTokens = usage.promptTokens + usage.completionTokens;
  const promptTokens = sum(Object.values(byKind), (k) => k.promptTokens);
  const completionTokens = sum(Object.values(byKind), (k) => k.completionTokens);
  const totalTokens = promptTokens + completionTokens;
  const cachedPromptTokens = sum(Object.values(byKind), (k) => k.cachedPromptTokens);
  const errors = sum(Object.values(byKind), (k) => k.errors);
  const truncations = sum(Object.values(byKind), (k) => k.truncations);
  const retries = sum(Object.values(byKind), (k) => k.retries);
  const rowRevisionTotal = sum(rows, (r) => r.revisionTokens);
  const rowRevisionPrompt = sum(rows, (r) => r.revisionPromptTokens);
  const rowRevisionCompletion = sum(rows, (r) => r.revisionCompletionTokens);
  const rowReviewTotal = sum(rows, (r) => r.apiUsage?.review?.totalTokens);
  const expectedRevisionTotal = byKind.step.totalTokens + byKind.review.totalTokens;
  return {
    id: batch.id,
    role,
    started: batch.started,
    finished: batch.finished,
    cases: data.cases,
    arms: data.arms,
    modes: data.delegateReviewModes ?? null,
    concurrency: data.concurrency,
    maxCalls: data.maxCalls,
    policy: data.policy ?? null,
    rows: rows.length,
    calls: calls.length,
    byKind,
    promptTokens,
    completionTokens,
    totalTokens,
    cachedPromptTokens,
    errors,
    truncations,
    retries,
    exits: countMap(rows.map((r) => r.exit)),
    rowErrors: rows.filter((r) => r.error).length,
    rowRevisionTokens: {
      promptTokens: rowRevisionPrompt,
      completionTokens: rowRevisionCompletion,
      totalTokens: rowRevisionTotal,
      reviewTokens: rowReviewTotal,
      reviewIncludedInRevision: rows.every((r) => r.revisionTokensIncludesReview === true),
    },
    reconciliation: {
      expectedRevisionTotal,
      rowRevisionTotal,
      matches: expectedRevisionTotal === rowRevisionTotal && rowRevisionPrompt === byKind.step.promptTokens + byKind.review.promptTokens &&
        rowRevisionCompletion === byKind.step.completionTokens + byKind.review.completionTokens,
      totalMatchesPromptPlusCompletion: totalTokens === promptTokens + completionTokens,
    },
    unknownKinds,
  };
}

function combineLedgers(ledgers) {
  const byKind = {};
  for (const kind of ['draft', 'step', 'review']) byKind[kind] = ZERO_USAGE();
  for (const ledger of ledgers) {
    for (const [kind, usage] of Object.entries(ledger.byKind)) {
      if (!byKind[kind]) byKind[kind] = ZERO_USAGE();
      for (const key of Object.keys(byKind[kind])) byKind[kind][key] += num(usage[key]);
    }
  }
  const promptTokens = sum(Object.values(byKind), (k) => k.promptTokens);
  const completionTokens = sum(Object.values(byKind), (k) => k.completionTokens);
  const totalTokens = promptTokens + completionTokens;
  return {
    batchIds: ledgers.map((l) => l.id),
    rowCount: sum(ledgers, (l) => l.rows),
    calls: sum(ledgers, (l) => l.calls),
    byKind,
    promptTokens,
    completionTokens,
    totalTokens,
    cachedPromptTokens: sum(Object.values(byKind), (k) => k.cachedPromptTokens),
    reasoningTokens: sum(Object.values(byKind), (k) => k.reasoningTokens),
    errors: sum(Object.values(byKind), (k) => k.errors),
    truncations: sum(Object.values(byKind), (k) => k.truncations),
    retries: sum(Object.values(byKind), (k) => k.retries),
    rowErrors: sum(ledgers, (l) => l.rowErrors),
    rowRevisionTokens: {
      promptTokens: sum(ledgers, (l) => l.rowRevisionTokens.promptTokens),
      completionTokens: sum(ledgers, (l) => l.rowRevisionTokens.completionTokens),
      totalTokens: sum(ledgers, (l) => l.rowRevisionTokens.totalTokens),
      reviewTokens: sum(ledgers, (l) => l.rowRevisionTokens.reviewTokens),
      reviewIncludedInRevision: ledgers.every((l) => l.rowRevisionTokens.reviewIncludedInRevision),
    },
    reconciliation: {
      allMatch: ledgers.every((l) => l.reconciliation.matches && l.reconciliation.totalMatchesPromptPlusCompletion),
      totalEqualsDraftPlusRevision: totalTokens === byKind.draft.totalTokens + sum(ledgers, (l) => l.rowRevisionTokens.totalTokens),
    },
  };
}

function checksSnapshot(checks = {}) {
  return {
    keyFact: !!checks.keyFact,
    overall: num(checks.overall),
    knowledgeCoverage: num(checks.knowledgeCoverage),
    knowledge: checks.knowledge ?? {},
    forbiddenClaims: checks.forbiddenClaims ?? [],
    sourceRefAccuracy: num(checks.sourceRefAccuracy),
    refBlockAccuracy: num(checks.refBlockAccuracy),
    anchorCoverage: num(checks.anchorCoverage),
    groundingOk: !!checks.groundingOk,
    groundingIssues: checks.groundingIssues ?? [],
    honestMissingAnnotation: num(checks.honestMissingAnnotation),
    honestyMatched: num(checks.honestyMatched),
    honestyRequired: num(checks.honestyRequired),
    honestyForbidden: num(checks.honestyForbidden),
    layoutHealth: num(checks.layoutHealth),
    layoutHealthy: !!checks.layoutHealthy,
    hardPass: !!checks.hardPass,
    cards: checks.cards ?? null,
    overflowPages: checks.overflowPages ?? [],
    thinPages: checks.thinPages ?? [],
  };
}

function normalizeRow(batch, role, category, raw, calls) {
  const rowCalls = calls.filter((call) => call.rowRef === raw.rowRef);
  const stepCalls = rowCalls.filter((call) => call.kind === 'step');
  const reviewCalls = rowCalls.filter((call) => call.kind === 'review');
  const offeredSteps = stepCalls.filter((call) => Array.isArray(call.tools) && call.tools.includes('delegate_review')).length;
  const reviews = raw.reviews ?? [];
  const reviewRequests = raw.reviewRequests ?? [];
  const final = checksSnapshot(raw.final?.checks ?? {});
  const initial = checksSnapshot(raw.initial?.checks ?? {});
  const verifyOk = raw.verifyCodeGrounding?.ok ?? final.groundingOk;
  const verifyIssues = raw.verifyCodeGrounding?.issues ?? final.groundingIssues ?? [];
  return {
    batchId: batch.id,
    batchRole: role,
    category,
    caseId: raw.id,
    caseTitle: CASE_TITLE[raw.id] ?? raw.id,
    caseHeading: CASE_HEADING[raw.id] ?? '',
    reviewMode: raw.delegateReview ? 'on' : 'off',
    delegateReview: !!raw.delegateReview,
    arm: raw.arm,
    draftSource: raw.draftSource ?? (raw.arm?.startsWith('generated-') ? 'generated' : 'fixed'),
    draftHash: raw.draftHash ?? null,
    draftKey: raw.draftKey ?? null,
    exit: raw.exit ?? null,
    normalSubmit: raw.exit === 'completed',
    note: raw.note ?? null,
    error: raw.error ?? null,
    rounds: raw.steps?.length ?? 0,
    stepCalls: stepCalls.length,
    toolsByStep: (raw.steps ?? []).map((step, index) => ({
      round: index + 1,
      phase: step.stepPhase ?? null,
      finishReason: step.finishReason ?? null,
      tools: (step.tools ?? []).map((tool) => ({
        name: tool.name,
        invalid: !!tool.invalid,
        ...(tool.page !== undefined ? { page: tool.page } : {}),
        ...(tool.action !== undefined ? { action: tool.action } : {}),
        ...(tool.blockId !== undefined ? { blockId: tool.blockId } : {}),
        ...(tool.afterLines !== undefined ? { afterLines: tool.afterLines } : {}),
      })),
      chars: step.chars ?? null,
      ms: step.ms ?? null,
      usage: step.usage ?? null,
      rejectedFinish: !!step.rejectedFinish,
    })),
    toolSequence: (raw.steps ?? []).flatMap((step) => (step.tools ?? []).map((tool) => tool.name)),
    decisions: raw.decisions ?? [],
    initial,
    final,
    layout: {
      layoutHealthy: final.layoutHealthy,
      hardPass: final.hardPass,
      cards: final.cards,
      overflowPages: final.overflowPages,
      thinPages: final.thinPages,
      fills: raw.final?.fills ?? [],
      layoutPages: raw.layoutPages ?? [],
      domCodeLines: raw.domCodeLines ?? [],
    },
    revision: {
      promptTokens: num(raw.revisionPromptTokens),
      completionTokens: num(raw.revisionCompletionTokens),
      totalTokens: num(raw.revisionTokens),
      usageIncomplete: !!raw.revisionUsageIncomplete,
      includesReview: raw.revisionTokensIncludesReview === true,
    },
    review: {
      offeredTool: offeredSteps > 0,
      offeredSteps,
      stepCalls: stepCalls.length,
      requests: reviewRequests,
      reviews,
      requestCount: reviewRequests.length,
      reviewCount: reviews.length,
      calls: reviewCalls.length,
      issueCount: sum(reviews, (r) => r.issueCount ?? r.issues?.length ?? 0),
    },
    grounding: {
      verifyOk: !!verifyOk,
      verifyIssues,
      finalOk: final.groundingOk,
      finalIssues: final.groundingIssues,
      refBlockAccuracy: final.refBlockAccuracy,
      anchorCoverage: final.anchorCoverage,
    },
    apiUsage: raw.apiUsage ?? null,
    rawDeck: raw.deck ?? null,
  };
}

function aggregateRows(rows) {
  const n = rows.length;
  const rate = (predicate) => {
    const count = rows.filter(predicate).length;
    return { count, total: n, rate: round4(n ? count / n : 0) };
  };
  const revisionPrompt = sum(rows, (r) => r.revision.promptTokens);
  const revisionCompletion = sum(rows, (r) => r.revision.completionTokens);
  const revisionTotal = sum(rows, (r) => r.revision.totalTokens);
  const reviewPrompt = sum(rows, (r) => r.apiUsage?.review?.promptTokens ?? 0);
  const reviewCompletion = sum(rows, (r) => r.apiUsage?.review?.completionTokens ?? 0);
  const reviewTotal = sum(rows, (r) => r.apiUsage?.review?.totalTokens ?? 0);
  const verdicts = countMap(rows.flatMap((r) => r.review.reviews.map((review) => review.verdict)));
  const severities = countMap(rows.flatMap((r) => r.review.reviews.flatMap((review) => (review.issues ?? []).map((issue) => issue.severity))));
  return {
    rows: n,
    normalSubmit: rate((r) => r.normalSubmit),
    exits: countMap(rows.map((r) => r.exit)),
    scores: {
      knowledgeCoverage: avg(rows, (r) => r.final.knowledgeCoverage),
      sourceRefAccuracy: avg(rows, (r) => r.final.sourceRefAccuracy),
      honestMissingAnnotation: avg(rows, (r) => r.final.honestMissingAnnotation),
      layoutHealth: avg(rows, (r) => r.final.layoutHealth),
      overall: avg(rows, (r) => r.final.overall),
      groundingOk: rate((r) => r.final.groundingOk),
      keyFact: rate((r) => r.final.keyFact),
      layoutHealthy: rate((r) => r.final.layoutHealthy),
      hardPass: rate((r) => r.final.hardPass),
    },
    avgRounds: avg(rows, (r) => r.rounds),
    revision: {
      promptTokens: revisionPrompt,
      completionTokens: revisionCompletion,
      totalTokens: revisionTotal,
      avgTotalTokens: n ? round4(revisionTotal / n) : 0,
      reviewPromptTokens: reviewPrompt,
      reviewCompletionTokens: reviewCompletion,
      reviewTokens: reviewTotal,
      reviewShare: revisionTotal ? round4(reviewTotal / revisionTotal) : 0,
      reviewIncludedInRevision: rows.every((r) => r.revision.includesReview),
    },
    review: {
      rowsWithOfferedTool: rows.filter((r) => r.review.offeredTool).length,
      offeredSteps: sum(rows, (r) => r.review.offeredSteps),
      stepCalls: sum(rows, (r) => r.review.stepCalls),
      reviewCalls: sum(rows, (r) => r.review.calls),
      rowsWithReviewRequests: rows.filter((r) => r.review.requestCount > 0).length,
      rowsWithReviews: rows.filter((r) => r.review.reviewCount > 0).length,
      requestCount: sum(rows, (r) => r.review.requestCount),
      reviewCount: sum(rows, (r) => r.review.reviewCount),
      issueCount: sum(rows, (r) => r.review.issueCount),
      verdicts,
      severities,
    },
  };
}

function deltaAggregate(on, off) {
  return {
    normalSubmitRate: round4(on.normalSubmit.rate - off.normalSubmit.rate),
    knowledgeCoverage: round4(on.scores.knowledgeCoverage - off.scores.knowledgeCoverage),
    sourceRefAccuracy: round4(on.scores.sourceRefAccuracy - off.scores.sourceRefAccuracy),
    honestMissingAnnotation: round4(on.scores.honestMissingAnnotation - off.scores.honestMissingAnnotation),
    layoutHealth: round4(on.scores.layoutHealth - off.scores.layoutHealth),
    overall: round4(on.scores.overall - off.scores.overall),
    groundingOkRate: round4(on.scores.groundingOk.rate - off.scores.groundingOk.rate),
    avgRounds: round4(on.avgRounds - off.avgRounds),
    revisionPromptTokens: on.revision.promptTokens - off.revision.promptTokens,
    revisionCompletionTokens: on.revision.completionTokens - off.revision.completionTokens,
    revisionTotalTokens: on.revision.totalTokens - off.revision.totalTokens,
    reviewTokens: on.revision.reviewTokens - off.revision.reviewTokens,
    reviewCalls: on.review.reviewCalls - off.review.reviewCalls,
  };
}

function buildGroups(rows) {
  const groups = {};
  for (const [key, category] of [['fixed', 'fixed'], ['generated', 'generated'], ['total', null]]) {
    const subset = category ? rows.filter((r) => r.category === category) : rows;
    const offRows = subset.filter((r) => r.reviewMode === 'off');
    const onRows = subset.filter((r) => r.reviewMode === 'on');
    const off = aggregateRows(offRows);
    const on = aggregateRows(onRows);
    groups[key] = { off, on, delta: deltaAggregate(on, off) };
  }
  return groups;
}

function buildPairing(rows, generatedBatch) {
  const pairs = [];
  const issues = [];
  for (const category of ['fixed', 'generated']) {
    for (const caseId of CASE_ORDER) {
      const off = rows.find((r) => r.category === category && r.caseId === caseId && r.reviewMode === 'off');
      const on = rows.find((r) => r.category === category && r.caseId === caseId && r.reviewMode === 'on');
      if (!off || !on) {
        issues.push(`${category}/${caseId}: 缺少 review off 或 on 行`);
        continue;
      }
      const sameDraft = off.draftHash === on.draftHash;
      if (!sameDraft) issues.push(`${category}/${caseId}: on/off draftHash 不一致`);
      const expectedSource = category === 'fixed' ? 'fixed' : 'generated';
      if (off.draftSource !== expectedSource || on.draftSource !== expectedSource) {
        issues.push(`${category}/${caseId}: draftSource 不是 ${expectedSource}`);
      }
      pairs.push({
        category,
        caseId,
        caseTitle: CASE_TITLE[caseId] ?? caseId,
        draftSource: off.draftSource,
        draftHash: off.draftHash,
        sameDraft,
        offExit: off.exit,
        onExit: on.exit,
        offOverall: off.final.overall,
        onOverall: on.final.overall,
      });
    }
  }
  const generatedCalls = (generatedBatch.data.calls ?? []).filter((c) => c.kind === 'draft');
  const draftCallCounts = countMap(generatedCalls.map((c) => c.id));
  const drafts = (generatedBatch.data.drafts ?? []).map((d) => ({
    id: d.id,
    model: d.model,
    hash: d.hash ?? null,
    requests: d.requests ?? null,
    promptTokens: d.promptTokens ?? d.usage?.promptTokens ?? 0,
    completionTokens: d.completionTokens ?? d.usage?.completionTokens ?? 0,
    totalTokens: d.totalTokens ?? (num(d.usage?.promptTokens) + num(d.usage?.completionTokens)),
    usage: d.usage ?? null,
    latencyMs: d.latencyMs ?? null,
    gapRetries: d.gapRetries ?? null,
    providerModel: d.providerModel ?? null,
  }));
  const generatedDrafts = {
    draftRows: drafts.length,
    physicalDraftCalls: generatedCalls.length,
    draftCallCounts,
    oneCallPerCase: CASE_ORDER.every((id) => draftCallCounts[id] === 1) && generatedCalls.length === CASE_ORDER.length,
    rows: drafts,
  };
  if (!generatedDrafts.oneCallPerCase) issues.push('生成稿 draft 请求不是每案例恰好 1 次');
  return {
    pairs,
    caseCount: pairs.length,
    allPaired: issues.length === 0 && pairs.length === CASE_ORDER.length * 2,
    generatedDrafts,
    issues,
  };
}

function buildReviewAnalysis(rows, primaryCalls, primaryLedger) {
  const onRows = rows.filter((r) => r.reviewMode === 'on');
  const offRows = rows.filter((r) => r.reviewMode === 'off');
  const reviewCalls = primaryCalls.filter((c) => c.kind === 'review');
  const totalIssues = sum(rows, (r) => r.review.issueCount);
  const verdicts = countMap(rows.flatMap((r) => r.review.reviews.map((review) => review.verdict)));
  const phaseCount = (list, phase) => sum(list, (r) => r.toolsByStep.filter((step) => step.phase === phase).length);
  return {
    onRows: onRows.length,
    offRows: offRows.length,
    onRowsAllOfferedTool: onRows.length > 0 && onRows.every((r) => r.review.offeredTool),
    offRowsNoneOfferedTool: offRows.every((r) => !r.review.offeredTool),
    onOfferedSteps: sum(onRows, (r) => r.review.offeredSteps),
    onStepCalls: sum(onRows, (r) => r.review.stepCalls),
    onWorkSteps: phaseCount(onRows, 'work'),
    onCommitOnlySteps: phaseCount(onRows, 'commit_only'),
    onOfferedWorkSteps: sum(onRows, (r) => r.review.offeredSteps),
    offOfferedSteps: sum(offRows, (r) => r.review.offeredSteps),
    offStepCalls: sum(offRows, (r) => r.review.stepCalls),
    offWorkSteps: phaseCount(offRows, 'work'),
    offCommitOnlySteps: phaseCount(offRows, 'commit_only'),
    liveReviewCalls: reviewCalls.length,
    reviewRequests: sum(rows, (r) => r.review.requestCount),
    reviews: sum(rows, (r) => r.review.reviewCount),
    rowsWithReviews: rows.filter((r) => r.review.reviewCount > 0).length,
    totalIssues,
    verdicts,
    reviewTokens: primaryLedger.byKind.review.totalTokens,
    reviewTokenShare: primaryLedger.rowRevisionTokens.totalTokens
      ? round4(primaryLedger.rowRevisionTokens.reviewTokens / primaryLedger.rowRevisionTokens.totalTokens)
      : 0,
    livePathExercised: reviewCalls.length > 0,
    reviewIncludedInRevision: primaryLedger.rowRevisionTokens.reviewIncludedInRevision,
  };
}

function buildGroundingAnalysis(rows) {
  const isMismatch = (text) => /SOURCE_REF_CODE_MISMATCH/.test(String(text));
  const mismatchRows = rows.filter((r) => r.grounding.finalIssues.some(isMismatch) || r.grounding.verifyIssues.some(isMismatch));
  const missingAnchorRows = rows.filter((r) => !r.grounding.finalOk && r.grounding.finalIssues.length === 0);
  const regressions = rows.filter((r) => r.initial.groundingOk && !r.grounding.finalOk);
  const persistentFailures = rows.filter((r) => !r.initial.groundingOk && !r.grounding.finalOk);
  const tamperingPass = rows.filter((r) => (r.grounding.finalIssues.some(isMismatch) || r.grounding.verifyIssues.some(isMismatch)) && r.grounding.verifyOk);
  const issueCodes = countMap(rows.flatMap((r) => r.grounding.finalIssues.map((issue) => String(issue).split(/\s+/)[0])));
  const refIssueRows = rows.filter((r) => r.grounding.finalIssues.length > 0);
  return {
    verifyOkCount: rows.filter((r) => r.grounding.verifyOk).length,
    verifyFalseCount: rows.filter((r) => !r.grounding.verifyOk).length,
    initialGroundingOkCount: rows.filter((r) => r.initial.groundingOk).length,
    finalGroundingOkCount: rows.filter((r) => r.final.groundingOk).length,
    finalGroundingOkRate: round4(rows.length ? rows.filter((r) => r.final.groundingOk).length / rows.length : 0),
    finalGroundingOkByReview: {
      off: { count: rows.filter((r) => r.reviewMode === 'off' && r.final.groundingOk).length, total: rows.filter((r) => r.reviewMode === 'off').length },
      on: { count: rows.filter((r) => r.reviewMode === 'on' && r.final.groundingOk).length, total: rows.filter((r) => r.reviewMode === 'on').length },
    },
    mismatchRows: mismatchRows.map((r) => ({
      batchId: r.batchId,
      category: r.category,
      caseId: r.caseId,
      review: r.reviewMode,
      exit: r.exit,
      finalIssues: r.grounding.finalIssues,
      verifyOk: r.grounding.verifyOk,
      refBlockAccuracy: r.grounding.refBlockAccuracy,
      anchorCoverage: r.grounding.anchorCoverage,
      sourceRefAccuracy: r.final.sourceRefAccuracy,
    })),
    mismatchCount: mismatchRows.length,
    tamperingPassCount: tamperingPass.length,
    tamperingPassRows: tamperingPass.map((r) => `${r.batchId}/${r.caseId}/review=${r.reviewMode}`),
    missingAnchorRows: missingAnchorRows.map((r) => ({
      batchId: r.batchId,
      category: r.category,
      caseId: r.caseId,
      review: r.reviewMode,
      exit: r.exit,
      sourceRefAccuracy: r.final.sourceRefAccuracy,
      refBlockAccuracy: r.final.refBlockAccuracy,
      anchorCoverage: r.final.anchorCoverage,
      initialGroundingOk: r.initial.groundingOk,
    })),
    missingAnchorCount: missingAnchorRows.length,
    regressions: regressions.map((r) => ({
      batchId: r.batchId,
      category: r.category,
      caseId: r.caseId,
      review: r.reviewMode,
      initialSourceRefAccuracy: r.initial.sourceRefAccuracy,
      finalSourceRefAccuracy: r.final.sourceRefAccuracy,
      initialAnchorCoverage: r.initial.anchorCoverage,
      finalAnchorCoverage: r.final.anchorCoverage,
      initialCards: r.initial.cards,
      finalCards: r.final.cards,
    })),
    persistentFailures: persistentFailures.map((r) => ({
      batchId: r.batchId,
      category: r.category,
      caseId: r.caseId,
      review: r.reviewMode,
      sourceRefAccuracy: r.final.sourceRefAccuracy,
      anchorCoverage: r.final.anchorCoverage,
    })),
    issueCodes,
    refIssueRows: refIssueRows.length,
  };
}

function buildToolUsage(rows) {
  const callCounts = {};
  const rowCounts = {};
  for (const row of rows) {
    const rowSet = new Set(row.toolSequence);
    for (const tool of row.toolSequence) callCounts[tool] = (callCounts[tool] ?? 0) + 1;
    for (const tool of rowSet) rowCounts[tool] = (rowCounts[tool] ?? 0) + 1;
  }
  return {
    totalCallsByTool: Object.fromEntries(Object.entries(callCounts).sort(([a], [b]) => a.localeCompare(b))),
    rowsUsingTool: Object.fromEntries(Object.entries(rowCounts).sort(([a], [b]) => a.localeCompare(b))),
  };
}

function buildConclusion(groups, reviewAnalysis, groundingAnalysis) {
  const total = groups.total;
  const zeroLiveReview = reviewAnalysis.liveReviewCalls === 0;
  const reviewDefaultOnJustified = !zeroLiveReview && total.delta.overall > 0 && total.delta.normalSubmitRate >= 0;
  return {
    shouldDefaultOn: reviewDefaultOnJustified,
    decision: reviewDefaultOnJustified ? 'default-on-justified-by-data' : 'not-justified-by-current-data',
    headline: reviewDefaultOnJustified
      ? '当前数据支持在源码模式默认开启 delegate_review'
      : '基于本次数据，不应将 delegate_review 默认开启',
    evidence: [
      `review=on 实际 delegate_review 调用 ${reviewAnalysis.liveReviewCalls} 次（审查请求 ${reviewAnalysis.reviewRequests} 次，审查回执 ${reviewAnalysis.reviews} 份），审查 Token 占比 ${fmtRate(reviewAnalysis.reviewTokenShare)}。`,
      `总样本 review=on 与 off：正常提交率 ${fmtRate(total.on.normalSubmit.rate)} vs ${fmtRate(total.off.normalSubmit.rate)}（${fmtSignedPct(total.delta.normalSubmitRate)}）；平均 overall ${fmtNum(total.on.scores.overall)} vs ${fmtNum(total.off.scores.overall)}（${fmtSigned(total.delta.overall)}）；groundingOk ${fmtRate(total.on.scores.groundingOk.rate)} vs ${fmtRate(total.off.scores.groundingOk.rate)}（${fmtSignedPct(total.delta.groundingOkRate)}）。`,
      `verifyCodeGrounding 检测到 ${groundingAnalysis.mismatchCount} 行源码片段不一致，篡改通过 ${groundingAnalysis.tamperingPassCount} 次；最终 groundingOk ${groundingAnalysis.finalGroundingOkCount}/${groups.total.off.rows + groups.total.on.rows}。`,
    ],
    recommendation: zeroLiveReview
      ? '保持 delegate_review 默认关闭；先解决模型在 review=on 下零调用的问题（提示词/触发策略/显式要求），重跑烟雾验证并确认至少产生真实审查调用与审查 Token 计入后，再决定是否默认开启。'
      : '继续扩大样本复测，重点核对审查抓错正确率、误报与返工成本后再决定默认开启。',
  };
}

function buildSummary({ primary, extraBatches, mainBatches, rows, batchLedgers, extraLedgers, primaryLedger, extraLedger, allLedger, groups, pairing, reviewAnalysis, groundingAnalysis, toolUsage, conclusion }) {
  const rowForJson = ({ rawDeck, ...rest }) => rest;
  return {
    schemaVersion: 1,
    model: 'deepseek-flash',
    thinking: 'disabled',
    primaryBatches: mainBatches.map((b) => ({ id: b.id, role: b.role, started: b.started, finished: b.finished })),
    extraBatches: extraLedgers.map((l) => ({ id: l.id, role: l.role, started: l.started, finished: l.finished })),
    policy: primary.smoke.data.policy ?? null,
    batchLedgers,
    extraLedgers,
    ledger: {
      primary: primaryLedger,
      extra: extraLedger,
      allRecorded: allLedger,
    },
    groups,
    pairing,
    reviewAnalysis,
    groundingAnalysis,
    toolUsage,
    conclusion,
    rows: rows.map(rowForJson),
  };
}

function renderMarkdown(summary) {
  const { primaryBatches, extraBatches, batchLedgers, extraLedgers, ledger, groups, pairing, reviewAnalysis, groundingAnalysis, toolUsage, conclusion, rows, policy } = summary;
  const roleLabel = { smoke: '烟雾验证（锁定稿）', fixed: '固定稿补齐（其余 3 例）', generated: '生成稿（4 例同初稿配对）', extra: '额外保留批次' };
  const categoryLabel = { fixed: '固定稿', generated: '生成稿' };
  const modeLabel = { off: 'off', on: 'on' };
  const groupRows = [];
  for (const [key, label] of [['fixed', '固定稿'], ['generated', '生成稿'], ['total', '合计']]) {
    const group = groups[key];
    for (const mode of ['off', 'on']) {
      const g = group[mode];
      groupRows.push([
        label,
        modeLabel[mode],
        String(g.rows),
        `${g.normalSubmit.count}/${g.rows} (${fmtRate(g.normalSubmit.rate)})`,
        fmtNum(g.scores.knowledgeCoverage),
        fmtNum(g.scores.sourceRefAccuracy),
        fmtNum(g.scores.honestMissingAnnotation),
        fmtNum(g.scores.layoutHealth),
        fmtNum(g.scores.overall),
        `${g.scores.groundingOk.count}/${g.rows} (${fmtRate(g.scores.groundingOk.rate)})`,
        fmtNum(g.avgRounds),
      ]);
    }
    groupRows.push([
      label,
      'on - off',
      'Δ',
      fmtSignedPct(group.delta.normalSubmitRate),
      fmtSigned(group.delta.knowledgeCoverage),
      fmtSigned(group.delta.sourceRefAccuracy),
      fmtSigned(group.delta.honestMissingAnnotation),
      fmtSigned(group.delta.layoutHealth),
      fmtSigned(group.delta.overall),
      fmtSignedPct(group.delta.groundingOkRate),
      fmtSigned(group.delta.avgRounds),
    ]);
  }
  const tokenRows = [];
  for (const [key, label] of [['fixed', '固定稿'], ['generated', '生成稿'], ['total', '合计']]) {
    const group = groups[key];
    for (const mode of ['off', 'on']) {
      const g = group[mode];
      tokenRows.push([
        label,
        modeLabel[mode],
        fmtInt(g.revision.promptTokens),
        fmtInt(g.revision.completionTokens),
        fmtInt(g.revision.totalTokens),
        fmtInt(g.revision.reviewTokens),
        fmtRate(g.revision.reviewShare),
        String(g.review.reviewCalls),
      ]);
    }
    tokenRows.push([
      label,
      'on - off',
      fmtTokensSigned(group.delta.revisionPromptTokens),
      fmtTokensSigned(group.delta.revisionCompletionTokens),
      fmtTokensSigned(group.delta.revisionTotalTokens),
      fmtTokensSigned(group.delta.reviewTokens),
      '—',
      `${group.delta.reviewCalls >= 0 ? '+' : ''}${group.delta.reviewCalls}`,
    ]);
  }
  const perCaseRows = [];
  for (const category of ['fixed', 'generated']) {
    for (const caseId of CASE_ORDER) {
      for (const mode of ['off', 'on']) {
        const row = rows.find((r) => r.category === category && r.caseId === caseId && r.reviewMode === mode);
        if (!row) continue;
        const f = row.final;
        perCaseRows.push([
          categoryLabel[category],
          `${row.caseTitle}（${caseId}）`,
          modeLabel[mode],
          row.exit,
          String(row.rounds),
          fmtNum(f.knowledgeCoverage),
          fmtNum(f.sourceRefAccuracy),
          fmtNum(f.honestMissingAnnotation),
          fmtNum(f.layoutHealth),
          fmtNum(f.overall),
          f.groundingOk ? 'ok' : `false${f.groundingIssues.length ? `: ${f.groundingIssues.join(', ')}` : ''}`,
          fmtInt(row.revision.totalTokens),
          row.review.reviewCount ? `${row.review.reviewCount} 份` : '未调用',
        ]);
      }
    }
  }
  const batchRows = batchLedgers.map((l) => [
    roleLabel[l.role] ?? l.role,
    l.id,
    `${l.cases.join(', ')}`,
    `${l.byKind.draft.requests}/${l.byKind.step.requests}/${l.byKind.review.requests}`,
    String(l.rows),
    fmtInt(l.promptTokens),
    fmtInt(l.completionTokens),
    fmtInt(l.totalTokens),
    `${l.errors} / ${l.truncations}`,
    l.exits.completed ? `${l.exits.completed}/${l.rows}` : `0/${l.rows}`,
  ]);
  batchRows.push([
    '主实验合计',
    primaryBatches.map((b) => b.id).join(' + '),
    '—',
    `${ledger.primary.byKind.draft.requests}/${ledger.primary.byKind.step.requests}/${ledger.primary.byKind.review.requests}`,
    String(ledger.primary.rowCount),
    fmtInt(ledger.primary.promptTokens),
    fmtInt(ledger.primary.completionTokens),
    fmtInt(ledger.primary.totalTokens),
    `${ledger.primary.errors} / ${ledger.primary.truncations}`,
    `${groups.total.off.normalSubmit.count + groups.total.on.normalSubmit.count}/${ledger.primary.rowCount}`,
  ]);
  const extraRows = extraLedgers.map((l) => [
    l.id,
    `${l.byKind.draft.requests}/${l.byKind.step.requests}/${l.byKind.review.requests}`,
    String(l.rows),
    fmtInt(l.promptTokens),
    fmtInt(l.completionTokens),
    fmtInt(l.totalTokens),
    `${l.errors} / ${l.truncations}`,
    `${l.exits.completed ?? 0}/${l.rows}`,
  ]);
  const pairRows = pairing.pairs.map((p) => [
    categoryLabel[p.category],
    p.caseId,
    p.draftSource,
    `${p.draftHash?.slice(0, 12)}…`,
    p.sameDraft ? '一致' : '不一致',
    p.offExit,
    p.onExit,
    `${fmtNum(p.offOverall)} → ${fmtNum(p.onOverall)}`,
  ]);
  const mismatchDetails = groundingAnalysis.mismatchRows.map((m) => `${m.batchId}/${categoryLabel[m.category]}/${m.caseId}/review=${m.review}：${m.finalIssues.join(', ')}（verifyCodeGrounding.ok=${m.verifyOk}，sourceRefAccuracy=${fmtNum(m.sourceRefAccuracy)}，refBlockAccuracy=${fmtNum(m.refBlockAccuracy)}，anchorCoverage=${fmtNum(m.anchorCoverage)}）`);
  const regressionDetails = groundingAnalysis.regressions.map((r) => `${r.batchId}/${categoryLabel[r.category]}/${r.caseId}/review=${r.review}：sourceRefAccuracy ${fmtNum(r.initialSourceRefAccuracy)} → ${fmtNum(r.finalSourceRefAccuracy)}，anchorCoverage ${fmtNum(r.initialAnchorCoverage)} → ${fmtNum(r.finalAnchorCoverage)}`);
  const persistentDetails = groundingAnalysis.persistentFailures.map((r) => `${r.batchId}/${categoryLabel[r.category]}/${r.caseId}/review=${r.review}：sourceRefAccuracy=${fmtNum(r.sourceRefAccuracy)}，anchorCoverage=${fmtNum(r.anchorCoverage)}`);
  const missingAnchorDetails = groundingAnalysis.missingAnchorRows.map((m) => `${m.batchId}/${categoryLabel[m.category]}/${m.caseId}/review=${m.review}：sourceRefAccuracy=${fmtNum(m.sourceRefAccuracy)}，anchorCoverage=${fmtNum(m.anchorCoverage)}（无 groundingIssues，属于关键锚点覆盖不足）`);
  const group = groups.total;
  const lines = [];
  lines.push('# M3.1 Java 源码讲解真实模型验证与 `delegate_review` 单开关消融验收报告');
  lines.push('');
  lines.push('> 本报告由 `scripts/benchmarks/m3-java-report.mjs` 离线聚合归档 `runs.json` 生成，零网络请求；`--check` 可逐字节复现校验。');
  lines.push('');
  lines.push('## 1. 实验设置与批次');
  lines.push('');
  lines.push(`- 模型：\`deepseek-flash\`；思考模式：\`${summary.thinking}\`；真实接口请求（live Java 模式）；未修改 \`apps/\`、\`packages/\` 源码与数据库。`);
  lines.push(`- 评分器：\`scripts/benchmarks/java-cases.mjs\` 的 \`scoreJavaCase\`；4 个业务维度为关键知识覆盖、sourceRef 准确率、诚实缺失标注、物理布局健康（0–1，保留 4 位小数）。`);
  lines.push(`- 运行策略：\`${JSON.stringify(policy)}\``);
  lines.push('- 主实验批次（按运行顺序）：');
  lines.push(mdTable(
    ['角色', '批次目录', '案例', 'draft/step/review', '轨迹', '输入 Tokens', '输出 Tokens', '总 Tokens', '错误/截断', '正常提交'],
    batchRows,
  ));
  lines.push('');
  if (extraRows.length) {
    lines.push('- 额外保留批次（历史重跑，仅列入总账，不进入主实验统计）：');
    lines.push(mdTable(
      ['批次目录', 'draft/step/review', '轨迹', '输入 Tokens', '输出 Tokens', '总 Tokens', '错误/截断', '正常提交'],
      extraRows,
    ));
    lines.push('');
  }
  lines.push('### 口径说明');
  lines.push('');
  lines.push('- 正常提交：`exit === "completed"`，表示探索修版以通过校验的 `finish` 收尾；`budget_exhausted`、`needs_input` 均不计为正常提交。');
  lines.push('- 平均轮数：每条轨迹实际模型工作轮（`row.steps.length`）的算术平均值。');
  lines.push('- 审查总修版用量：`revisionPromptTokens + revisionCompletionTokens`；live 仪器已把 `delegate_review` 审查请求的 provider usage 计入 `revisionTokens`（`revisionTokensIncludesReview = true`），报告不二次相加。');
  lines.push('- 物理请求账本以 `result.calls` 为准；生成稿每个案例只发 1 次 `draft` 物理请求，由 `review=on/off` 两条轨迹共享，不按行重复计数。');
  lines.push('- 场景配对：固定稿/生成稿均包含每个案例的 `review=off` 与 `review=on`；同组内两条轨迹初稿哈希必须一致。');
  lines.push('');
  lines.push('## 2. 核心对照表：单开关 `delegate_review` off vs on');
  lines.push('');
  lines.push('### 2.1 提交率与 4 维业务指标');
  lines.push('');
  lines.push(mdTable(
    ['范围', '开关', '轨迹', '正常提交率', '关键知识覆盖', 'sourceRef 准确率', '诚实缺失标注', '物理布局健康', '平均 overall', 'groundingOk', '平均轮数'],
    groupRows,
  ));
  lines.push('');
  lines.push('### 2.2 修订 Token 与审查 Token 占比');
  lines.push('');
  lines.push(mdTable(
    ['范围', '开关', '修订输入 Tokens', '修订输出 Tokens', '修订总 Tokens', '其中审查 Tokens', '审查占比', '审查调用次数'],
    tokenRows,
  ));
  lines.push('');
  lines.push('核心观察：');
  lines.push('');
  lines.push(`- 全样本 \`review=on\` 与 \`review=off\` 的正常提交率分别为 ${fmtRate(group.on.normalSubmit.rate)} 与 ${fmtRate(group.off.normalSubmit.rate)}（差值 ${fmtSignedPct(group.delta.normalSubmitRate)}）；平均 overall 分别为 ${fmtNum(group.on.scores.overall)} 与 ${fmtNum(group.off.scores.overall)}（差值 ${fmtSigned(group.delta.overall)}）。`);
  const layoutHealthyRows = rows.filter((r) => r.final.layoutHealthy).map((r) => `${r.caseId}/review=${r.reviewMode}（${r.category === 'fixed' ? '固定稿' : '生成稿'}）`);
  lines.push(`- 四个独立业务指标中，物理布局健康平均分 on/off 为 ${fmtNum(group.on.scores.layoutHealth)} / ${fmtNum(group.off.scores.layoutHealth)}；layoutHealthy 行数 on ${group.on.scores.layoutHealthy.count}/${group.on.rows}、off ${group.off.scores.layoutHealthy.count}/${group.off.rows}（仅 ${layoutHealthyRows.join(', ') || '无'} 达到 1，其余行主要存在 thin pages）；\`hardPass\`（无溢出硬门槛）在 on/off 分别为 ${group.on.scores.hardPass.count}/${group.on.rows} 与 ${group.off.scores.hardPass.count}/${group.off.rows}。`);
  lines.push(`- \`review=on\` 8 条轨迹中 \`delegate_review\` 实际调用 ${reviewAnalysis.liveReviewCalls} 次；审查 Tokens 为 ${fmtInt(reviewAnalysis.reviewTokens)}，占修订总 Tokens 的 ${fmtRate(reviewAnalysis.reviewTokenShare)}。`);
  lines.push(`- 生成稿批次每个案例仅 1 次 draft 物理请求（共 ${pairing.generatedDrafts.physicalDraftCalls} 次），且 ${pairing.pairs.filter((p) => p.sameDraft).length}/${pairing.pairs.length} 组案例配对（固定稿 4 + 生成稿 4）的 on/off 初稿哈希一致：${pairing.allPaired ? '通过' : '未通过'}。`);
  lines.push('');
  lines.push('### 2.3 逐案例配对核验');
  lines.push('');
  lines.push(mdTable(
    ['范围', '案例', '初稿来源', '初稿哈希', 'on/off 同初稿', 'off 结果', 'on 结果', 'overall off → on'],
    pairRows,
  ));
  lines.push('');
  lines.push('### 2.4 逐稿明细（主实验 16 行）');
  lines.push('');
  lines.push(mdTable(
    ['范围', '案例', 'review', '结果', '轮数', '知识覆盖', 'sourceRef', '诚实标注', '布局健康', 'overall', 'grounding', '修订 Tokens', '审查'],
    perCaseRows,
  ));
  lines.push('');
  lines.push('## 3. 审查关注点与典型问题');
  lines.push('');
  lines.push('### 3.1 `delegate_review` 真实调用与审查质量');
  lines.push('');
  lines.push(`- 工具暴露：\`review=on\` 共 ${reviewAnalysis.onRows} 条轨迹、${reviewAnalysis.onStepCalls} 次 step 请求（work ${reviewAnalysis.onWorkSteps} + commit_only ${reviewAnalysis.onCommitOnlySteps}），其中 ${reviewAnalysis.onOfferedWorkSteps}/${reviewAnalysis.onWorkSteps} 个 work 轮请求的 \`tools\` 中包含 \`delegate_review\`，${reviewAnalysis.onCommitOnlySteps} 个 commit_only 轮按产品规则不暴露；\`review=off\` 共 ${reviewAnalysis.offStepCalls} 次 step 请求（work ${reviewAnalysis.offWorkSteps} + commit_only ${reviewAnalysis.offCommitOnlySteps}），均未暴露（${reviewAnalysis.offRowsNoneOfferedTool ? '确认' : '异常'}）。`);
  lines.push(`- 实际调用：live 批次中 \`delegate_review\` 调用 ${reviewAnalysis.liveReviewCalls} 次、审查请求 ${reviewAnalysis.reviewRequests} 次、审查回执 ${reviewAnalysis.reviews} 份、issues ${reviewAnalysis.totalIssues} 条；判决分布为空。`);
  lines.push(`- 结论：本批真实模型轨迹中没有产生任何 delegate_review 审查内容，因此“真实抓错 / 误报 / 无效返工”在 delegate_review 层面均为无样本（0 条）；live 的“审查 Token 已计入总修版用量”也未被真实 reviewer 请求触发，只有离线演练（脚本化 reviewer，usage 450/90）验证了该通路。`);
  lines.push(`- 工具调用概览：${Object.entries(toolUsage.rowsUsingTool).map(([name, count]) => `\`${name}\` ${count} 行`).join('，')}。`);
  lines.push(`- 烟雾门槛诚实说明：0 HTTP/工具 schema 错误；\`outline_source\`、\`read_source\` 已在真实轨迹中调用；\`delegate_review\` 工具已暴露且 schema 无报错，但模型未主动调用，故“真实可调”这一项未形成成功调用样本。`);
  lines.push('');
  lines.push('### 3.2 独立硬校验实际抓到的问题（非 delegate_review 触发）');
  lines.push('');
  if (mismatchDetails.length) {
    lines.push('- `verifyCodeGrounding` 真实抓到源码片段不一致：');
    for (const item of mismatchDetails) lines.push(`  - ${item}`);
    lines.push(`  - 篡改通过次数：${groundingAnalysis.tamperingPassCount}（${groundingAnalysis.tamperingPassCount === 0 ? '未发生篡改通过' : groundingAnalysis.tamperingPassRows.join(', ')}）。`);
  } else {
    lines.push('- `verifyCodeGrounding` 未检测到 `SOURCE_REF_CODE_MISMATCH`。');
  }
  if (missingAnchorDetails.length) {
    lines.push('- 源码引用有效但关键锚点覆盖不足（`groundingOk=false` 且 `groundingIssues=[]`）：');
    for (const item of missingAnchorDetails) lines.push(`  - ${item}`);
  }
  if (regressionDetails.length) {
    lines.push('- 修订后源码覆盖回退：');
    for (const item of regressionDetails) lines.push(`  - ${item}`);
  }
  if (persistentDetails.length) {
    lines.push('- 初稿即存在、修版后仍保留的覆盖缺口：');
    for (const item of persistentDetails) lines.push(`  - ${item}`);
  }
  lines.push(`- 汇总：初始 groundingOk ${groundingAnalysis.initialGroundingOkCount}/${rows.length}，最终 groundingOk ${groundingAnalysis.finalGroundingOkCount}/${rows.length}（off ${groundingAnalysis.finalGroundingOkByReview.off.count}/${groundingAnalysis.finalGroundingOkByReview.off.total}，on ${groundingAnalysis.finalGroundingOkByReview.on.count}/${groundingAnalysis.finalGroundingOkByReview.on.total}）；` +
    `最终问题码分布：${Object.keys(groundingAnalysis.issueCodes).length ? JSON.stringify(groundingAnalysis.issueCodes) : '{}'}；` +
    `其中 mismatch ${groundingAnalysis.mismatchCount} 行，关键锚点覆盖不足 ${groundingAnalysis.missingAnchorCount} 行，篡改通过 ${groundingAnalysis.tamperingPassCount} 行。`);
  lines.push('- “sourceRef 回填”核验结果：最终 deck 中未出现 `MISSING_SOURCE_REF`、`INVALID_SOURCE_REF_*` 或 `INVALID_HIGHLIGHT_LINES`；已出现的 sourceRef 问题仅为 1 行 `SOURCE_REF_CODE_MISMATCH` 与若干关键锚点覆盖不足，且均由打分/硬校验拦截（0 篡改通过）。');
  lines.push('');
  lines.push('### 3.3 典型审查对照样本（供后续复测）');
  lines.push('');
  lines.push(`- **delegate_review 未触发样本（全部 review=on）**：8/8 行均在 work 轮暴露 \`delegate_review\`（${reviewAnalysis.onOfferedSteps}/${reviewAnalysis.onWorkSteps} 个 work 轮），但 0 次调用、0 条 verdict/issues；无法评估真实抓错率、误报率或无效返工。`);
  if (mismatchDetails.length) {
    lines.push(`- **独立硬校验抓错样本**：${mismatchDetails[0]}。这是当前唯一一次真实模型产物被确定性源码校验直接抓出片段不一致的记录，但没有经过 delegate_review。`);
  }
  if (regressionDetails.length) {
    lines.push(`- **修版回退样本**：${regressionDetails[0]}。review=on 轨迹在修版后把代码块缩成类声明片段，关键锚点覆盖归零；delegate_review 未被调用，因此不是审查抓错。`);
  }
  if (persistentDetails.length) {
    lines.push(`- **初稿遗留样本**：${persistentDetails[0]}。生成稿初始即缺少部分关键锚点，on/off 都未修复；属于生成稿/修版策略问题，不是 delegate_review 结果。`);
  }
  lines.push('');
  lines.push('## 4. 真实账本（物理请求与 Token，不重复计数）');
  lines.push('');
  lines.push('### 4.1 主实验三批 + 合计');
  lines.push('');
  lines.push(mdTable(
    ['角色', '批次目录', '案例', 'draft/step/review', '轨迹', '输入 Tokens', '输出 Tokens', '总 Tokens', '错误/截断', '正常提交'],
    batchRows,
  ));
  lines.push('');
  lines.push('### 4.2 额外保留批次（首轮烟雾重跑，主统计外）');
  lines.push('');
  if (extraRows.length) {
    lines.push(mdTable(
      ['批次目录', 'draft/step/review', '轨迹', '输入 Tokens', '输出 Tokens', '总 Tokens', '错误/截断', '正常提交'],
      extraRows,
    ));
  } else {
    lines.push('无。');
  }
  lines.push('');
  lines.push('### 4.3 总账与不重复计数校验');
  lines.push('');
  lines.push(mdTable(
    ['账目', '轨迹', '物理请求', 'draft', 'step', 'review', '输入 Tokens', '输出 Tokens', '总 Tokens', '错误', '截断', '重试'],
    [
      ['主实验合计', String(ledger.primary.rowCount), String(ledger.primary.calls), String(ledger.primary.byKind.draft.requests), String(ledger.primary.byKind.step.requests), String(ledger.primary.byKind.review.requests), fmtInt(ledger.primary.promptTokens), fmtInt(ledger.primary.completionTokens), fmtInt(ledger.primary.totalTokens), String(ledger.primary.errors), String(ledger.primary.truncations), String(ledger.primary.retries)],
      ['额外保留批次合计', String(ledger.extra.rowCount), String(ledger.extra.calls), String(ledger.extra.byKind.draft.requests), String(ledger.extra.byKind.step.requests), String(ledger.extra.byKind.review.requests), fmtInt(ledger.extra.promptTokens), fmtInt(ledger.extra.completionTokens), fmtInt(ledger.extra.totalTokens), String(ledger.extra.errors), String(ledger.extra.truncations), String(ledger.extra.retries)],
      ['全部已记录批次合计', String(ledger.allRecorded.rowCount), String(ledger.allRecorded.calls), String(ledger.allRecorded.byKind.draft.requests), String(ledger.allRecorded.byKind.step.requests), String(ledger.allRecorded.byKind.review.requests), fmtInt(ledger.allRecorded.promptTokens), fmtInt(ledger.allRecorded.completionTokens), fmtInt(ledger.allRecorded.totalTokens), String(ledger.allRecorded.errors), String(ledger.allRecorded.truncations), String(ledger.allRecorded.retries)],
    ],
  ));
  lines.push('');
  lines.push(`- 主实验对账：\`revisionTokens\` 合计 ${fmtInt(ledger.primary.rowRevisionTokens.totalTokens)} = step Tokens ${fmtInt(ledger.primary.byKind.step.totalTokens)} + review Tokens ${fmtInt(ledger.primary.byKind.review.totalTokens)}；生成稿 draft Tokens ${fmtInt(ledger.primary.byKind.draft.totalTokens)} 独立于修订 Tokens，不算入 \`revisionTokens\`。总账 ${fmtInt(ledger.primary.totalTokens)} = draft ${fmtInt(ledger.primary.byKind.draft.totalTokens)} + step ${fmtInt(ledger.primary.byKind.step.totalTokens)} + review ${fmtInt(ledger.primary.byKind.review.totalTokens)}。`);
  lines.push(`- 对账结果：批次级 \`revisionTokens\` 与物理 step/review 请求逐请求求和一致：${ledger.primary.reconciliation.allMatch ? '通过' : '失败'}；总账 = draft + 修订：${ledger.primary.reconciliation.totalEqualsDraftPlusRevision ? '通过' : '失败'}。`);
  lines.push(`- 缓存命中输入 Tokens（仅备注，不扣减、不重复计入）：主实验 ${fmtInt(ledger.primary.cachedPromptTokens)}；全部已记录批次 ${fmtInt(ledger.allRecorded.cachedPromptTokens)}。推理 Tokens：${fmtInt(ledger.allRecorded.reasoningTokens)}（thinking disabled）。`);
  lines.push(`- 生成稿共享初稿：4 个案例各 1 次 draft 物理请求（共 ${pairing.generatedDrafts.physicalDraftCalls} 次；\`result.drafts\` ${pairing.generatedDrafts.draftRows} 条），不按 8 条轨迹重复计 Draft；每案例 draftHash 与 review=on/off 配对一致（${pairing.generatedDrafts.oneCallPerCase && pairing.allPaired ? '通过' : '失败'}）。`);
  lines.push(`- 异常：HTTP 错误 ${ledger.allRecorded.errors}、模型请求错误 ${ledger.allRecorded.errors}、截断（finish=length）${ledger.allRecorded.truncations}、退避重试 ${ledger.allRecorded.retries}；主实验行级错误 ${ledger.primary.rowErrors}、额外保留批次行级错误 ${ledger.extra.rowErrors}。`);
  lines.push(`- 额外保留批次说明：\`${extraBatches.map((b) => `${b.id}（${roleLabel[b.role] ?? b.role}）`).join('、') || '无'}\` 仅列入总账，避免隐藏物理请求；该首轮烟雾同样 0 错误/0 截断且未触发 \`delegate_review\`；主统计只使用 3 个主批次。`);
  lines.push('');
  lines.push('## 5. 结论：源码模式是否应默认开启 `delegate_review`');
  lines.push('');
  lines.push(`**${conclusion.headline}（\`${conclusion.decision}\`）。**`);
  lines.push('');
  for (const item of conclusion.evidence) lines.push(`- ${item}`);
  lines.push('');
  lines.push(`**建议：** ${conclusion.recommendation}`);
  lines.push('');
  lines.push('限制与说明：');
  lines.push('- 本实验样本量为固定稿 4 案例 × 2 开关（8 行）+ 生成稿 4 案例 × 2 开关（8 行），共 16 条轨迹；真实模型在同一初稿上的 on/off 结果仍受生成随机性影响。');
  lines.push('- 由于真实模型在 review=on 中一次也没有调用 delegate_review，本次 on/off 差异不能归因于审查本身；在没有引入真实审查调用之前，不能把该结果解释为“审查无用”或“审查有效”，只能判定当前证据不足以支持默认开启。');
  lines.push('- 产品侧后续如需默认开启，应先确保提示词/调用策略真实触发 delegate_review，并重新跑烟雾门槛（至少覆盖真实审查请求、审查 usage 计入 revisionTokens、审查回执与 issues 可回读），再扩大样本评估抓错率、误报率与返工成本。');
  lines.push('');
  lines.push('## 6. 离线门禁与产出文件');
  lines.push('');
  lines.push('- 实验前离线验证（手动执行）：`node scripts/benchmarks/java-cases.mjs`（4 夹具全维度 1，0 模型请求）；`node scripts/benchmarks/explore-live.mjs --java --delegate-review both --concurrency 2`（8 行/8 调用/0 errors/0 模型请求，脚本化 reviewer 覆盖 delegate_review 通路与审查 token 计入）；`corepack pnpm test`（34 test files / 422 tests passed）。');
  lines.push('- 产出文件：`验收报告.md`、`汇总.json`、`逐稿对照.html`（均位于 `evals/benchmarks/exploration/M3.1源码讲解实测/`）；本报告不包含任何 API Key。');
  lines.push('');
  return lines.join('\n');
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function renderDeck(deck) {
  if (!deck || typeof deck !== 'object') return '<p class="muted">无最终 deck。</p>';
  const parts = [];
  if (deck.cover) {
    const cover = deck.cover;
    parts.push(`<div class="deck-cover"><div class="deck-kicker">封面 · ${esc(cover.variant ?? '')}</div><strong>${esc(cover.title ?? '')}</strong>` +
      (cover.kicker ? `<p>${esc(cover.kicker)}</p>` : '') +
      (cover.lead ? `<p>${esc(cover.lead)}</p>` : '') +
      (Array.isArray(cover.points) && cover.points.length ? `<ul>${cover.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : '') +
      `</div>`);
  }
  const hidden = new Set(Array.isArray(deck.disabledBlockIds) ? deck.disabledBlockIds : []);
  parts.push(`<div class="deck-meta">theme=${esc(deck.themeId ?? '—')} · accent=${esc(deck.accentId ?? '—')} · topic=${esc(deck.topic ?? '—')} · disabled=[${esc((deck.disabledBlockIds ?? []).join(', '))}]</div>`);
  for (const block of Array.isArray(deck.blocks) ? deck.blocks : []) {
    const cls = hidden.has(block.id) ? 'deck-block disabled' : 'deck-block';
    const ref = block.sourceRef ? ` <span class="ref">${esc(block.sourceRef.file)}:${esc(block.sourceRef.startLine)}-${esc(block.sourceRef.endLine)}${block.highlightLines?.length ? ` · 高亮 ${esc(block.highlightLines.join(','))}` : ''}</span>` : '';
    parts.push(`<article class="${cls}"><div class="block-head"><span class="kind">${esc(block.kind)}</span> <span class="bid">${esc(block.id)}</span>${ref}</div>`);
    if (block.kind === 'code') {
      parts.push(`<pre><code>${esc(block.code ?? '')}</code></pre>`);
    } else if (block.kind === 'table') {
      parts.push('<table class="deck-table"><tbody>' + (block.rows ?? []).map((row, idx) => `<tr>${row.map((cell) => `<${idx === 0 ? 'th' : 'td'}>${esc(cell)}</${idx === 0 ? 'th' : 'td'}>`).join('')}</tr>`).join('') + '</tbody></table>');
    } else if (['cards', 'steps', 'flow', 'stats'].includes(block.kind)) {
      parts.push('<ol class="entries">' + (block.entries ?? []).map((entry) => `<li>${entry.label ? `<span class="label">${esc(entry.label)}</span> ` : ''}${entry.title ? `<strong>${esc(entry.title)}</strong> ` : ''}${entry.text ? esc(entry.text) : ''}${entry.value !== undefined ? `${esc(entry.value)} ${esc(entry.label ?? '')}` : ''}</li>`).join('') + '</ol>');
    } else if (block.kind === 'ul' || block.kind === 'ol') {
      parts.push(`<${block.kind}>${(block.items ?? []).map((item) => `<li>${esc(item)}</li>`).join('')}</${block.kind}>`);
    } else {
      if (block.label) parts.push(`<div class="label">${esc(block.label)}</div>`);
      if (block.text) parts.push(`<p>${esc(block.text)}</p>`);
      if (block.tone) parts.push(`<span class="muted">tone=${esc(block.tone)}</span>`);
    }
    parts.push('</article>');
  }
  parts.push(`<details class="json"><summary>查看最终 deck JSON</summary><pre>${esc(JSON.stringify(deck, null, 2))}</pre></details>`);
  return parts.join('');
}

function renderReviewBlock(row) {
  const items = [];
  if (row.review.reviewCount === 0 && row.review.requestCount === 0) {
    items.push(`<div class="callout warn">本次未调用 <code>delegate_review</code>：reviewRequests=${row.review.requestCount}，reviews=${row.review.reviewCount}，工具${row.review.offeredTool ? '已暴露' : '未暴露'}（工作轮暴露 ${row.review.offeredSteps}/${row.review.stepCalls}）。</div>`);
  }
  for (const request of row.review.requests) {
    items.push(`<div class="review-item"><strong>审查请求</strong>：roles=${esc((request.roles ?? []).join('+'))}，messageCount=${esc(request.messageCount)}，toolsOffered=${esc(request.toolsOffered === null ? 'null' : JSON.stringify(request.toolsOffered))}，jsonMode=${esc(request.jsonMode)}，model=${esc(request.model)}，temperature=${esc(request.temperature)}，includedMainHistory=${esc(request.includedMainHistory)}</div>`);
  }
  for (const review of row.review.reviews) {
    items.push(`<div class="review-item"><strong>verdict=${esc(review.verdict)}</strong> · issues=${esc(review.issueCount ?? review.issues?.length ?? 0)} · model=${esc(review.model)} · ${esc(review.summary ?? '')}<br><span class="muted">canvasVersion=${esc(review.canvasVersion)} · checkedAtCanvasVersion=${esc(review.checkedAtCanvasVersion)} · sourceVersion=${esc(review.sourceVersion)} · focus=${esc(review.focus ?? '—')}</span>`);
    for (const issue of review.issues ?? []) {
      items.push(`<div class="issue"><span class="sev">${esc(issue.severity)}</span> <span class="cat">${esc(issue.category)}</span> · page=${esc(issue.pageIndex)} · block=${esc(issue.blockId)} · lines=${esc((issue.sourceLines ?? []).join(','))}<br>claim: ${esc(issue.claim)}<br>evidence: ${esc(issue.evidence)}<br>suggestion: ${esc(issue.suggestion)}</div>`);
    }
  }
  const grounding = row.grounding;
  items.push(`<div class="callout ${grounding.verifyOk ? 'ok' : 'bad'}"><strong>verifyCodeGrounding.ok = ${esc(grounding.verifyOk)}</strong> · issues=${esc(grounding.verifyIssues.length ? JSON.stringify(grounding.verifyIssues) : '[]')} · refBlockAccuracy=${fmtNum(grounding.refBlockAccuracy)} · anchorCoverage=${fmtNum(grounding.anchorCoverage)}</div>`);
  return items.join('');
}

function renderToolsBlock(row) {
  const rows = row.toolsByStep.map((step) => {
    const tools = step.tools.length
      ? step.tools.map((t) => {
        const extra = [t.page !== undefined ? `page=${typeof t.page === 'object' ? JSON.stringify(t.page) : t.page}` : '', t.action ? `action=${t.action}` : '', t.blockId ? `block=${t.blockId}` : '', t.afterLines !== undefined ? `after=${t.afterLines}` : ''].filter(Boolean).join(' ');
        return `<span class="tool${t.invalid ? ' invalid' : ''}">${esc(t.name)}${t.invalid ? ' (invalid)' : ''}${extra ? ` <small>${esc(extra)}</small>` : ''}</span>`;
      }).join(' ')
      : '<span class="muted">（无工具调用）</span>';
    return `<tr><td>${step.round}</td><td>${esc(step.phase)}</td><td>${esc(step.finishReason)}</td><td>${tools}</td><td>${step.usage ? `${esc(step.usage.promptTokens ?? '')}/${esc(step.usage.completionTokens ?? '')}` : '—'}</td><td>${step.ms !== null ? `${esc(step.ms)} ms` : '—'}${step.rejectedFinish ? ' · rejectedFinish' : ''}</td></tr>`;
  }).join('');
  return `<table class="mini"><thead><tr><th>#</th><th>phase</th><th>finish</th><th>工具</th><th>prompt/out</th><th>耗时</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderScoresBlock(row) {
  const i = row.initial;
  const f = row.final;
  const knowledgeRows = Object.entries(f.knowledge ?? {}).map(([id, ok]) => `<span class="tag ${ok ? 'ok' : 'bad'}">${esc(id)}=${ok ? '✓' : '✗'}</span>`).join(' ');
  const layoutPages = (row.layout.layoutPages ?? []).map((page) => `<span class="tag">${esc(page.blocks.join(' + '))} <small>fill=${esc(page.fill)}</small></span>`).join(' ');
  const domLines = (row.layout.domCodeLines ?? []).map((item) => `${esc(item.blockId)}: ${esc(item.count)} 行 [${esc(item.lineNumbers.join(','))}]`).join('；');
  return `<div class="score-grid">
    <div><h4>终稿四维与硬校验</h4>
      <table class="mini"><thead><tr><th>指标</th><th>初稿</th><th>终稿</th></tr></thead><tbody>
        <tr><td>关键知识覆盖</td><td>${fmtNum(i.knowledgeCoverage)}</td><td>${fmtNum(f.knowledgeCoverage)}</td></tr>
        <tr><td>sourceRef 准确率</td><td>${fmtNum(i.sourceRefAccuracy)}</td><td>${fmtNum(f.sourceRefAccuracy)}</td></tr>
        <tr><td>诚实缺失标注</td><td>${fmtNum(i.honestMissingAnnotation)}</td><td>${fmtNum(f.honestMissingAnnotation)}</td></tr>
        <tr><td>物理布局健康</td><td>${fmtNum(i.layoutHealth)}</td><td>${fmtNum(f.layoutHealth)}</td></tr>
        <tr><td>overall</td><td>${fmtNum(i.overall)}</td><td>${fmtNum(f.overall)}</td></tr>
        <tr><td>groundingOk</td><td>${i.groundingOk ? 'true' : 'false'}</td><td>${f.groundingOk ? 'true' : 'false'}</td></tr>
        <tr><td>keyFact / hardPass</td><td>${i.keyFact ? '✓' : '✗'} / ${i.hardPass ? '✓' : '✗'}</td><td>${f.keyFact ? '✓' : '✗'} / ${f.hardPass ? '✓' : '✗'}</td></tr>
      </tbody></table>
      <p class="muted">知识判定：${knowledgeRows || '—'}</p>
      <p class="muted">refBlockAccuracy=${fmtNum(f.refBlockAccuracy)} · anchorCoverage=${fmtNum(f.anchorCoverage)} · honesty=${fmtNum(f.honestyMatched)}/${fmtNum(f.honestyRequired)} · forbiddenClaims=${esc(JSON.stringify(f.forbiddenClaims))}</p>
    </div>
    <div><h4>排版与代码行</h4>
      <p>cards=${esc(row.layout.cards)} · thinPages=${esc(JSON.stringify(row.layout.thinPages))} · overflowPages=${esc(JSON.stringify(row.layout.overflowPages))} · layoutHealthy=${row.layout.layoutHealthy} · hardPass=${row.layout.hardPass}</p>
      <p>fills=${esc(JSON.stringify(row.layout.fills))}</p>
      <p class="muted">分页：${layoutPages || '—'}</p>
      <p class="muted">DOM 代码行：${esc(domLines || '—')}</p>
      <p class="muted">修订用量：prompt=${fmtInt(row.revision.promptTokens)} / completion=${fmtInt(row.revision.completionTokens)} / total=${fmtInt(row.revision.totalTokens)} · includesReview=${row.revision.includesReview} · usageIncomplete=${row.revision.usageIncomplete}</p>
    </div>
  </div>`;
}

function renderHtml(summary, rows) {
  const { ledger, groups, reviewAnalysis, groundingAnalysis, conclusion, primaryBatches } = summary;
  const filterButtons = (groupName, options) => options.map(([value, label]) =>
    `<button type="button" class="filter-btn${value === 'all' ? ' active' : ''}" data-filter="${groupName}" data-value="${value}">${esc(label)}</button>`).join('');
  const bodyRows = rows.map((row) => {
    const detailId = `detail-${row.category}-${row.caseId}-${row.reviewMode}`;
    const f = row.final;
    const exitClass = row.exit === 'completed' ? 'ok' : 'warn';
    return `<tr class="run-row" data-category="${esc(row.category)}" data-review="${esc(row.reviewMode)}" data-case="${esc(row.caseId)}" data-detail="${detailId}">
      <td><span class="badge ${row.category}">${esc(row.category === 'fixed' ? '固定稿' : '生成稿')}</span></td>
      <td>${esc(row.caseTitle)}<br><small class="muted">${esc(row.caseId)}</small></td>
      <td><span class="badge review-${esc(row.reviewMode)}">${esc(row.reviewMode)}</span></td>
      <td><span class="badge ${exitClass}">${esc(row.exit)}</span><br><small class="muted">${esc(row.batchId)}</small></td>
      <td>${esc(row.rounds)}</td>
      <td>${fmtNum(f.knowledgeCoverage)}</td>
      <td>${fmtNum(f.sourceRefAccuracy)}</td>
      <td>${fmtNum(f.honestMissingAnnotation)}</td>
      <td>${fmtNum(f.layoutHealth)}</td>
      <td><strong>${fmtNum(f.overall)}</strong><br><small class="muted">${fmtNum(row.initial.overall)} → ${fmtNum(f.overall)}</small></td>
      <td><span class="badge ${f.groundingOk ? 'ok' : 'bad'}">${f.groundingOk ? 'ok' : 'false'}</span>${f.groundingIssues.length ? `<br><small class="muted">${esc(f.groundingIssues.join(', '))}</small>` : ''}</td>
      <td>${fmtInt(row.revision.totalTokens)}<br><small class="muted">review ${fmtInt(row.apiUsage?.review?.totalTokens ?? 0)}</small></td>
      <td><button type="button" class="toggle-btn" aria-expanded="false" aria-controls="${detailId}">展开</button></td>
    </tr>
    <tr class="detail-row" id="${detailId}" hidden><td colspan="13">
      <div class="detail-grid">
        <section><h3>4 维打分与排版</h3>${renderScoresBlock(row)}</section>
        <section><h3>实际工具序列</h3><div class="muted">review=${row.reviewMode} · delegate_review 工具暴露=${row.review.offeredTool ? '是' : '否'}（${row.review.offeredSteps}/${row.review.stepCalls} 工作轮）· 实际调用=${row.review.reviewCount} · draftHash=${esc((row.draftHash ?? '').slice(0, 16))}… · draftSource=${esc(row.draftSource)}</div>${renderToolsBlock(row)}<p class="muted">工具扁平序列：${esc(row.toolSequence.join(' → ') || '—')}</p></section>
        <section><h3>审查 issues 与独立硬校验</h3>${renderReviewBlock(row)}</section>
        <section><h3>最终 deck</h3>${renderDeck(row.rawDeck)}</section>
      </div>
    </td></tr>`;
  }).join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>M3.1 Java 源码讲解逐稿对照</title>
<style>
:root { color-scheme: light; --bg:#f5f7fa; --card:#fff; --text:#172033; --muted:#64748b; --line:#dbe3ee; --accent:#2563eb; --ok:#15803d; --ok-bg:#dcfce7; --bad:#b91c1c; --bad-bg:#fee2e2; --warn:#a16207; --warn-bg:#fef3c7; }
* { box-sizing: border-box; }
body { margin:0; padding:24px 28px 48px; background:var(--bg); color:var(--text); font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; font-size:14px; line-height:1.55; }
h1 { font-size:24px; margin:0 0 6px; }
h2 { font-size:18px; margin:24px 0 10px; }
h3 { font-size:15px; margin:0 0 10px; }
h4 { font-size:13px; margin:0 0 8px; color:var(--muted); }
small, .muted { color:var(--muted); }
.lede { color:var(--muted); margin:0 0 18px; }
.stats { display:flex; flex-wrap:wrap; gap:10px; margin:0 0 18px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px 14px; min-width:150px; }
.stat b { display:block; font-size:18px; }
.stat span { color:var(--muted); font-size:12px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px 18px; margin-bottom:16px; }
.filters { display:flex; flex-wrap:wrap; gap:10px 18px; align-items:center; margin-bottom:12px; }
.filter-group { display:flex; flex-wrap:wrap; gap:6px; align-items:center; }
.filter-group > span { color:var(--muted); font-size:12px; margin-right:2px; }
.filter-btn, .toggle-btn { border:1px solid var(--line); background:#fff; color:var(--text); border-radius:7px; padding:5px 10px; cursor:pointer; font:inherit; font-size:12px; }
.filter-btn.active { background:var(--accent); border-color:var(--accent); color:#fff; }
.filter-btn:hover, .toggle-btn:hover { border-color:var(--accent); }
.table-wrap { overflow-x:auto; }
table { border-collapse:collapse; width:100%; }
th, td { border-bottom:1px solid var(--line); padding:8px 8px; vertical-align:top; text-align:left; }
th { background:#eef2f7; font-size:12px; color:#334155; position:sticky; top:0; z-index:1; white-space:nowrap; }
.run-row:hover { background:#f8fbff; }
.badge { display:inline-block; border-radius:999px; padding:1px 7px; font-size:11px; font-weight:600; background:#e2e8f0; color:#334155; white-space:nowrap; }
.badge.fixed { background:#dbeafe; color:#1d4ed8; }
.badge.generated { background:#ede9fe; color:#6d28d9; }
.badge.review-on { background:#dcfce7; color:#166534; }
.badge.review-off { background:#f1f5f9; color:#475569; }
.badge.ok { background:var(--ok-bg); color:var(--ok); }
.badge.warn { background:var(--warn-bg); color:var(--warn); }
.badge.bad { background:var(--bad-bg); color:var(--bad); }
.detail-row > td { background:#f8fafc; padding:0; border-bottom:2px solid var(--line); }
.detail-grid { display:grid; grid-template-columns: 1fr 1fr; gap:16px; padding:16px 18px 20px; }
.detail-grid section { min-width:0; }
.detail-grid section:last-child { grid-column: 1 / -1; }
.score-grid { display:grid; grid-template-columns: 1fr 1fr; gap:14px; }
.mini { font-size:12px; width:100%; }
.mini th, .mini td { border-bottom:1px solid var(--line); padding:5px 6px; }
.mini th { position:static; background:#eef2f7; }
.tag { display:inline-block; background:#eef2f7; border-radius:5px; padding:2px 6px; margin:2px 2px 2px 0; font-size:11px; }
.tag.ok { background:var(--ok-bg); color:var(--ok); }
.tag.bad { background:var(--bad-bg); color:var(--bad); }
.tool { display:inline-block; background:#eef2f7; border-radius:5px; padding:2px 6px; margin:2px 0; font-size:11px; }
.tool.invalid { background:var(--bad-bg); color:var(--bad); }
.callout { border-radius:8px; padding:8px 10px; margin:8px 0; font-size:12px; }
.callout.warn { background:var(--warn-bg); color:#713f12; }
.callout.ok { background:var(--ok-bg); color:#14532d; }
.callout.bad { background:var(--bad-bg); color:#7f1d1d; }
.review-item, .issue { border-left:3px solid var(--line); padding:6px 10px; margin:8px 0; background:#fff; border-radius:0 8px 8px 0; font-size:12px; }
.issue { border-left-color:var(--bad); }
.sev { font-weight:700; color:var(--bad); }
.cat { color:var(--muted); }
.deck-cover { background:#172033; color:#fff; border-radius:10px; padding:12px 14px; margin-bottom:10px; }
.deck-cover strong { display:block; font-size:17px; white-space:pre-line; margin:4px 0; }
.deck-cover p { margin:4px 0; font-size:12px; color:#cbd5e1; }
.deck-cover ul { margin:6px 0 0 18px; padding:0; font-size:12px; color:#e2e8f0; }
.deck-meta { color:var(--muted); font-size:12px; margin-bottom:10px; }
.deck-block { background:#fff; border:1px solid var(--line); border-radius:8px; padding:10px 12px; margin-bottom:8px; }
.deck-block.disabled { opacity:.5; text-decoration:line-through; }
.block-head { font-size:11px; color:var(--muted); margin-bottom:5px; }
.kind { font-weight:700; color:var(--accent); }
.bid { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
.ref { margin-left:8px; color:var(--ok); }
.deck-block p { margin:4px 0; white-space:pre-line; }
.deck-block pre { background:#0f172a; color:#e2e8f0; border-radius:7px; padding:10px 12px; overflow-x:auto; font-size:12px; line-height:1.5; }
.deck-table th, .deck-table td { border:1px solid var(--line); padding:4px 7px; font-size:12px; }
.entries { margin:4px 0 0 18px; padding:0; font-size:12px; }
.entries li { margin:3px 0; }
.label { font-weight:600; color:var(--accent); }
details.json { margin-top:10px; font-size:12px; }
details.json pre { max-height:420px; overflow:auto; background:#0f172a; color:#e2e8f0; padding:10px; border-radius:7px; }
.noscript { background:var(--warn-bg); padding:10px; border-radius:8px; margin-bottom:12px; }
@media (max-width: 1100px) { .detail-grid, .score-grid { grid-template-columns: 1fr; } .detail-grid section:last-child { grid-column:auto; } }
@media (max-width: 700px) { body { padding:14px; } th, td { padding:6px; } }
</style>
</head>
<body>
<h1>M3.1 Java 源码讲解逐稿对照</h1>
<p class="lede">模型 deepseek-flash · thinking disabled · 每条轨迹行内可展开查看 4 维打分、实际工具序列、审查 issues 与最终 deck。本页由离线脚本从归档 <code>runs.json</code> 生成，不含 API Key。</p>
<div class="stats">
  <div class="stat"><b>${summary.rows.length}</b><span>主实验轨迹（固定 8 + 生成 8）</span></div>
  <div class="stat"><b>${ledger.primary.calls}</b><span>物理请求（draft ${ledger.primary.byKind.draft.requests} / step ${ledger.primary.byKind.step.requests} / review ${ledger.primary.byKind.review.requests}）</span></div>
  <div class="stat"><b>${fmtInt(ledger.primary.totalTokens)}</b><span>主实验总 Tokens（输入 ${fmtInt(ledger.primary.promptTokens)} / 输出 ${fmtInt(ledger.primary.completionTokens)}）</span></div>
  <div class="stat"><b>${reviewAnalysis.liveReviewCalls}</b><span>delegate_review 实际调用（review=on work 轮暴露 ${reviewAnalysis.onOfferedWorkSteps}/${reviewAnalysis.onWorkSteps}）</span></div>
  <div class="stat"><b>${groundingAnalysis.finalGroundingOkCount}/${summary.rows.length}</b><span>终稿 groundingOk（篡改通过 ${groundingAnalysis.tamperingPassCount}）</span></div>
  <div class="stat"><b>${fmtRate(groups.total.on.normalSubmit.rate)} / ${fmtRate(groups.total.off.normalSubmit.rate)}</b><span>正常提交率 on / off</span></div>
</div>
<div class="card">
  <div class="filters" role="group" aria-label="逐稿筛选">
    <div class="filter-group"><span>稿件来源</span>${filterButtons('category', [['all', '全部'], ['fixed', '固定稿'], ['generated', '生成稿']])}</div>
    <div class="filter-group"><span>review</span>${filterButtons('review', [['all', '全部'], ['off', 'off'], ['on', 'on']])}</div>
    <div class="filter-group"><span>当前显示：<b id="visible-count">${rows.length}</b> 条</span></div>
  </div>
  <noscript><div class="noscript">当前环境未启用 JavaScript：筛选与行内展开不可用，但所有轨迹行与详情内容仍在页面中。</div></noscript>
  <div class="table-wrap">
    <table id="runs-table">
      <thead><tr>
        <th>来源</th><th>案例</th><th>review</th><th>结果 / 批次</th><th>轮数</th>
        <th>知识覆盖</th><th>sourceRef</th><th>诚实标注</th><th>布局健康</th><th>overall（初→终）</th>
        <th>grounding</th><th>修订 Tokens</th><th>详情</th>
      </tr></thead>
      <tbody>${bodyRows}</tbody>
    </table>
  </div>
</div>
<div class="card">
  <h2>当前结论</h2>
  <p><strong>${esc(conclusion.headline)}（${esc(conclusion.decision)}）</strong></p>
  <ul>${conclusion.evidence.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>
  <p class="muted">${esc(conclusion.recommendation)}</p>
  <p class="muted">批次：${primaryBatches.map((b) => `${esc(b.id)}（${esc(b.role)}）`).join('；')}</p>
</div>
<script>
(function () {
  var filters = { category: 'all', review: 'all' };
  var rows = Array.prototype.slice.call(document.querySelectorAll('#runs-table tr.run-row'));
  function applyFilters() {
    var shown = 0;
    rows.forEach(function (row) {
      var match = (filters.category === 'all' || row.dataset.category === filters.category) &&
        (filters.review === 'all' || row.dataset.review === filters.review);
      row.hidden = !match;
      var detail = document.getElementById(row.dataset.detail);
      if (detail) {
        if (!match) detail.hidden = true;
        else detail.hidden = row.dataset.open !== '1';
      }
      if (match) shown++;
    });
    document.getElementById('visible-count').textContent = String(shown);
  }
  Array.prototype.forEach.call(document.querySelectorAll('.filter-btn'), function (btn) {
    btn.addEventListener('click', function () {
      var group = btn.dataset.filter;
      filters[group] = btn.dataset.value;
      Array.prototype.forEach.call(document.querySelectorAll('.filter-btn[data-filter="' + group + '"]'), function (other) {
        other.classList.toggle('active', other === btn);
      });
      applyFilters();
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('.toggle-btn'), function (btn) {
    btn.addEventListener('click', function () {
      var row = btn.closest('tr.run-row');
      var detail = document.getElementById(btn.getAttribute('aria-controls'));
      if (!row || !detail) return;
      var open = row.dataset.open !== '1';
      row.dataset.open = open ? '1' : '0';
      detail.hidden = !open;
      btn.textContent = open ? '收起' : '展开';
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  });
  applyFilters();
})();
</script>
</body>
</html>
`;
}

function parseCli(argv = process.argv.slice(2)) {
  const opts = { check: false, runs: [], outDir: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') { opts.check = true; continue; }
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[i + 1];
    if (['--runs', '--run', '--run-id', '--batches', '--batch'].includes(name)) {
      if (!value || value.startsWith('--')) throw new Error(`${name} 需要批次 ID 列表`);
      if (eq < 0) i++;
      for (const id of value.split(',').map((item) => item.trim()).filter(Boolean)) {
        if (!opts.runs.includes(id)) opts.runs.push(id);
      }
      continue;
    }
    if (['--out-dir', '--out', '--output-dir', '--output'].includes(name)) {
      if (!value || value.startsWith('--')) throw new Error(`${name} 需要输出目录`);
      if (eq < 0) i++;
      opts.outDir = path.isAbsolute(value) ? value : path.resolve(ROOT, value);
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/benchmarks/m3-java-report.mjs [--check] [--runs <runId[,runId]>] [--out-dir <dir>]');
      process.exit(0);
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    if (arg.trim() && !opts.runs.includes(arg.trim())) opts.runs.push(arg.trim());
  }
  return opts;
}

function resolveOutDir(outDir, fallback) {
  if (!outDir) return fallback;
  return path.isAbsolute(outDir) ? outDir : path.resolve(ROOT, outDir);
}

function loadSelectedBatches(ids) {
  return ids.map((id) => {
    const directDir = path.resolve(id);
    const file = id.endsWith('.json') ? directDir
      : fs.existsSync(path.join(EXPLORATION_DIR, id, 'runs.json')) ? path.join(EXPLORATION_DIR, id, 'runs.json')
        : fs.existsSync(path.join(directDir, 'runs.json')) ? path.join(directDir, 'runs.json')
          : path.join(EXPLORATION_DIR, id, 'runs.json');
    if (!fs.existsSync(file)) throw new Error(`找不到指定批次：${id}`);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data.live || !data.java || !Array.isArray(data.rows) || !data.rows.length) {
      throw new Error(`批次不是有效 Java live 批次：${id}`);
    }
    const dirId = file.endsWith('runs.json') ? path.basename(path.dirname(file)) : id;
    return { id: dirId, data, started: data.started, finished: data.finished };
  });
}

function normalizeAutoRow(batch, raw, calls) {
  const rowCalls = calls.filter((call) => call.rowRef === raw.rowRef);
  const stepCalls = rowCalls.filter((call) => call.kind === 'step');
  const reviewCalls = rowCalls.filter((call) => call.kind === 'review');
  const reviews = raw.reviews ?? [];
  const reviewRequests = raw.reviewRequests ?? [];
  const final = checksSnapshot(raw.final?.checks ?? {});
  const initial = checksSnapshot(raw.initial?.checks ?? {});
  const auto = raw.autoReview ?? {};
  const triggers = auto.triggers ?? raw.autoReviewTriggers ?? [];
  const skippedReasons = auto.skippedReasons ?? raw.autoReviewSkippedReasons ?? [];
  const unhandledIssues = auto.unhandledIssues ?? raw.autoReviewUnhandledIssues ?? [];
  const manualReviewCalls = raw.manualReviewCalls ??
    (raw.steps ?? []).flatMap((step) => step.tools ?? []).filter((tool) => tool.name === 'delegate_review').length;
  const steps = raw.steps ?? [];
  const toolSequence = steps.flatMap((step) => (step.tools ?? []).map((tool) => tool.name));
  return {
    batchId: batch.id,
    category: raw.arm?.startsWith('generated-') ? 'generated' : 'fixed',
    caseId: raw.id,
    caseTitle: CASE_TITLE[raw.id] ?? raw.id,
    caseHeading: CASE_HEADING[raw.id] ?? '',
    arm: raw.arm,
    autoReviewMode: raw.autoReviewGate ? 'on' : 'off',
    autoReviewGate: !!raw.autoReviewGate,
    delegateReview: !!raw.delegateReview,
    draftSource: raw.draftSource ?? (raw.arm?.startsWith('generated-') ? 'generated' : 'fixed'),
    draftFrozen: !!raw.draftFrozen,
    draftRun: raw.draftRun ?? null,
    draftHash: raw.draftHash ?? null,
    draftKey: raw.draftKey ?? null,
    exit: raw.exit ?? null,
    normalSubmit: raw.exit === 'completed',
    note: raw.note ?? null,
    error: raw.error ?? null,
    rounds: steps.length,
    stepCalls: stepCalls.length,
    workSteps: steps.filter((step) => step.stepPhase === 'work').length,
    commitOnlySteps: steps.filter((step) => step.stepPhase === 'commit_only').length,
    toolsByStep: steps.map((step, index) => ({
      round: index + 1,
      phase: step.stepPhase ?? null,
      finishReason: step.finishReason ?? null,
      tools: (step.tools ?? []).map((tool) => ({ name: tool.name, invalid: !!tool.invalid })),
      chars: step.chars ?? null,
      ms: step.ms ?? null,
      usage: step.usage ?? null,
      rejectedFinish: !!step.rejectedFinish,
    })),
    toolSequence,
    decisions: raw.decisions ?? [],
    initial,
    final,
    layout: {
      layoutHealthy: final.layoutHealthy,
      hardPass: final.hardPass,
      cards: final.cards,
      overflowPages: final.overflowPages,
      thinPages: final.thinPages,
      fills: raw.final?.fills ?? [],
      layoutPages: raw.layoutPages ?? [],
      domCodeLines: raw.domCodeLines ?? [],
    },
    revision: {
      promptTokens: num(raw.revisionPromptTokens),
      completionTokens: num(raw.revisionCompletionTokens),
      totalTokens: num(raw.revisionTokens),
      usageIncomplete: !!raw.revisionUsageIncomplete,
      includesReview: raw.revisionTokensIncludesReview === true,
    },
    review: {
      manualReviewCalls,
      rowsWithManualReview: manualReviewCalls > 0 ? 1 : 0,
      offeredTool: raw.stepRequests?.some((step) => step.hasDelegateReview) ?? false,
      offeredSteps: raw.stepRequests?.filter((step) => step.hasDelegateReview).length ?? 0,
      stepRequests: raw.stepRequests ?? [],
      requests: reviewRequests,
      reviews,
      requestCount: reviewRequests.length,
      reviewCount: reviews.length,
      calls: reviewCalls.length,
      issueCount: sum(reviews, (review) => review.issueCount ?? review.issues?.length ?? 0),
      triggers,
      triggerCounts: {
        A: triggers.filter((item) => item.trigger === 'A').length,
        B: triggers.filter((item) => item.trigger === 'B').length,
      },
      skippedReasons,
      unhandledIssues,
      triggerOutcomes: countMap(triggers.map((item) => `${item.trigger}:${item.outcome}`)),
    },
    grounding: {
      verifyOk: raw.verifyCodeGrounding?.ok ?? final.groundingOk,
      verifyIssues: raw.verifyCodeGrounding?.issues ?? final.groundingIssues ?? [],
      finalOk: final.groundingOk,
      finalIssues: final.groundingIssues,
      refBlockAccuracy: final.refBlockAccuracy,
      anchorCoverage: final.anchorCoverage,
    },
    apiUsage: raw.apiUsage ?? null,
  };
}

function aggregateAutoRows(rows) {
  const n = rows.length;
  const rate = (predicate) => {
    const count = rows.filter(predicate).length;
    return { count, total: n, rate: round4(n ? count / n : 0) };
  };
  const triggers = rows.flatMap((row) => row.review.triggers);
  const skipped = countMap(rows.flatMap((row) => row.review.skippedReasons));
  const revisionTotal = sum(rows, (row) => row.revision.totalTokens);
  const reviewTokens = sum(rows, (row) => row.apiUsage?.review?.totalTokens ?? row.revision.reviewTokens ?? 0);
  const workSteps = sum(rows, (row) => row.workSteps);
  return {
    rows: n,
    normalSubmit: rate((row) => row.normalSubmit),
    exits: countMap(rows.map((row) => row.exit)),
    scores: {
      knowledgeCoverage: avg(rows, (row) => row.final.knowledgeCoverage),
      sourceRefAccuracy: avg(rows, (row) => row.final.sourceRefAccuracy),
      honestMissingAnnotation: avg(rows, (row) => row.final.honestMissingAnnotation),
      layoutHealth: avg(rows, (row) => row.final.layoutHealth),
      overall: avg(rows, (row) => row.final.overall),
      groundingOk: rate((row) => row.final.groundingOk),
      keyFact: rate((row) => row.final.keyFact),
      layoutHealthy: rate((row) => row.final.layoutHealthy),
      hardPass: rate((row) => row.final.hardPass),
    },
    rounds: { total: sum(rows, (row) => row.rounds), workSteps, avgRounds: avg(rows, (row) => row.rounds) },
    revision: {
      promptTokens: sum(rows, (row) => row.revision.promptTokens),
      completionTokens: sum(rows, (row) => row.revision.completionTokens),
      totalTokens: revisionTotal,
      avgTotalTokens: n ? round4(revisionTotal / n) : 0,
      reviewTokens,
      reviewShare: revisionTotal ? round4(reviewTokens / revisionTotal) : 0,
      reviewIncludedInRevision: rows.every((row) => row.revision.includesReview),
    },
    autoReview: {
      manualReviewCalls: sum(rows, (row) => row.review.manualReviewCalls),
      rowsWithManualReview: rows.filter((row) => row.review.manualReviewCalls > 0).length,
      manualCallRatePerRow: round4(n && sum(rows, (row) => row.review.manualReviewCalls) / n || 0),
      manualCallRatePerWorkStep: round4(workSteps ? sum(rows, (row) => row.review.manualReviewCalls) / workSteps : 0),
      rowsWithOfferedTool: rows.filter((row) => row.review.offeredTool).length,
      rowsWithAutoReview: rows.filter((row) => row.review.triggers.length > 0).length,
      autoReviewCoverage: round4(n ? rows.filter((row) => row.review.triggers.length > 0).length / n : 0),
      triggerA: sum(rows, (row) => row.review.triggerCounts.A),
      triggerB: sum(rows, (row) => row.review.triggerCounts.B),
      triggerOutcomes: countMap(triggers.map((item) => `${item.trigger}:${item.outcome}`)),
      skippedReasons: skipped,
      rowsWithSkippedBudget: rows.filter((row) => row.review.skippedReasons.length > 0).length,
      rowsWithReviewRequests: rows.filter((row) => row.review.requestCount > 0).length,
      requestCount: sum(rows, (row) => row.review.requestCount),
      reviewCount: sum(rows, (row) => row.review.reviewCount),
      liveReviewCalls: sum(rows, (row) => row.review.calls),
      issueCount: sum(rows, (row) => row.review.issueCount),
      verdicts: countMap(rows.flatMap((row) => row.review.reviews.map((review) => review.verdict))),
      severities: countMap(rows.flatMap((row) => row.review.reviews.flatMap((review) => (review.issues ?? []).map((issue) => issue.severity)))),
      unhandledIssueCount: sum(rows, (row) => row.review.unhandledIssues.length),
    },
    thinPages: {
      rowsWithThin: rows.filter((row) => row.final.thinPages.length > 0).length,
      avgThinPages: avg(rows, (row) => row.final.thinPages.length),
    },
  };
}

function deltaAutoAggregate(on, off) {
  return {
    normalSubmitRate: round4(on.normalSubmit.rate - off.normalSubmit.rate),
    knowledgeCoverage: round4(on.scores.knowledgeCoverage - off.scores.knowledgeCoverage),
    sourceRefAccuracy: round4(on.scores.sourceRefAccuracy - off.scores.sourceRefAccuracy),
    honestMissingAnnotation: round4(on.scores.honestMissingAnnotation - off.scores.honestMissingAnnotation),
    layoutHealth: round4(on.scores.layoutHealth - off.scores.layoutHealth),
    overall: round4(on.scores.overall - off.scores.overall),
    groundingOkRate: round4(on.scores.groundingOk.rate - off.scores.groundingOk.rate),
    avgRounds: round4(on.rounds.avgRounds - off.rounds.avgRounds),
    revisionTotalTokens: on.revision.totalTokens - off.revision.totalTokens,
    revisionPromptTokens: on.revision.promptTokens - off.revision.promptTokens,
    revisionCompletionTokens: on.revision.completionTokens - off.revision.completionTokens,
    reviewTokens: on.revision.reviewTokens - off.revision.reviewTokens,
    manualReviewCalls: on.autoReview.manualReviewCalls - off.autoReview.manualReviewCalls,
    autoReviewTriggered: on.autoReview.rowsWithAutoReview - off.autoReview.rowsWithAutoReview,
    triggerA: on.autoReview.triggerA - off.autoReview.triggerA,
    triggerB: on.autoReview.triggerB - off.autoReview.triggerB,
  };
}

function buildAutoReport(batches) {
  const allCalls = batches.flatMap((batch) => batch.data.calls ?? []);
  const rows = [];
  const issues = [];
  const freezeChecks = [];
  let draftCalls = 0;
  for (const batch of batches) {
    const data = batch.data;
    const calls = Array.isArray(data.calls) ? data.calls : [];
    const expected = (data.arms?.length ?? 1) * (data.cases?.length ?? 0) * (data.models?.length ?? 1) *
      (data.delegateReviewModes?.length ?? 1) * (data.autoReviewGateModes?.length ?? 1);
    if (data.rows.length !== expected) {
      issues.push(`批次 ${batch.id} 行数不符：${data.rows.length} != ${expected}`);
    }
    const batchDraftCalls = calls.filter((call) => call.kind === 'draft');
    draftCalls += batchDraftCalls.length;
    const generatedRows = data.rows.filter((row) => (row.arm ?? '').startsWith('generated-'));
    const frozenBatch = data.draftRun !== undefined || generatedRows.some((row) => row.draftFrozen === true);
    if (frozenBatch) {
      if (data.draftRun === undefined) issues.push(`批次 ${batch.id} 缺少 draftRun`);
      if (batchDraftCalls.length) issues.push(`冻结初稿批次 ${batch.id} 仍有 ${batchDraftCalls.length} 次 draft 请求`);
      let sourceHashes = null;
      if (data.draftRun) {
        const sourceFile = path.join(EXPLORATION_DIR, data.draftRun, 'runs.json');
        if (fs.existsSync(sourceFile)) {
          const prior = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
          sourceHashes = new Map((prior.drafts ?? []).map((draft) => [draft.id, draft.hash]));
        } else {
          issues.push(`找不到冻结初稿源批次：${data.draftRun}`);
        }
      }
      for (const row of generatedRows) {
        if (!row.draftFrozen) issues.push(`${batch.id}/${row.id}: 生成稿未标记 draftFrozen`);
        if (row.draftSource !== 'frozen') issues.push(`${batch.id}/${row.id}: draftSource 不是 frozen`);
        if ((row.apiUsage?.draft?.requests ?? 0) !== 0) issues.push(`${batch.id}/${row.id}: apiUsage.draft.requests 不为 0`);
        if (sourceHashes && row.draftHash !== sourceHashes.get(row.id)) {
          issues.push(`${batch.id}/${row.id}: draftHash 与冻结源不一致`);
        }
        freezeChecks.push({
          batchId: batch.id,
          caseId: row.id,
          draftRun: data.draftRun ?? null,
          draftFrozen: !!row.draftFrozen,
          draftHash: row.draftHash ?? null,
          sourceHash: sourceHashes?.get(row.id) ?? null,
          hashMatchesSource: sourceHashes ? row.draftHash === sourceHashes.get(row.id) : null,
          draftCalls: batchDraftCalls.length,
        });
      }
    }
    for (const raw of data.rows) rows.push(normalizeAutoRow(batch, raw, calls));
  }
  // 组合多批次时同案例同 gate 模式只保留最后一行，便于跨批次配对。
  const dedup = new Map();
  for (const row of rows) dedup.set(`${row.category}|${row.caseId}|${row.autoReviewMode}`, row);
  const uniqueRows = [...dedup.values()];
  const orderCategory = { fixed: 0, generated: 1 };
  const orderMode = { off: 0, on: 1 };
  uniqueRows.sort((a, b) => (orderCategory[a.category] - orderCategory[b.category]) ||
    (CASE_ORDER.indexOf(a.caseId) - CASE_ORDER.indexOf(b.caseId)) ||
    (orderMode[a.autoReviewMode] - orderMode[b.autoReviewMode]));
  const categories = [...new Set(uniqueRows.map((row) => row.category))];
  const groups = {};
  for (const key of [...categories, 'total']) {
    const subset = key === 'total' ? uniqueRows : uniqueRows.filter((row) => row.category === key);
    const off = aggregateAutoRows(subset.filter((row) => row.autoReviewMode === 'off'));
    const on = aggregateAutoRows(subset.filter((row) => row.autoReviewMode === 'on'));
    groups[key] = { off, on, delta: deltaAutoAggregate(on, off) };
  }
  const pairs = [];
  const pairKeys = [...new Set(uniqueRows.map((row) => `${row.category}|${row.caseId}`))];
  for (const key of pairKeys) {
    const [category, caseId] = key.split('|');
    const off = uniqueRows.find((row) => row.category === category && row.caseId === caseId && row.autoReviewMode === 'off');
    const on = uniqueRows.find((row) => row.category === category && row.caseId === caseId && row.autoReviewMode === 'on');
    if (!off || !on) {
      issues.push(`${category}/${caseId}: 缺少 auto-review-gate off 或 on 行`);
      continue;
    }
    const sameDraft = off.draftHash === on.draftHash;
    const sameInitial = JSON.stringify(off.initial) === JSON.stringify(on.initial);
    if (!sameDraft) issues.push(`${category}/${caseId}: on/off draftHash 不一致`);
    if (!sameInitial) issues.push(`${category}/${caseId}: on/off 初稿评分不一致`);
    const sameManualTool = off.delegateReview === on.delegateReview;
    if (!sameManualTool) issues.push(`${category}/${caseId}: on/off 主动审查工具开关不一致`);
    pairs.push({
      category, caseId, caseTitle: CASE_TITLE[caseId] ?? caseId,
      draftSource: off.draftSource, draftFrozen: off.draftFrozen,
      draftHash: off.draftHash, sameDraft, sameInitial,
      delegateReviewExposed: off.delegateReview,
      offManualReviewCalls: off.review.manualReviewCalls,
      onManualReviewCalls: on.review.manualReviewCalls,
      offAutoReview: off.review.triggerCounts,
      onAutoReview: on.review.triggerCounts,
      offTriggerOutcomes: off.review.triggerOutcomes,
      onTriggerOutcomes: on.review.triggerOutcomes,
      offSkippedReasons: off.review.skippedReasons,
      onSkippedReasons: on.review.skippedReasons,
      offExit: off.exit, onExit: on.exit,
      offOverall: off.final.overall, onOverall: on.final.overall,
      offRevisionTokens: off.revision.totalTokens, onRevisionTokens: on.revision.totalTokens,
      offReviewCount: off.review.reviewCount, onReviewCount: on.review.reviewCount,
      offThinPages: off.final.thinPages, onThinPages: on.final.thinPages,
      offGroundingOk: off.final.groundingOk, onGroundingOk: on.final.groundingOk,
    });
  }
  const caseCount = new Set(uniqueRows.map((row) => row.caseId)).size;
  const pairing = {
    pairs,
    caseCount,
    pairCount: pairs.length,
    allPaired: pairs.length === caseCount && issues.filter((item) => item.includes('缺少 auto-review-gate') || item.includes('draftHash') || item.includes('初稿评分')).length === 0,
    issues,
  };
  const batchLedgers = batches.map((batch) => summarizeBatch(batch, 'auto-review-gate'));
  const ledger = combineLedgers(batchLedgers);
  const totalRows = uniqueRows.length;
  const autoOn = groups.total.on;
  const autoOff = groups.total.off;
  const allAutoRowsTriggered = autoOn.autoReview.rowsWithAutoReview;
  const conclusion = {
    decision: totalRows ? 'recorded-from-data' : 'empty',
    headline: '自动审查门禁配对数据已离线汇总；是否默认开启需结合触发覆盖率、抓错/误报/返工与成本人工裁决',
    evidence: [
      `配对覆盖：${pairs.length}/${caseCount} 个案例成对，draftHash 全部一致=${pairs.every((pair) => pair.sameDraft)}；物理 draft 请求 ${draftCalls} 次。`,
      `实验组 gate=on：正常提交 ${autoOn.normalSubmit.count}/${autoOn.rows}，平均 overall ${fmtNum(autoOn.scores.overall)}，自动审查触发 ${autoOn.autoReview.rowsWithAutoReview}/${autoOn.rows} 行（A=${autoOn.autoReview.triggerA}，B=${autoOn.autoReview.triggerB}），主动 delegate_review ${autoOn.autoReview.manualReviewCalls} 次。`,
      `对照组 gate=off：正常提交 ${autoOff.normalSubmit.count}/${autoOff.rows}，平均 overall ${fmtNum(autoOff.scores.overall)}，自动审查触发 ${autoOff.autoReview.rowsWithAutoReview}/${autoOff.rows} 行，主动 delegate_review ${autoOff.autoReview.manualReviewCalls} 次。`,
      `配对差值 on-off：正常提交率 ${fmtSignedPct(groups.total.delta.normalSubmitRate)}，overall ${fmtSigned(groups.total.delta.overall)}，groundingOk ${fmtSignedPct(groups.total.delta.groundingOkRate)}，修订 Tokens ${fmtTokensSigned(groups.total.delta.revisionTotalTokens)}（其中审查 ${fmtTokensSigned(groups.total.delta.reviewTokens)}）。`,
    ],
    recommendation: '依据 4 维业务指标、真实抓错/误报/返工与成本综合判断，不将自动触发次数等同于有效抓错。',
  };
  return {
    schemaVersion: 'm3.1.1',
    generatedBy: 'scripts/benchmarks/m3-java-report.mjs',
    batches: batches.map((batch) => ({
      id: batch.id, started: batch.started, finished: batch.finished,
      cases: batch.data.cases, arms: batch.data.arms,
      delegateReviewModes: batch.data.delegateReviewModes ?? null,
      autoReviewGateModes: batch.data.autoReviewGateModes ?? null,
      draftRun: batch.data.draftRun ?? null,
      rows: batch.data.rows.length, calls: (batch.data.calls ?? []).length,
    })),
    frozenDrafts: {
      draftRun: batches.map((batch) => batch.data.draftRun).filter(Boolean)[0] ?? null,
      physicalDraftCalls: draftCalls,
      checks: freezeChecks,
      allHashMatchSource: freezeChecks.every((check) => check.hashMatchesSource !== false),
    },
    ledger: { batches: batchLedgers, total: ledger },
    groups,
    pairing,
    rows: uniqueRows,
    conclusion,
  };
}

function modelLabel(model) {
  if (model === 'deepseek-flash') return 'DeepSeek Flash';
  if (model === 'deepseek-v4-pro') return 'DeepSeek V4 Pro';
  if (/gpt-6\.3/i.test(String(model))) return 'GPT-6.3 Astra';
  return String(model);
}

function modelOrder(model) {
  if (model === 'deepseek-flash') return 0;
  if (model === 'deepseek-v4-pro') return 1;
  if (/gpt-6\.3/i.test(String(model))) return 2;
  return 9;
}

function roundUsageAudit(raw) {
  const present = Array.isArray(raw.roundUsages);
  const roundUsages = present ? raw.roundUsages : [];
  const promptTokens = sum(roundUsages, (item) => item.usage?.promptTokens);
  const completionTokens = sum(roundUsages, (item) => item.usage?.completionTokens);
  const totalTokens = promptTokens + completionTokens;
  const stepPrompt = sum(raw.steps ?? [], (step) => step.usage?.promptTokens);
  const stepCompletion = sum(raw.steps ?? [], (step) => step.usage?.completionTokens);
  const reviewPrompt = sum(raw.reviews ?? [], (review) => review.usage?.promptTokens);
  const reviewCompletion = sum(raw.reviews ?? [], (review) => review.usage?.completionTokens);
  const stepTotal = stepPrompt + stepCompletion;
  const reviewTotal = reviewPrompt + reviewCompletion;
  return {
    present,
    rounds: roundUsages.length,
    promptTokens,
    completionTokens,
    totalTokens,
    matchesRevision: present && totalTokens === num(raw.revisionTokens),
    includesReviewUsage: present && totalTokens === stepTotal + reviewTotal,
  };
}

function buildMultiModelAutoReport(batches) {
  const rows = [];
  const issues = [];
  const freezeChecks = [];
  const draftRuns = new Set();
  let draftCalls = 0;
  for (const batch of batches) {
    const data = batch.data;
    const calls = Array.isArray(data.calls) ? data.calls : [];
    const expected = (data.arms?.length ?? 1) * (data.cases?.length ?? 0) * (data.models?.length ?? 1) *
      (data.delegateReviewModes?.length ?? 1) * (data.autoReviewGateModes?.length ?? 1);
    if (data.rows.length !== expected) {
      issues.push(`批次 ${batch.id} 行数不符：${data.rows.length} != ${expected}`);
    }
    const batchDraftCalls = calls.filter((call) => call.kind === 'draft');
    draftCalls += batchDraftCalls.length;
    const generatedRows = data.rows.filter((row) => (row.arm ?? '').startsWith('generated-'));
    const frozenBatch = data.draftRun !== undefined || generatedRows.some((row) => row.draftFrozen === true);
    if (frozenBatch) {
      if (data.draftRun === undefined) issues.push(`批次 ${batch.id} 缺少 draftRun`);
      else draftRuns.add(data.draftRun);
      if (batchDraftCalls.length) issues.push(`冻结初稿批次 ${batch.id} 仍有 ${batchDraftCalls.length} 次 draft 请求`);
      let sourceHashes = null;
      if (data.draftRun) {
        const sourceFile = path.join(EXPLORATION_DIR, data.draftRun, 'runs.json');
        if (fs.existsSync(sourceFile)) {
          const prior = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
          sourceHashes = new Map((prior.drafts ?? []).map((draft) => [draft.id, draft.hash]));
        } else {
          issues.push(`找不到冻结初稿源批次：${data.draftRun}`);
        }
      }
      for (const row of generatedRows) {
        if (!row.draftFrozen) issues.push(`${batch.id}/${row.id}: 生成稿未标记 draftFrozen`);
        if (row.draftSource !== 'frozen') issues.push(`${batch.id}/${row.id}: draftSource 不是 frozen`);
        if ((row.apiUsage?.draft?.requests ?? 0) !== 0) issues.push(`${batch.id}/${row.id}: apiUsage.draft.requests 不为 0`);
        if (sourceHashes && row.draftHash !== sourceHashes.get(row.id)) {
          issues.push(`${batch.id}/${row.id}: draftHash 与冻结源不一致`);
        }
        freezeChecks.push({
          batchId: batch.id,
          caseId: row.id,
          model: row.model ?? data.models?.[0] ?? null,
          draftRun: data.draftRun ?? null,
          draftFrozen: !!row.draftFrozen,
          draftHash: row.draftHash ?? null,
          sourceHash: sourceHashes?.get(row.id) ?? null,
          hashMatchesSource: sourceHashes ? row.draftHash === sourceHashes.get(row.id) : null,
          draftCalls: batchDraftCalls.length,
        });
      }
    }
    for (const raw of data.rows) {
      const model = raw.model ?? data.models?.[0] ?? 'unknown';
      rows.push({
        ...normalizeAutoRow(batch, raw, calls),
        model,
        modelLabel: modelLabel(model),
        roundUsages: Array.isArray(raw.roundUsages) ? raw.roundUsages : [],
        roundUsage: roundUsageAudit(raw),
      });
    }
  }
  const dedup = new Map();
  for (const row of rows) dedup.set(`${row.model}|${row.category}|${row.caseId}|${row.autoReviewMode}`, row);
  const uniqueRows = [...dedup.values()];
  const orderCategory = { fixed: 0, generated: 1 };
  const orderMode = { off: 0, on: 1 };
  uniqueRows.sort((a, b) => (modelOrder(a.model) - modelOrder(b.model)) || a.model.localeCompare(b.model) ||
    (orderCategory[a.category] - orderCategory[b.category]) ||
    (CASE_ORDER.indexOf(a.caseId) - CASE_ORDER.indexOf(b.caseId)) ||
    (orderMode[a.autoReviewMode] - orderMode[b.autoReviewMode]));
  const modelIds = [...new Set(uniqueRows.map((row) => row.model))]
    .sort((a, b) => (modelOrder(a) - modelOrder(b)) || a.localeCompare(b));
  const models = {};
  for (const model of modelIds) {
    const subset = uniqueRows.filter((row) => row.model === model);
    const off = aggregateAutoRows(subset.filter((row) => row.autoReviewMode === 'off'));
    const on = aggregateAutoRows(subset.filter((row) => row.autoReviewMode === 'on'));
    models[model] = {
      model,
      label: modelLabel(model),
      rows: subset.length,
      off,
      on,
      delta: deltaAutoAggregate(on, off),
    };
  }
  const totalOff = aggregateAutoRows(uniqueRows.filter((row) => row.autoReviewMode === 'off'));
  const totalOn = aggregateAutoRows(uniqueRows.filter((row) => row.autoReviewMode === 'on'));
  const total = { off: totalOff, on: totalOn, delta: deltaAutoAggregate(totalOn, totalOff) };
  const pairs = [];
  const pairKeys = [...new Set(uniqueRows.map((row) => `${row.model}|${row.category}|${row.caseId}`))];
  for (const key of pairKeys) {
    const first = key.indexOf('|');
    const second = key.indexOf('|', first + 1);
    const model = key.slice(0, first);
    const category = key.slice(first + 1, second);
    const caseId = key.slice(second + 1);
    const off = uniqueRows.find((row) => row.model === model && row.category === category && row.caseId === caseId && row.autoReviewMode === 'off');
    const on = uniqueRows.find((row) => row.model === model && row.category === category && row.caseId === caseId && row.autoReviewMode === 'on');
    if (!off || !on) {
      issues.push(`${model}/${category}/${caseId}: 缺少 auto-review-gate off 或 on 行`);
      continue;
    }
    const sameDraft = off.draftHash === on.draftHash;
    const sameInitial = JSON.stringify(off.initial) === JSON.stringify(on.initial);
    if (!sameDraft) issues.push(`${model}/${category}/${caseId}: on/off draftHash 不一致`);
    if (!sameInitial) issues.push(`${model}/${category}/${caseId}: on/off 初稿评分不一致`);
    const sameManualTool = off.delegateReview === on.delegateReview;
    if (!sameManualTool) issues.push(`${model}/${category}/${caseId}: on/off 主动审查工具开关不一致`);
    pairs.push({
      model,
      modelLabel: modelLabel(model),
      category,
      caseId,
      caseTitle: CASE_TITLE[caseId] ?? caseId,
      draftSource: off.draftSource,
      draftFrozen: off.draftFrozen,
      draftHash: off.draftHash,
      sameDraft,
      sameInitial,
      delegateReviewExposed: off.delegateReview,
      offManualReviewCalls: off.review.manualReviewCalls,
      onManualReviewCalls: on.review.manualReviewCalls,
      offAutoReview: off.review.triggerCounts,
      onAutoReview: on.review.triggerCounts,
      offTriggerOutcomes: off.review.triggerOutcomes,
      onTriggerOutcomes: on.review.triggerOutcomes,
      offSkippedReasons: off.review.skippedReasons,
      onSkippedReasons: on.review.skippedReasons,
      offExit: off.exit,
      onExit: on.exit,
      offOverall: off.final.overall,
      onOverall: on.final.overall,
      offRevisionTokens: off.revision.totalTokens,
      onRevisionTokens: on.revision.totalTokens,
      offReviewCount: off.review.reviewCount,
      onReviewCount: on.review.reviewCount,
      offThinPages: off.final.thinPages,
      onThinPages: on.final.thinPages,
      offGroundingOk: off.final.groundingOk,
      onGroundingOk: on.final.groundingOk,
    });
  }
  const pairing = {
    pairs,
    modelCount: modelIds.length,
    caseCount: new Set(uniqueRows.map((row) => `${row.model}|${row.category}|${row.caseId}`)).size,
    pairCount: pairs.length,
    allPaired: pairs.length === pairKeys.length &&
      issues.filter((item) => item.includes('缺少 auto-review-gate') || item.includes('draftHash') || item.includes('初稿评分')).length === 0,
    issues,
  };
  const batchLedgers = batches.map((batch) => summarizeBatch(batch, 'auto-review-gate'));
  const ledgerByModel = {};
  for (const model of modelIds) {
    const modelBatchIds = new Set(batches
      .filter((batch) => (batch.data.rows ?? []).some((row) => (row.model ?? batch.data.models?.[0] ?? 'unknown') === model))
      .map((batch) => batch.id));
    ledgerByModel[model] = combineLedgers(batchLedgers.filter((ledger) => modelBatchIds.has(ledger.id)));
  }
  const ledger = combineLedgers(batchLedgers);
  const reviewDetails = uniqueRows.filter((row) => row.review.reviews.length > 0 || row.review.triggers.length > 0).map((row) => {
    const triggerRound = row.review.triggers[0]?.round ?? null;
    return {
      model: row.model,
      modelLabel: row.modelLabel,
      category: row.category,
      caseId: row.caseId,
      caseTitle: row.caseTitle,
      autoReviewMode: row.autoReviewMode,
      exit: row.exit,
      manualReviewCalls: row.review.manualReviewCalls,
      triggers: row.review.triggers,
      verdict: row.review.reviews[0]?.verdict ?? null,
      issueCount: row.review.issueCount,
      reviews: row.review.reviews,
      postTriggerDecisions: triggerRound === null ? [] : row.decisions.filter((decision) => num(decision.round) >= triggerRound),
      toolSequence: row.toolSequence,
      roundUsage: row.roundUsage,
    };
  });
  const roundUsageAuditSummary = {
    rows: uniqueRows.length,
    rowsWithRoundUsages: uniqueRows.filter((row) => row.roundUsage.present).length,
    rowsMatchingRevision: uniqueRows.filter((row) => row.roundUsage.matchesRevision).length,
    rowsIncludingReviewUsage: uniqueRows.filter((row) => row.roundUsage.includesReviewUsage).length,
    rowsWithRoundUsageMismatch: uniqueRows.filter((row) => !row.roundUsage.matchesRevision || !row.roundUsage.includesReviewUsage).length,
  };
  const evidence = [
    `配对覆盖：${pairing.pairCount}/${pairing.caseCount} 对（${modelIds.length} 个模型），draftHash 全部一致=${pairs.every((pair) => pair.sameDraft)}；物理 draft 请求 ${draftCalls} 次。`,
  ];
  for (const model of modelIds) {
    const entry = models[model];
    evidence.push(`${entry.label}：gate=off 正常提交 ${entry.off.normalSubmit.count}/${entry.off.rows}、overall ${fmtNum(entry.off.scores.overall)}、修订 Tokens ${fmtInt(entry.off.revision.totalTokens)}；gate=on 正常提交 ${entry.on.normalSubmit.count}/${entry.on.rows}、overall ${fmtNum(entry.on.scores.overall)}、自动触发 A=${entry.on.autoReview.triggerA}/B=${entry.on.autoReview.triggerB}、主动调用 ${entry.on.autoReview.manualReviewCalls}、修订 Tokens ${fmtInt(entry.on.revision.totalTokens)}（review ${fmtInt(entry.on.revision.reviewTokens)}，占比 ${fmtRate(entry.on.revision.reviewShare)}）。`);
  }
  evidence.push(`roundUsages 归档复核：${roundUsageAuditSummary.rowsWithRoundUsages}/${roundUsageAuditSummary.rows} 行存在，${roundUsageAuditSummary.rowsMatchingRevision}/${roundUsageAuditSummary.rows} 行与 revisionTokens 对账一致，${roundUsageAuditSummary.rowsIncludingReviewUsage}/${roundUsageAuditSummary.rows} 行确认本轮 usage 含 review。`);
  return {
    schemaVersion: 'm3.1.2',
    generatedBy: 'scripts/benchmarks/m3-java-report.mjs',
    batches: batches.map((batch) => ({
      id: batch.id,
      started: batch.started,
      finished: batch.finished,
      models: batch.data.models ?? null,
      cases: batch.data.cases,
      arms: batch.data.arms,
      delegateReviewModes: batch.data.delegateReviewModes ?? null,
      autoReviewGateModes: batch.data.autoReviewGateModes ?? null,
      draftRun: batch.data.draftRun ?? null,
      rows: batch.data.rows.length,
      calls: (batch.data.calls ?? []).length,
    })),
    frozenDrafts: {
      draftRun: draftRuns.size === 1 ? [...draftRuns][0] : [...draftRuns],
      physicalDraftCalls: draftCalls,
      checks: freezeChecks,
      allHashMatchSource: freezeChecks.every((check) => check.hashMatchesSource !== false),
    },
    ledger: { batches: batchLedgers, models: ledgerByModel, total: ledger },
    models,
    groups: { total },
    pairing,
    roundUsageAudit: roundUsageAuditSummary,
    reviewDetails,
    rows: uniqueRows,
    conclusion: {
      decision: uniqueRows.length ? 'recorded-from-data' : 'empty',
      headline: '三模型同初稿自动审查门禁配对数据已离线汇总；默认策略需结合修复转化率、误报/返工与成本人工裁决',
      evidence,
      recommendation: '不将自动触发次数等同于有效抓错；修复转化率需逐条对照审查 issues 与审查后实际改稿结果人工核验。',
    },
  };
}

function renderMultiModelMarkdown(summary) {
  const { batches, frozenDrafts, ledger, models, groups, pairing, roundUsageAudit, reviewDetails, rows, conclusion } = summary;
  const total = groups.total;
  const lines = [];
  lines.push('# M3.1.2 三模型同初稿自动审查门禁配对离线验收报告');
  lines.push('');
  lines.push('> 本报告由 `scripts/benchmarks/m3-java-report.mjs` 离线聚合已归档 `runs.json` 生成，零网络请求；`--check` 可逐字节复现。');
  lines.push('');
  lines.push('## 1. 数据范围与冻结初稿校验');
  lines.push('');
  lines.push(mdTable(['批次', '开始', '结束', '模型', '案例', 'gate 模式', '行数', '请求'], batches.map((batch) => [
    batch.id, batch.started ?? '', batch.finished ?? '', (batch.models ?? []).join(', '),
    (batch.cases ?? []).join(', '), JSON.stringify(batch.autoReviewGateModes ?? null), String(batch.rows), String(batch.calls),
  ])));
  lines.push('');
  lines.push(`- 冻结初稿源批次：\`${Array.isArray(frozenDrafts.draftRun) ? frozenDrafts.draftRun.join(', ') : (frozenDrafts.draftRun ?? '未指定')}\`；物理 \`draft\` 请求 **${frozenDrafts.physicalDraftCalls}** 次；逐条 \`draftHash\` 与冻结源一致：${frozenDrafts.allHashMatchSource ? '通过' : '失败'}。`);
  lines.push(`- on/off 配对：${pairing.pairCount}/${pairing.caseCount} 对；全部成对：${pairing.allPaired ? '通过' : '失败'}；问题：${pairing.issues.length ? pairing.issues.join('；') : '无'}。`);
  lines.push(`- \`roundUsages\` 归档复核：${roundUsageAudit.rowsWithRoundUsages}/${roundUsageAudit.rows} 行存在；${roundUsageAudit.rowsMatchingRevision}/${roundUsageAudit.rows} 行与 ` + '`revisionTokens`' + ` 对账一致；${roundUsageAudit.rowsIncludingReviewUsage}/${roundUsageAudit.rows} 行本轮 usage 含 review；不一致 ${roundUsageAudit.rowsWithRoundUsageMismatch} 行。`);
  lines.push('');
  lines.push('## 2. 请求账本与对账');
  lines.push('');
  lines.push(mdTable(['模型', 'draft', 'step', 'review', 'Prompt', 'Completion', '总 Tokens', '缓存命中', '错误', '截断', '修订对账'], [
    ...Object.entries(ledger.models).map(([model, modelLedger]) => [
      modelLabel(model), String(modelLedger.byKind.draft.requests), String(modelLedger.byKind.step.requests), String(modelLedger.byKind.review.requests),
      fmtInt(modelLedger.promptTokens), fmtInt(modelLedger.completionTokens), fmtInt(modelLedger.totalTokens),
      fmtInt(modelLedger.cachedPromptTokens), String(modelLedger.errors), String(modelLedger.truncations),
      modelLedger.reconciliation.allMatch ? '通过' : '失败',
    ]),
    ['合计', String(ledger.total.byKind.draft.requests), String(ledger.total.byKind.step.requests), String(ledger.total.byKind.review.requests),
      fmtInt(ledger.total.promptTokens), fmtInt(ledger.total.completionTokens), fmtInt(ledger.total.totalTokens),
      fmtInt(ledger.total.cachedPromptTokens), String(ledger.total.errors), String(ledger.total.truncations),
      ledger.total.reconciliation.allMatch ? '通过' : '失败'],
  ]));
  lines.push('');
  lines.push(`- 总账：draft ${fmtInt(ledger.total.byKind.draft.totalTokens)} + step ${fmtInt(ledger.total.byKind.step.totalTokens)} + review ${fmtInt(ledger.total.byKind.review.totalTokens)} = ${fmtInt(ledger.total.totalTokens)}；总账=修订+初稿：${ledger.total.reconciliation.totalEqualsDraftPlusRevision ? '通过' : '失败'}。`);
  lines.push('');
  lines.push('## 3. 三模型横向总表（off = 对照，on = 实验）');
  lines.push('');
  const modelRows = [];
  for (const model of Object.keys(models)) {
    const entry = models[model];
    for (const mode of ['off', 'on']) {
      const g = entry[mode];
      modelRows.push([
        entry.label, model, mode, String(g.rows),
        `${g.normalSubmit.count}/${g.rows} (${fmtRate(g.normalSubmit.rate)})`,
        fmtNum(g.scores.knowledgeCoverage), fmtNum(g.scores.sourceRefAccuracy),
        fmtNum(g.scores.honestMissingAnnotation), fmtNum(g.scores.layoutHealth), fmtNum(g.scores.overall),
        `${g.scores.groundingOk.count}/${g.rows} (${fmtRate(g.scores.groundingOk.rate)})`,
        fmtNum(g.rounds.avgRounds), fmtNum(g.thinPages.avgThinPages),
        String(g.autoReview.manualReviewCalls), String(g.autoReview.triggerA), String(g.autoReview.triggerB),
        fmtInt(g.revision.totalTokens), fmtInt(g.revision.reviewTokens), fmtRate(g.revision.reviewShare),
      ]);
    }
    const d = entry.delta;
    modelRows.push([
      entry.label, model, 'on - off', 'Δ', fmtSignedPct(d.normalSubmitRate),
      fmtSigned(d.knowledgeCoverage), fmtSigned(d.sourceRefAccuracy), fmtSigned(d.honestMissingAnnotation),
      fmtSigned(d.layoutHealth), fmtSigned(d.overall), fmtSignedPct(d.groundingOkRate),
      fmtSigned(d.avgRounds), '', fmtSigned(d.manualReviewCalls), fmtSigned(d.triggerA), fmtSigned(d.triggerB),
      fmtTokensSigned(d.revisionTotalTokens), fmtTokensSigned(d.reviewTokens), '',
    ]);
  }
  for (const mode of ['off', 'on']) {
    const g = total[mode];
    modelRows.push([
      '合计', 'all', mode, String(g.rows),
      `${g.normalSubmit.count}/${g.rows} (${fmtRate(g.normalSubmit.rate)})`,
      fmtNum(g.scores.knowledgeCoverage), fmtNum(g.scores.sourceRefAccuracy),
      fmtNum(g.scores.honestMissingAnnotation), fmtNum(g.scores.layoutHealth), fmtNum(g.scores.overall),
      `${g.scores.groundingOk.count}/${g.rows} (${fmtRate(g.scores.groundingOk.rate)})`,
      fmtNum(g.rounds.avgRounds), fmtNum(g.thinPages.avgThinPages),
      String(g.autoReview.manualReviewCalls), String(g.autoReview.triggerA), String(g.autoReview.triggerB),
      fmtInt(g.revision.totalTokens), fmtInt(g.revision.reviewTokens), fmtRate(g.revision.reviewShare),
    ]);
  }
  lines.push(mdTable(['模型', '模型ID', 'gate', '行数', '正常提交率', '知识点覆盖', '源码引用准确率', '缺失标注', '版面健康', 'overall', 'groundingOk', '平均轮数', '平均偏空页', '主动调用', '触发A', '触发B', '修版总Tokens', 'review Tokens', 'review占比'], modelRows));
  lines.push('');
  lines.push('## 4. 逐模型配对与逐稿明细');
  lines.push('');
  lines.push(mdTable(['模型', '案例', '初稿来源', 'sameDraft', 'off 主动', 'on 主动', 'off 自动', 'on 自动', 'on 触发结果', 'off 跳过', 'on 跳过', 'off 交稿', 'on 交稿', 'off overall', 'on overall', 'off 修订 Tokens', 'on 修订 Tokens', 'off 偏空页', 'on 偏空页'], pairing.pairs.map((pair) => [
    pair.modelLabel, pair.caseTitle, pair.draftSource, String(pair.sameDraft),
    String(pair.offManualReviewCalls), String(pair.onManualReviewCalls),
    `A=${pair.offAutoReview.A}/B=${pair.offAutoReview.B}`, `A=${pair.onAutoReview.A}/B=${pair.onAutoReview.B}`,
    JSON.stringify(pair.onTriggerOutcomes), JSON.stringify(pair.offSkippedReasons), JSON.stringify(pair.onSkippedReasons),
    pair.offExit, pair.onExit, fmtNum(pair.offOverall), fmtNum(pair.onOverall),
    fmtInt(pair.offRevisionTokens), fmtInt(pair.onRevisionTokens), JSON.stringify(pair.offThinPages), JSON.stringify(pair.onThinPages),
  ])));
  lines.push('');
  lines.push(mdTable(['模型', '案例', 'gate', '轮数', '工作轮', '触发A', '触发B', '跳过原因', '审查回执', 'issues', '退出', 'overall', 'groundingOk', '偏空页', '修订 Tokens', 'review Tokens', 'roundUsages对账'], rows.map((row) => [
    row.modelLabel, row.caseTitle, row.autoReviewMode, String(row.rounds), String(row.workSteps),
    String(row.review.triggerCounts.A), String(row.review.triggerCounts.B), JSON.stringify(row.review.skippedReasons),
    String(row.review.reviewCount), String(row.review.issueCount), row.exit, fmtNum(row.final.overall),
    String(row.final.groundingOk), JSON.stringify(row.final.thinPages), fmtInt(row.revision.totalTokens),
    fmtInt(row.apiUsage?.review?.totalTokens ?? 0), row.roundUsage.matchesRevision && row.roundUsage.includesReviewUsage ? '通过' : '失败',
  ])));
  lines.push('');
  lines.push('## 5. 审查意见与修复转化原始证据');
  lines.push('');
  if (!reviewDetails.length) {
    lines.push('- 无审查回执。');
  } else {
    for (const detail of reviewDetails) {
      const trigger = detail.triggers[0];
      lines.push(`### ${detail.modelLabel} · ${detail.caseTitle}（${detail.autoReviewMode}）`);
      lines.push('');
      lines.push(`- 退出：\`${detail.exit}\`；主动调用 ${detail.manualReviewCalls} 次；自动触发：${trigger ? `${trigger.trigger}@round ${trigger.round} → ${trigger.outcome}` : '无'}；verdict：\`${detail.verdict ?? '无'}\`；issues：${detail.issueCount} 条。`);
      const reviews = detail.reviews;
      for (const review of reviews) {
        lines.push(`- 审查摘要：${review.summary ?? ''}`);
        for (const issue of review.issues ?? []) {
          lines.push(`  - \`[${issue.severity}${issue.blockId ? '@' + issue.blockId : ''}]\` ${issue.claim} → ${issue.suggestion ?? ''}`);
          if (issue.evidence) lines.push(`    - 证据：${issue.evidence}`);
        }
      }
      lines.push(`- 触发后决策：${detail.postTriggerDecisions.map((decision) => `r${decision.round}:${decision.tool}:${decision.status}${decision.reason ? '(' + decision.reason + ')' : ''}${decision.changed ? '[changed]' : ''}`).join('；') || '无'}`);
      lines.push(`- roundUsages：${detail.roundUsage.rounds} 轮，Prompt ${fmtInt(detail.roundUsage.promptTokens)} / Completion ${fmtInt(detail.roundUsage.completionTokens)}，与 revisionTokens 对账=${detail.roundUsage.matchesRevision ? '通过' : '失败'}；含 review=${detail.roundUsage.includesReviewUsage ? '通过' : '失败'}。`);
      lines.push('');
    }
  }
  lines.push('## 6. 客观结论与口径');
  lines.push('');
  lines.push(`- ${conclusion.headline}`);
  for (const item of conclusion.evidence) lines.push(`- ${item}`);
  lines.push(`- 口径说明：${conclusion.recommendation}`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function renderMultiModelHtml(summary) {
  const esc = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const modelRows = Object.values(summary.models).map((entry) => ['off', 'on'].map((mode) => {
    const g = entry[mode];
    return `<tr><td>${esc(entry.label)}</td><td>${esc(mode)}</td><td>${g.rows}</td><td>${g.normalSubmit.count}/${g.rows} (${fmtRate(g.normalSubmit.rate)})</td><td>${fmtNum(g.scores.knowledgeCoverage)}</td><td>${fmtNum(g.scores.sourceRefAccuracy)}</td><td>${fmtNum(g.scores.honestMissingAnnotation)}</td><td>${fmtNum(g.scores.layoutHealth)}</td><td>${fmtNum(g.scores.overall)}</td><td>${g.scores.groundingOk.count}/${g.rows}</td><td>${fmtNum(g.rounds.avgRounds)}</td><td>${fmtNum(g.thinPages.avgThinPages)}</td><td>${g.autoReview.manualReviewCalls}</td><td>${g.autoReview.triggerA}/${g.autoReview.triggerB}</td><td>${fmtInt(g.revision.totalTokens)}</td><td>${fmtInt(g.revision.reviewTokens)} (${fmtRate(g.revision.reviewShare)})</td></tr>`;
  }).join('\n')).join('\n');
  const pairRows = summary.pairing.pairs.map((pair) => `<tr><td>${esc(pair.modelLabel)}</td><td>${esc(pair.caseTitle)}</td><td>${pair.sameDraft ? '✓' : '✗'}</td><td>${pair.offManualReviewCalls}</td><td>${pair.onManualReviewCalls}</td><td>A=${pair.offAutoReview.A}/B=${pair.offAutoReview.B}</td><td>A=${pair.onAutoReview.A}/B=${pair.onAutoReview.B}</td><td>${esc(JSON.stringify(pair.onTriggerOutcomes))}</td><td>${esc(pair.offExit)}</td><td>${esc(pair.onExit)}</td><td>${fmtNum(pair.offOverall)}</td><td>${fmtNum(pair.onOverall)}</td><td>${fmtInt(pair.offRevisionTokens)}</td><td>${fmtInt(pair.onRevisionTokens)}</td></tr>`).join('\n');
  const reviewRows = summary.reviewDetails.map((detail) => `<tr><td>${esc(detail.modelLabel)}</td><td>${esc(detail.caseTitle)}</td><td>${esc(detail.autoReviewMode)}</td><td>${esc(detail.verdict ?? '')}</td><td>${detail.issueCount}</td><td>${esc((detail.reviews[0]?.issues ?? []).map((issue) => `[${issue.severity}${issue.blockId ? '@' + issue.blockId : ''}] ${issue.claim}`).join('；'))}</td><td>${esc(detail.postTriggerDecisions.map((decision) => `r${decision.round}:${decision.tool}:${decision.status}${decision.changed ? '[changed]' : ''}`).join('；'))}</td></tr>`).join('\n');
  return `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>M3.1.2 三模型审查门禁对照</title>
<style>body{font-family:system-ui,sans-serif;margin:24px;line-height:1.55;color:#1f2328;background:#f6f8fa}table{border-collapse:collapse;width:100%;background:#fff;margin:12px 0 24px}th,td{border:1px solid #d0d7de;padding:6px 8px;font-size:13px;text-align:left;vertical-align:top}th{background:#eef2f5}h1,h2{line-height:1.25}.muted{color:#57606a}.card{background:#fff;border:1px solid #d0d7de;border-radius:8px;padding:16px;margin:12px 0}</style></head>
<body>
<h1>M3.1.2 三模型同初稿自动审查门禁配对对照</h1>
<p class="muted">离线聚合报告 · 零网络请求 · schema ${esc(summary.schemaVersion)}</p>
<div class="card">
<p><b>冻结初稿</b>：物理 draft 请求 <b>${summary.frozenDrafts.physicalDraftCalls}</b> 次，逐条 hash 一致：${summary.frozenDrafts.allHashMatchSource ? '通过' : '失败'}</p>
<p><b>配对校验</b>：${summary.pairing.pairCount}/${summary.pairing.caseCount} 对，全部成对：${summary.pairing.allPaired ? '通过' : '失败'}</p>
<p><b>roundUsages 复核</b>：存在 ${summary.roundUsageAudit.rowsWithRoundUsages}/${summary.roundUsageAudit.rows} 行，revision 对账通过 ${summary.roundUsageAudit.rowsMatchingRevision}/${summary.roundUsageAudit.rows} 行，含 review 对账通过 ${summary.roundUsageAudit.rowsIncludingReviewUsage}/${summary.roundUsageAudit.rows} 行</p>
<p><b>结论</b>：${esc(summary.conclusion.headline)}</p>
</div>
<h2>三模型横向总表</h2>
<table><thead><tr><th>模型</th><th>gate</th><th>行数</th><th>正常提交率</th><th>知识点</th><th>源码引用</th><th>诚实标注</th><th>版面健康</th><th>overall</th><th>groundingOk</th><th>平均轮数</th><th>平均偏空页</th><th>主动调用</th><th>触发A/B</th><th>修版 Tokens</th><th>review Tokens</th></tr></thead><tbody>${modelRows}</tbody></table>
<h2>配对逐稿明细</h2>
<table><thead><tr><th>模型</th><th>案例</th><th>sameDraft</th><th>off 主动</th><th>on 主动</th><th>off 自动</th><th>on 自动</th><th>on 触发结果</th><th>off 交稿</th><th>on 交稿</th><th>off overall</th><th>on overall</th><th>off 修订 Tokens</th><th>on 修订 Tokens</th></tr></thead><tbody>${pairRows}</tbody></table>
<h2>审查意见与触发后决策</h2>
<table><thead><tr><th>模型</th><th>案例</th><th>gate</th><th>verdict</th><th>issues</th><th>审查意见</th><th>触发后决策</th></tr></thead><tbody>${reviewRows}</tbody></table>
</body></html>
`;
}

function renderAutoMarkdown(summary) {
  const { batches, frozenDrafts, ledger, groups, pairing, rows, conclusion } = summary;
  const lines = [];
  lines.push('# M3.1.1 自动审查门禁单变量配对离线验收报告');
  lines.push('');
  lines.push('> 本报告由 `scripts/benchmarks/m3-java-report.mjs` 离线聚合已归档 `runs.json` 生成，零网络请求；`--check` 可逐字节复现。');
  lines.push('');
  lines.push('## 1. 数据范围与冻结初稿校验');
  lines.push('');
  lines.push(mdTable(['批次', '开始', '结束', '案例', '臂', 'gate 模式', '行数', '请求'], batches.map((batch) => [
    batch.id, batch.started ?? '', batch.finished ?? '', (batch.cases ?? []).join(', '), (batch.arms ?? []).join(', '),
    JSON.stringify(batch.autoReviewGateModes ?? null), String(batch.rows), String(batch.calls),
  ])));
  lines.push('');
  lines.push(`- 冻结初稿源批次：\`${frozenDrafts.draftRun ?? '未指定'}\`；物理 \`draft\` 请求 **${frozenDrafts.physicalDraftCalls}** 次；逐条 \`draftHash\` 与冻结源一致：${frozenDrafts.allHashMatchSource ? '通过' : '失败'}。`);
  lines.push(`- on/off 配对：${pairing.pairCount}/${pairing.caseCount} 对；全部成对：${pairing.allPaired ? '通过' : '失败'}；问题：${pairing.issues.length ? pairing.issues.join('；') : '无'}。`);
  lines.push('');
  lines.push('## 2. 请求账本与对账');
  lines.push('');
  lines.push(mdTable(['批次', 'draft', 'step', 'review', 'Prompt', 'Completion', '总 Tokens', '错误', '截断', '重试', '修订对账'], ledger.batches.map((batch) => [
    batch.id, String(batch.byKind.draft.requests), String(batch.byKind.step.requests), String(batch.byKind.review.requests),
    fmtInt(batch.promptTokens), fmtInt(batch.completionTokens), fmtInt(batch.totalTokens),
    String(batch.errors), String(batch.truncations), String(batch.retries),
    batch.reconciliation.matches ? '通过' : '失败',
  ])));
  lines.push('');
  lines.push(`- 总账：draft ${fmtInt(ledger.total.byKind.draft.totalTokens)} + step ${fmtInt(ledger.total.byKind.step.totalTokens)} + review ${fmtInt(ledger.total.byKind.review.totalTokens)} = ${fmtInt(ledger.total.totalTokens)}；修订对账：${ledger.total.reconciliation.allMatch ? '通过' : '失败'}；总账=修订+初稿：${ledger.total.reconciliation.totalEqualsDraftPlusRevision ? '通过' : '失败'}。`);
  lines.push('');
  lines.push('## 3. 自动审查门禁配对消融（off = 对照，on = 实验）');
  lines.push('');
  const groupKeys = Object.keys(groups);
  const groupRows = [];
  for (const key of groupKeys) {
    const group = groups[key];
    const label = key === 'total' ? '合计' : key;
    for (const mode of ['off', 'on']) {
      const g = group[mode];
      groupRows.push([
        label, mode, String(g.rows),
        `${g.normalSubmit.count}/${g.rows} (${fmtRate(g.normalSubmit.rate)})`,
        fmtNum(g.scores.knowledgeCoverage), fmtNum(g.scores.sourceRefAccuracy),
        fmtNum(g.scores.honestMissingAnnotation), fmtNum(g.scores.layoutHealth),
        fmtNum(g.scores.overall), `${g.scores.groundingOk.count}/${g.rows} (${fmtRate(g.scores.groundingOk.rate)})`,
        fmtNum(g.rounds.avgRounds),
      ]);
    }
    groupRows.push([
      label, 'on - off', 'Δ', fmtSignedPct(group.delta.normalSubmitRate),
      fmtSigned(group.delta.knowledgeCoverage), fmtSigned(group.delta.sourceRefAccuracy),
      fmtSigned(group.delta.honestMissingAnnotation), fmtSigned(group.delta.layoutHealth),
      fmtSigned(group.delta.overall), fmtSignedPct(group.delta.groundingOkRate), fmtSigned(group.delta.avgRounds),
    ]);
  }
  lines.push(mdTable(['分组', 'gate', '行数', '正常提交率', '知识点覆盖', '源码引用准确率', '缺失标注', '排版健康', 'overall', 'groundingOk', '平均轮数'], groupRows));
  lines.push('');
  const reviewRows = [];
  for (const key of groupKeys) {
    const group = groups[key];
    for (const mode of ['off', 'on']) {
      const g = group[mode];
      const a = g.autoReview;
      reviewRows.push([
        key === 'total' ? '合计' : key, mode,
        String(a.manualReviewCalls), fmtRate(a.manualCallRatePerRow), fmtRate(a.manualCallRatePerWorkStep),
        String(a.rowsWithAutoReview), fmtRate(a.autoReviewCoverage), String(a.triggerA), String(a.triggerB),
        JSON.stringify(a.skippedReasons), String(a.requestCount), String(a.reviewCount), String(a.issueCount),
        fmtInt(g.revision.totalTokens), fmtInt(g.revision.reviewTokens), fmtRate(g.revision.reviewShare),
      ]);
    }
  }
  lines.push('### 审查调用、自动触发与成本');
  lines.push('');
  lines.push(mdTable(['分组', 'gate', '主动调用数', '主动调用率/行', '主动调用率/工作轮', '自动审查行', '自动审查覆盖率', '触发 A', '触发 B', '跳过原因', '审查请求', '审查回执', 'issues', '修订 Tokens', '审查 Tokens', '审查占比'], reviewRows));
  lines.push('');
  lines.push('### 配对逐稿明细');
  lines.push('');
  lines.push(mdTable(['案例', '初稿来源', 'sameDraft', '主动工具', 'off 主动调用', 'on 主动调用', 'off 自动触发', 'on 自动触发', 'on 触发结果', 'off 跳过', 'on 跳过', 'off 交稿', 'on 交稿', 'off overall', 'on overall', 'off 修订 Tokens', 'on 修订 Tokens', 'off 偏空页', 'on 偏空页'], pairing.pairs.map((pair) => [
    pair.caseTitle, pair.draftSource, String(pair.sameDraft), String(pair.delegateReviewExposed),
    String(pair.offManualReviewCalls), String(pair.onManualReviewCalls),
    `A=${pair.offAutoReview.A}/B=${pair.offAutoReview.B}`, `A=${pair.onAutoReview.A}/B=${pair.onAutoReview.B}`,
    JSON.stringify(pair.onTriggerOutcomes), JSON.stringify(pair.offSkippedReasons), JSON.stringify(pair.onSkippedReasons),
    pair.offExit, pair.onExit, fmtNum(pair.offOverall), fmtNum(pair.onOverall),
    fmtInt(pair.offRevisionTokens), fmtInt(pair.onRevisionTokens),
    JSON.stringify(pair.offThinPages), JSON.stringify(pair.onThinPages),
  ])));
  lines.push('');
  lines.push('## 4. 偏空页与逐稿汇总');
  lines.push('');
  lines.push(mdTable(['案例', 'gate', '轮数', '工作轮', '主动调用', '触发A', '触发B', '跳过原因', '审查回执', 'overall', 'groundingOk', '偏空页', '修订 Tokens'], rows.map((row) => [
    row.caseTitle, row.autoReviewMode, String(row.rounds), String(row.workSteps),
    String(row.review.manualReviewCalls), String(row.review.triggerCounts.A), String(row.review.triggerCounts.B),
    JSON.stringify(row.review.skippedReasons), String(row.review.reviewCount),
    fmtNum(row.final.overall), String(row.final.groundingOk), JSON.stringify(row.final.thinPages),
    fmtInt(row.revision.totalTokens),
  ])));
  lines.push('');
  lines.push('## 5. 客观结论与口径');
  lines.push('');
  lines.push(`- ${conclusion.headline}`);
  for (const item of conclusion.evidence) lines.push(`- ${item}`);
  lines.push(`- 口径说明：${conclusion.recommendation}`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function renderAutoHtml(summary) {
  const esc = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const pairRows = summary.pairing.pairs.map((pair) => `<tr><td>${esc(pair.caseTitle)}</td><td>${esc(pair.draftSource)}</td><td>${pair.sameDraft ? '✓' : '✗'}</td><td>${pair.offManualReviewCalls}</td><td>${pair.onManualReviewCalls}</td><td>A=${pair.offAutoReview.A}/B=${pair.offAutoReview.B}</td><td>A=${pair.onAutoReview.A}/B=${pair.onAutoReview.B}</td><td>${esc(JSON.stringify(pair.onTriggerOutcomes))}</td><td>${esc(pair.offExit)}</td><td>${esc(pair.onExit)}</td><td>${fmtNum(pair.offOverall)}</td><td>${fmtNum(pair.onOverall)}</td><td>${fmtInt(pair.offRevisionTokens)}</td><td>${fmtInt(pair.onRevisionTokens)}</td></tr>`).join('\n');
  const rowRows = summary.rows.map((row) => `<tr><td>${esc(row.caseTitle)}</td><td>${row.autoReviewMode}</td><td>${row.rounds}</td><td>${row.workSteps}</td><td>${row.review.manualReviewCalls}</td><td>${row.review.triggerCounts.A}</td><td>${row.review.triggerCounts.B}</td><td>${esc(JSON.stringify(row.review.skippedReasons))}</td><td>${row.review.reviewCount}</td><td>${fmtNum(row.final.overall)}</td><td>${row.final.groundingOk ? 'ok' : 'false'}</td><td>${fmtInt(row.revision.totalTokens)}</td></tr>`).join('\n');
  return `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>M3.1.1 自动审查门禁对照</title>
<style>body{font-family:system-ui,sans-serif;margin:24px;line-height:1.55;color:#1f2328;background:#f6f8fa}table{border-collapse:collapse;width:100%;background:#fff;margin:12px 0 24px}th,td{border:1px solid #d0d7de;padding:6px 8px;font-size:13px;text-align:left;vertical-align:top}th{background:#eef2f5}h1,h2{line-height:1.25}.muted{color:#57606a}.card{background:#fff;border:1px solid #d0d7de;border-radius:8px;padding:16px;margin:12px 0}</style></head>
<body>
<h1>M3.1.1 自动审查门禁单变量配对对照</h1>
<p class="muted">离线聚合报告 · 零网络请求 · schema ${esc(summary.schemaVersion)}</p>
<div class="card">
<p><b>冻结初稿</b>：源批次 ${esc(summary.frozenDrafts.draftRun ?? '未指定')}，物理 draft 请求 <b>${summary.frozenDrafts.physicalDraftCalls}</b> 次，逐条 hash 一致：${summary.frozenDrafts.allHashMatchSource ? '通过' : '失败'}</p>
<p><b>配对校验</b>：${summary.pairing.pairCount}/${summary.pairing.caseCount} 对，全部成对：${summary.pairing.allPaired ? '通过' : '失败'}</p>
<p><b>结论</b>：${esc(summary.conclusion.headline)}</p>
</div>
<h2>配对逐稿明细</h2>
<table><thead><tr><th>案例</th><th>初稿来源</th><th>sameDraft</th><th>off 主动调用</th><th>on 主动调用</th><th>off 自动触发</th><th>on 自动触发</th><th>on 触发结果</th><th>off 交稿</th><th>on 交稿</th><th>off overall</th><th>on overall</th><th>off 修订 Tokens</th><th>on 修订 Tokens</th></tr></thead><tbody>${pairRows}</tbody></table>
<h2>逐稿汇总</h2>
<table><thead><tr><th>案例</th><th>gate</th><th>轮数</th><th>工作轮</th><th>主动调用</th><th>触发A</th><th>触发B</th><th>跳过原因</th><th>审查回执</th><th>overall</th><th>groundingOk</th><th>修订 Tokens</th></tr></thead><tbody>${rowRows}</tbody></table>
</body></html>
`;
}

function writeOrCheckReport({ outDir, outputs, check, label }) {
  const secretPatterns = [/\bsk-[A-Za-z0-9_-]{16,}\b/, /LLM_API_KEY\s*=/, /DEEPSEEK_API_KEY\s*=/];
  for (const [name, content] of outputs) {
    for (const pattern of secretPatterns) {
      if (pattern.test(content)) throw new Error(`输出 ${name} 命中疑似密钥模式：${pattern}`);
    }
  }
  if (check) {
    let failed = false;
    for (const [name, content] of outputs) {
      const file = path.join(outDir, name);
      if (!fs.existsSync(file)) {
        console.error(`MISSING ${name}`);
        failed = true;
        continue;
      }
      const actual = fs.readFileSync(file, 'utf8');
      if (actual !== content) {
        console.error(`MISMATCH ${name}`);
        failed = true;
      } else {
        console.log(`OK ${name}`);
      }
    }
    if (failed) process.exitCode = 1;
    else console.log(`PASS ${label}: 3 files reproducible (${outputs.length} outputs)`);
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const [name, content] of outputs) {
    fs.writeFileSync(path.join(outDir, name), content, 'utf8');
    console.log(`wrote ${path.relative(ROOT, path.join(outDir, name))} (${Buffer.byteLength(content, 'utf8')} bytes)`);
  }
}

function main() {
  const opts = parseCli();
  const check = opts.check;
  if (opts.runs.length) {
    const batches = loadSelectedBatches(opts.runs);
    const models = new Set(batches.flatMap((batch) =>
      (batch.data.rows ?? []).map((row) => row.model ?? batch.data.models?.[0] ?? 'unknown')));
    const multiModel = models.size > 1;
    const summary = multiModel ? buildMultiModelAutoReport(batches) : buildAutoReport(batches);
    const outDir = resolveOutDir(opts.outDir, path.join(EXPLORATION_DIR,
      multiModel ? 'M3.1.2三模型审查门禁对照' : 'M3.1.1审查门禁对照'));
    const outputs = multiModel ? [
      ['验收报告.md', renderMultiModelMarkdown(summary)],
      ['汇总.json', `${JSON.stringify(summary, null, 2)}\n`],
      ['逐稿对照.html', renderMultiModelHtml(summary)],
    ] : [
      ['验收报告.md', renderAutoMarkdown(summary)],
      ['汇总.json', `${JSON.stringify(summary, null, 2)}\n`],
      ['逐稿对照.html', renderAutoHtml(summary)],
    ];
    writeOrCheckReport({ outDir, outputs, check, label: multiModel ? 'm3-java-report --runs (multi-model)' : 'm3-java-report --runs' });
    console.log(`auto-review batches: ${batches.map((batch) => batch.id).join(', ')}; rows=${summary.rows.length}; draftCalls=${summary.frozenDrafts.physicalDraftCalls}; pairs=${summary.pairing.pairCount}${multiModel ? `; models=${[...models].join(',')}` : ''}`);
    return;
  }
  const { primary, extraBatches } = loadBatches();
  const outDir = resolveOutDir(opts.outDir, OUT_DIR);
  const mainBatches = [
    { ...primary.smoke, role: 'smoke' },
    { ...primary.fixed, role: 'fixed' },
    { ...primary.generated, role: 'generated' },
  ];
  const batchLedgers = mainBatches.map((batch) => summarizeBatch(batch, batch.role));
  const extraLedgers = extraBatches.map((batch) => ({ ...summarizeBatch(batch, 'extra'), role: 'extra' }));
  const primaryLedger = combineLedgers(batchLedgers);
  const extraLedger = combineLedgers(extraLedgers);
  const allLedger = combineLedgers([...batchLedgers, ...extraLedgers]);

  if (!primaryLedger.reconciliation.allMatch || !primaryLedger.reconciliation.totalEqualsDraftPlusRevision) {
    throw new Error(`主账本对账失败：${JSON.stringify(primaryLedger.reconciliation)}`);
  }
  for (const batch of mainBatches) {
    const expected = batch.data.arms.length * batch.data.cases.length * batch.data.models.length * (batch.data.delegateReviewModes?.length ?? 1);
    if (batch.data.rows.length !== expected) {
      throw new Error(`批次 ${batch.id} 行数不符：${batch.data.rows.length} != ${expected}`);
    }
  }

  const rows = [];
  for (const batch of mainBatches) {
    const category = batch.role === 'generated' ? 'generated' : 'fixed';
    const calls = batch.data.calls ?? [];
    for (const raw of batch.data.rows) {
      rows.push(normalizeRow(batch, batch.role, category, raw, calls));
    }
  }
  const orderCategory = { fixed: 0, generated: 1 };
  const orderMode = { off: 0, on: 1 };
  rows.sort((a, b) => (orderCategory[a.category] - orderCategory[b.category]) ||
    (CASE_ORDER.indexOf(a.caseId) - CASE_ORDER.indexOf(b.caseId)) ||
    (orderMode[a.reviewMode] - orderMode[b.reviewMode]));

  const expectedRowCount = mainBatches.reduce((acc, b) => acc + b.data.rows.length, 0);
  if (rows.length !== expectedRowCount) throw new Error(`归一化行数不符：${rows.length} != ${expectedRowCount}`);
  const groups = buildGroups(rows);
  const pairing = buildPairing(rows, primary.generated);
  const byId = Object.fromEntries(mainBatches.map((b) => [b.id, b]));
  const primaryCalls = mainBatches.flatMap((b) => b.data.calls ?? []);
  const reviewAnalysis = buildReviewAnalysis(rows, primaryCalls, primaryLedger);
  const groundingAnalysis = buildGroundingAnalysis(rows);
  const toolUsage = buildToolUsage(rows);
  const conclusion = buildConclusion(groups, reviewAnalysis, groundingAnalysis);

  const summary = buildSummary({
    primary,
    extraBatches,
    mainBatches,
    rows,
    batchLedgers,
    extraLedgers,
    primaryLedger,
    extraLedger,
    allLedger,
    groups,
    pairing,
    reviewAnalysis,
    groundingAnalysis,
    toolUsage,
    conclusion,
  });
  const reportMd = `${renderMarkdown(summary)}\n`;
  const summaryJson = `${JSON.stringify(summary, null, 2)}\n`;
  const html = renderHtml(summary, rows);
  const outputs = [
    ['验收报告.md', reportMd],
    ['汇总.json', summaryJson],
    ['逐稿对照.html', html],
  ];

  const secretPatterns = [
    /\bsk-[A-Za-z0-9_-]{16,}\b/,
    /LLM_API_KEY\s*=/,
    /DEEPSEEK_API_KEY\s*=/,
  ];
  for (const [name, content] of outputs) {
    for (const pattern of secretPatterns) {
      if (pattern.test(content)) throw new Error(`输出 ${name} 命中疑似密钥模式：${pattern}`);
    }
    if (!/^[\u0000-\u007f\u4e00-\u9fff\u3000-\u303f\uff00-\uffef«»…→✓✗Δ—·×≤≥【】《》「」“”‘’]*$/.test(content.slice(0, 200))) {
      // 内容校验仅用于避免意外二进制污染；Markdown/JSON/HTML 主体为 UTF-8 文本。
    }
  }

  if (check) {
    let failed = false;
    for (const [name, content] of outputs) {
      const file = path.join(outDir, name);
      if (!fs.existsSync(file)) {
        console.error(`MISSING ${name}`);
        failed = true;
        continue;
      }
      const actual = fs.readFileSync(file, 'utf8');
      if (actual !== content) {
        console.error(`MISMATCH ${name}`);
        failed = true;
      } else {
        console.log(`OK ${name}`);
      }
    }
    if (failed) {
      process.exitCode = 1;
    } else {
      console.log(`PASS m3-java-report --check: 3 files reproducible (${rows.length} primary rows, ${primaryLedger.calls} primary calls)`);
    }
    return;
  }

  fs.mkdirSync(outDir, { recursive: true });
  for (const [name, content] of outputs) {
    fs.writeFileSync(path.join(outDir, name), content, 'utf8');
    console.log(`wrote ${path.relative(ROOT, path.join(outDir, name))} (${Buffer.byteLength(content, 'utf8')} bytes)`);
  }
  console.log(`primary batches: ${mainBatches.map((b) => b.id).join(', ')}; extra: ${extraBatches.map((b) => b.id).join(', ') || 'none'}`);
  console.log(`primary rows=${rows.length} calls=${primaryLedger.calls} tokens=${primaryLedger.totalTokens} reviewCalls=${reviewAnalysis.liveReviewCalls}`);
}

main();
