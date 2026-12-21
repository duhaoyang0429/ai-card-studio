// M4 多语言（7 Java + 3 TypeScript/TSX）10 案双模型封板对照离线报告生成器。
// 仅读取归档 runs.json，零网络请求；输出确定性文件，支持 --check 逐字节校验。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codeSuiteCases } from './code-suite-cases.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '../..');
const EXPLORATION_DIR = path.join(ROOT, 'evals/benchmarks/exploration');
const DEFAULT_OUT_DIR = path.join(EXPLORATION_DIR, 'M4多语言双模型封板对照');

const MODEL_FLASH = 'deepseek-flash';
const MODEL_GPT = 'gpt-6.3-astra';
const MODEL_META = {
  [MODEL_FLASH]: { label: 'DeepSeek Flash', short: 'Flash', key: 'deepseekFlash' },
  [MODEL_GPT]: { label: 'GPT-6.3 Astra', short: 'GPT-6.3', key: 'gpt63' },
};
const LANG_LABEL = { java: 'Java', typescript: 'TypeScript/TSX' };
const FILTER_LANG_LABEL = { java: 'Java', typescript: 'TypeScript' };
const ZERO_USAGE = () => ({
  requests: 0,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  cachedPromptTokens: 0,
  reasoningTokens: 0,
  errors: 0,
  truncations: 0,
  retries: 0,
});

const CASE_META = codeSuiteCases.map((c) => {
  const rawLang = c.article?.sourceMeta?.language;
  const language = rawLang === 'java' ? 'java' : 'typescript';
  return {
    id: c.id,
    title: c.title,
    heading: c.heading ?? '',
    language,
    languageLabel: LANG_LABEL[language],
    fileName: c.article?.sourceMeta?.fileName ?? '',
    knowledgeIds: (c.knowledge ?? []).map((k) => k.id),
    honestyRequiredCount: (c.honesty?.required ?? []).length,
  };
});
const CASE_ORDER = CASE_META.map((c) => c.id);
const CASE_BY_ID = Object.fromEntries(CASE_META.map((c) => [c.id, c]));

function cmp(a, b) {
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}
function sortObject(obj) {
  return Object.fromEntries(Object.entries(obj).sort(([a], [b]) => cmp(a, b)));
}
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
  return sortObject(out);
}
function fmtInt(n) {
  const rounded = Math.round(num(n));
  const sign = rounded < 0 ? '-' : '';
  const digits = String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return sign + digits;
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
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
function rateText(count, total) {
  return `${count}/${total} (${fmtRate(total ? count / total : 0)})`;
}
function compressTools(sequence) {
  if (!sequence.length) return '—';
  const parts = [];
  for (let i = 0; i < sequence.length;) {
    let j = i + 1;
    while (j < sequence.length && sequence[j] === sequence[i]) j++;
    const count = j - i;
    parts.push(count > 1 ? `${sequence[i]} ×${count}` : sequence[i]);
    i = j;
  }
  return parts.join(' → ');
}

function loadBatch(id, modelId, role) {
  const direct = path.resolve(ROOT, id);
  let file;
  if (id.endsWith('.json') && fs.existsSync(direct)) file = direct;
  else if (fs.existsSync(path.join(EXPLORATION_DIR, id, 'runs.json'))) file = path.join(EXPLORATION_DIR, id, 'runs.json');
  else if (fs.existsSync(path.join(direct, 'runs.json'))) file = path.join(direct, 'runs.json');
  else if (fs.existsSync(path.resolve(id, 'runs.json'))) file = path.resolve(id, 'runs.json');
  else throw new Error(`找不到指定批次：${id}`);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data.live || !data.codeSuite || !Array.isArray(data.rows) || !data.rows.length) {
    throw new Error(`批次不是有效的多语言 code-suite live 批次：${id}`);
  }
  if (!Array.isArray(data.models) || !data.models.includes(modelId) || !data.rows.every((row) => row.model === modelId)) {
    throw new Error(`批次 ${id} 的模型不是 ${modelId}`);
  }
  const dirId = file.endsWith('runs.json') ? path.basename(path.dirname(file)) : id;
  return { id: dirId, data, started: data.started ?? null, finished: data.finished ?? null, model: modelId, role };
}
function loadBatches(ids, modelId) {
  return ids.map((id, idx) => loadBatch(id, modelId, idx === 0 ? 'smoke' : idx === 1 ? 'rest' : 'extra'));
}
function roleLabelOf(batch) {
  const rows = batch.data.rows.length;
  const base = batch.role === 'smoke' ? `冒烟 ${rows} 案` : batch.role === 'rest' ? `扩跑 ${rows} 案` : `补充 ${rows} 案`;
  return `${MODEL_META[batch.model].label} ${base}${batch.model === MODEL_GPT ? '（冻结初稿）' : ''}`;
}
function batchCases(batch) {
  return Array.isArray(batch.data.cases) ? batch.data.cases : batch.data.rows.map((r) => r.id);
}

function checksSnapshot(checks = {}) {
  return {
    keyFact: !!checks.keyFact,
    overall: num(checks.overall),
    knowledgeCoverage: num(checks.knowledgeCoverage),
    knowledge: sortObject(checks.knowledge ?? {}),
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

function roundUsageCheck(raw) {
  const ru = Array.isArray(raw.roundUsages) ? raw.roundUsages : [];
  const steps = Array.isArray(raw.steps) ? raw.steps : [];
  const prompt = sum(ru, (u) => u?.usage?.promptTokens);
  const completion = sum(ru, (u) => u?.usage?.completionTokens);
  const totalFromFields = sum(ru, (u) => {
    const usage = u?.usage ?? {};
    if (usage.totalTokens !== undefined) return num(usage.totalTokens);
    return num(usage.promptTokens) + num(usage.completionTokens);
  });
  const fieldsValid = ru.every((u) => {
    const usage = u?.usage;
    if (!usage) return false;
    if (Number.isFinite(Number(usage.totalTokens))) return true;
    return Number.isFinite(Number(usage.promptTokens)) && Number.isFinite(Number(usage.completionTokens));
  });
  const revisionPrompt = num(raw.revisionPromptTokens);
  const revisionCompletion = num(raw.revisionCompletionTokens);
  const revisionTotal = num(raw.revisionTokens);
  const checks = {
    hasRoundUsages: ru.length > 0,
    roundCountMatchesSteps: ru.length === steps.length,
    usageFieldsValid: fieldsValid,
    promptMatches: prompt === revisionPrompt,
    completionMatches: completion === revisionCompletion,
    totalMatches: prompt + completion === revisionTotal,
    totalFieldMatches: totalFromFields === revisionTotal,
    revisionAddsUp: revisionPrompt + revisionCompletion === revisionTotal,
    includesReviewFlag: raw.revisionTokensIncludesReview === true,
  };
  return {
    ok: Object.values(checks).every(Boolean),
    checks,
    entries: ru.length,
    steps: steps.length,
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: prompt + completion,
    revisionPromptTokens: revisionPrompt,
    revisionCompletionTokens: revisionCompletion,
    revisionTokens: revisionTotal,
  };
}

function normalizeTool(tool = {}) {
  const out = { name: tool.name, invalid: !!tool.invalid };
  for (const key of ['page', 'action', 'variantId', 'blockId', 'afterLines', 'id', 'reason']) {
    if (tool[key] !== undefined) out[key] = tool[key];
  }
  return out;
}

function normalizeRow(batch, raw, batchCalls) {
  const meta = CASE_BY_ID[raw.id] ?? {
    id: raw.id,
    title: raw.id,
    heading: '',
    language: 'typescript',
    languageLabel: LANG_LABEL.typescript,
    fileName: '',
    knowledgeIds: [],
    honestyRequiredCount: 0,
  };
  const rowCalls = batchCalls.filter((call) => call.rowRef === raw.rowRef);
  const stepCalls = rowCalls.filter((call) => call.kind === 'step');
  const reviewCalls = rowCalls.filter((call) => call.kind === 'review');
  const steps = Array.isArray(raw.steps) ? raw.steps : [];
  const toolsByStep = steps.map((step, index) => ({
    round: index + 1,
    phase: step.stepPhase ?? null,
    finishReason: step.finishReason ?? null,
    tools: (step.tools ?? []).map(normalizeTool),
    chars: step.chars ?? null,
    ms: step.ms ?? null,
    usage: step.usage ?? null,
    rejectedFinish: !!step.rejectedFinish,
  }));
  const toolSequence = toolsByStep.flatMap((step) => step.tools.map((tool) => tool.name));
  const allTools = toolsByStep.flatMap((step) => step.tools);
  const previewCalls = toolSequence.filter((name) => name === 'preview_variants').length;
  const previewAdoptions = allTools.filter((tool) => tool.name === 'checkpoint' && tool.action === 'apply_variant' && !tool.invalid).length;
  const delegateReviewCalls = toolSequence.filter((name) => name === 'delegate_review').length;
  const delegateOfferedSteps = stepCalls.filter((call) => Array.isArray(call.tools) && call.tools.includes('delegate_review')).length;
  const final = checksSnapshot(raw.final?.checks ?? {});
  const initial = checksSnapshot(raw.initial?.checks ?? {});
  const roundUsage = roundUsageCheck(raw);
  const api = raw.apiUsage ?? {};
  const apiUsageOk = !!api.revision &&
    num(api.revision.totalTokens) === num(raw.revisionTokens) &&
    num(api.revision.requests) === steps.length &&
    num(api.revision.promptTokens) === num(raw.revisionPromptTokens) &&
    num(api.revision.completionTokens) === num(raw.revisionCompletionTokens) &&
    num(api.rowPhysicalRequests) === steps.length;
  const verifyOk = raw.verifyCodeGrounding?.ok ?? final.groundingOk;
  const verifyIssues = raw.verifyCodeGrounding?.issues ?? final.groundingIssues ?? [];
  return {
    model: raw.model,
    modelKey: MODEL_META[raw.model]?.key ?? raw.model,
    modelLabel: MODEL_META[raw.model]?.label ?? raw.model,
    modelShort: MODEL_META[raw.model]?.short ?? raw.model,
    batchId: batch.id,
    batchRole: batch.role,
    batchRoleLabel: roleLabelOf(batch),
    caseId: raw.id,
    caseTitle: meta.title,
    caseHeading: meta.heading,
    language: meta.language,
    languageLabel: meta.languageLabel,
    fileName: meta.fileName,
    arena: raw.arm ?? null,
    draftSource: raw.draftSource ?? null,
    draftFrozen: raw.draftFrozen === true,
    draftRun: raw.draftRun ?? null,
    draftHash: raw.draftHash ?? null,
    draftKey: raw.draftKey ?? null,
    exit: raw.exit ?? null,
    normalSubmit: raw.exit === 'completed',
    note: raw.note ?? null,
    error: raw.error ?? null,
    summary: raw.summary ?? null,
    rounds: steps.length,
    stepCalls: stepCalls.length,
    reviewCalls: reviewCalls.length,
    toolsByStep,
    toolSequence,
    toolSequenceCompressed: compressTools(toolSequence),
    decisions: (raw.decisions ?? []).map((d) => ({
      round: d.round,
      tool: d.tool,
      status: d.status,
      changed: !!d.changed,
      commits: num(d.commits),
      ...(d.reason ? { reason: d.reason } : {}),
    })),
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
      apiUsageOk,
    },
    review: {
      offeredTool: delegateOfferedSteps > 0,
      offeredSteps: delegateOfferedSteps,
      stepCalls: stepCalls.length,
      calls: reviewCalls.length,
      delegateReviewCalls,
      manualReviewCalls: num(raw.manualReviewCalls),
      requests: raw.reviewRequests ?? [],
      reviews: raw.reviews ?? [],
    },
    preview: {
      calls: previewCalls,
      adoptions: previewAdoptions,
      adoptedTools: allTools.filter((tool) => tool.name === 'checkpoint' && tool.action === 'apply_variant'),
    },
    roundUsage,
    roundUsages: (raw.roundUsages ?? []).map((u) => ({
      round: u.round,
      toolNames: u.toolNames ?? [],
      promptTokens: num(u.usage?.promptTokens),
      completionTokens: num(u.usage?.completionTokens),
    })),
    verifyCodeGrounding: { ok: !!verifyOk, issues: verifyIssues },
    grounding: {
      verifyOk: !!verifyOk,
      verifyIssues,
      finalOk: final.groundingOk,
      finalIssues: final.groundingIssues,
      refBlockAccuracy: final.refBlockAccuracy,
      anchorCoverage: final.anchorCoverage,
    },
    codeFidelity: raw.codeFidelity ?? null,
    apiUsage: raw.apiUsage ?? null,
    deck: raw.deck ?? null,
  };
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

function summarizeBatch(batch, rows) {
  const data = batch.data;
  const calls = Array.isArray(data.calls) ? data.calls : [];
  const rawRows = data.rows;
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
  const reasoningTokens = sum(Object.values(byKind), (k) => k.reasoningTokens);
  const errors = sum(Object.values(byKind), (k) => k.errors);
  const truncations = sum(Object.values(byKind), (k) => k.truncations);
  const retries = sum(Object.values(byKind), (k) => k.retries);
  const rowRevisionPrompt = sum(rawRows, (r) => r.revisionPromptTokens);
  const rowRevisionCompletion = sum(rawRows, (r) => r.revisionCompletionTokens);
  const rowRevisionTotal = sum(rawRows, (r) => r.revisionTokens);
  const rowReviewTotal = sum(rawRows, (r) => r.apiUsage?.review?.totalTokens);
  const drafts = (data.drafts ?? []).map((d) => ({
    id: d.id,
    model: d.model ?? null,
    hash: d.hash ?? null,
    requests: num(d.requests),
    promptTokens: num(d.promptTokens ?? d.usage?.promptTokens),
    completionTokens: num(d.completionTokens ?? d.usage?.completionTokens),
    totalTokens: num(d.totalTokens ?? (num(d.usage?.promptTokens) + num(d.usage?.completionTokens))),
    errors: num(d.errors),
    providerModel: d.providerModel ?? null,
    latencyMs: d.latencyMs ?? null,
    gapRetries: d.gapRetries ?? null,
    draftSource: d.draftSource ?? null,
  }));
  const draftRowsTotal = sum(drafts, (d) => d.totalTokens);
  const rowDraftApiTotal = sum(rawRows, (r) => r.apiUsage?.draft?.totalTokens);
  const expectedRevisionTotal = byKind.step.totalTokens + byKind.review.totalTokens;
  const rowInvalidTools = rows.filter((r) => r.batchId === batch.id).flatMap((r) => r.toolsByStep.flatMap((s) => s.tools)).filter((t) => t.invalid).length;
  const delegateOfferedSteps = rows.filter((r) => r.batchId === batch.id).reduce((acc, r) => acc + r.review.offeredSteps, 0);
  const delegateReviewCalls = rows.filter((r) => r.batchId === batch.id).reduce((acc, r) => acc + r.review.delegateReviewCalls, 0);
  const previewCalls = rows.filter((r) => r.batchId === batch.id).reduce((acc, r) => acc + r.preview.calls, 0);
  const previewAdoptions = rows.filter((r) => r.batchId === batch.id).reduce((acc, r) => acc + r.preview.adoptions, 0);
  return {
    id: batch.id,
    model: batch.model,
    modelLabel: MODEL_META[batch.model]?.label ?? batch.model,
    role: batch.role,
    roleLabel: roleLabelOf(batch),
    started: batch.started,
    finished: batch.finished,
    thinking: data.thinking ?? null,
    cases: batchCases(batch),
    caseCount: batchCases(batch).length,
    arms: data.arms ?? [],
    modes: { delegateReview: data.delegateReviewModes ?? null, autoReviewGate: data.autoReviewGateModes ?? null },
    concurrency: data.concurrency ?? null,
    maxCalls: data.maxCalls ?? null,
    draftRun: data.draftRun ?? null,
    transport: data.transport ?? null,
    policy: data.policy ?? null,
    rows: rawRows.length,
    calls: calls.length,
    physicalDraftCalls: byKind.draft.requests,
    physicalStepCalls: byKind.step.requests,
    physicalReviewCalls: byKind.review.requests,
    byKind,
    promptTokens,
    completionTokens,
    totalTokens,
    cachedPromptTokens,
    reasoningTokens,
    errors,
    truncations,
    retries,
    rowErrors: rawRows.filter((r) => r.error).length,
    invalidToolCalls: rowInvalidTools,
    delegateOfferedSteps,
    delegateReviewCalls,
    previewCalls,
    previewAdoptions,
    exits: countMap(rawRows.map((r) => r.exit)),
    drafts,
    draftRows: drafts.length,
    draftRowsTotal,
    rowDraftApiTotal,
    rowRevisionTokens: {
      promptTokens: rowRevisionPrompt,
      completionTokens: rowRevisionCompletion,
      totalTokens: rowRevisionTotal,
      reviewTokens: rowReviewTotal,
      includesReview: rawRows.every((r) => r.revisionTokensIncludesReview === true),
    },
    reconciliation: {
      expectedRevisionTotal,
      rowRevisionTotal,
      matches: rowRevisionTotal === expectedRevisionTotal &&
        rowRevisionPrompt === byKind.step.promptTokens + byKind.review.promptTokens &&
        rowRevisionCompletion === byKind.step.completionTokens + byKind.review.completionTokens,
      totalMatches: totalTokens === promptTokens + completionTokens,
      draftArrayMatches: draftRowsTotal === byKind.draft.totalTokens,
      apiUsageRowsMatch: rows.filter((r) => r.batchId === batch.id).every((r) => r.revision.apiUsageOk),
      roundUsagesRowsMatch: rows.filter((r) => r.batchId === batch.id).every((r) => r.roundUsage.ok),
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
  for (const usage of Object.values(byKind)) usage.totalTokens = usage.promptTokens + usage.completionTokens;
  const promptTokens = sum(Object.values(byKind), (k) => k.promptTokens);
  const completionTokens = sum(Object.values(byKind), (k) => k.completionTokens);
  const totalTokens = promptTokens + completionTokens;
  const rowRevision = {
    promptTokens: sum(ledgers, (l) => l.rowRevisionTokens.promptTokens),
    completionTokens: sum(ledgers, (l) => l.rowRevisionTokens.completionTokens),
    totalTokens: sum(ledgers, (l) => l.rowRevisionTokens.totalTokens),
    reviewTokens: sum(ledgers, (l) => l.rowRevisionTokens.reviewTokens),
    includesReview: ledgers.every((l) => l.rowRevisionTokens.includesReview),
  };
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
    invalidToolCalls: sum(ledgers, (l) => l.invalidToolCalls),
    delegateOfferedSteps: sum(ledgers, (l) => l.delegateOfferedSteps),
    delegateReviewCalls: sum(ledgers, (l) => l.delegateReviewCalls),
    previewCalls: sum(ledgers, (l) => l.previewCalls),
    previewAdoptions: sum(ledgers, (l) => l.previewAdoptions),
    rowRevisionTokens: rowRevision,
    reconciliation: {
      allMatch: ledgers.every((l) => l.reconciliation.matches && l.reconciliation.totalMatches),
      revisionMatchesPhysical: rowRevision.totalTokens === byKind.step.totalTokens + byKind.review.totalTokens &&
        rowRevision.promptTokens === byKind.step.promptTokens + byKind.review.promptTokens &&
        rowRevision.completionTokens === byKind.step.completionTokens + byKind.review.completionTokens,
      allRowsRoundUsagesMatch: ledgers.every((l) => l.reconciliation.roundUsagesRowsMatch),
      allRowsApiUsageMatch: ledgers.every((l) => l.reconciliation.apiUsageRowsMatch),
      cacheNoteOnly: true,
    },
  };
}

function rowBrief(row) {
  return {
    model: row.model,
    batchId: row.batchId,
    exit: row.exit,
    normalSubmit: row.normalSubmit,
    note: row.note,
    rounds: row.rounds,
    overall: row.final.overall,
    knowledgeCoverage: row.final.knowledgeCoverage,
    sourceRefAccuracy: row.final.sourceRefAccuracy,
    honestMissingAnnotation: row.final.honestMissingAnnotation,
    layoutHealth: row.final.layoutHealth,
    layoutHealthy: row.final.layoutHealthy,
    hardPass: row.final.hardPass,
    groundingOk: row.final.groundingOk,
    groundingIssues: row.final.groundingIssues,
    knowledge: row.final.knowledge,
    cards: row.layout.cards,
    thinPages: row.layout.thinPages,
    overflowPages: row.layout.overflowPages,
    revisionTokens: row.revision.totalTokens,
    previewCalls: row.preview.calls,
    previewAdoptions: row.preview.adoptions,
    delegateReviewCalls: row.review.delegateReviewCalls,
    toolSequence: row.toolSequence,
    toolSequenceCompressed: row.toolSequenceCompressed,
    roundUsageOk: row.roundUsage.ok,
    verifyCodeGroundingOk: row.verifyCodeGrounding.ok,
    verifyCodeGroundingIssues: row.verifyCodeGrounding.issues,
  };
}

function aggregateRows(rows) {
  const n = rows.length;
  const rate = (predicate) => {
    const count = rows.filter(predicate).length;
    return { count, total: n, rate: n ? round4(count / n) : 0 };
  };
  const revisionTotal = sum(rows, (r) => r.revision.totalTokens);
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
    layout: {
      thinPagesTotal: sum(rows, (r) => r.layout.thinPages.length),
      rowsWithThinPages: rows.filter((r) => r.layout.thinPages.length > 0).length,
      avgThinPages: avg(rows, (r) => r.layout.thinPages.length),
      overflowPagesTotal: sum(rows, (r) => r.layout.overflowPages.length),
      rowsWithOverflow: rows.filter((r) => r.layout.overflowPages.length > 0).length,
      cardsAvg: avg(rows, (r) => r.layout.cards),
    },
    avgRounds: avg(rows, (r) => r.rounds),
    totalRounds: sum(rows, (r) => r.rounds),
    delegateReview: {
      offeredSteps: sum(rows, (r) => r.review.offeredSteps),
      calls: sum(rows, (r) => r.review.delegateReviewCalls),
      rowsWithCalls: rows.filter((r) => r.review.delegateReviewCalls > 0).length,
    },
    preview: {
      calls: sum(rows, (r) => r.preview.calls),
      rowsWithCalls: rows.filter((r) => r.preview.calls > 0).length,
      adoptions: sum(rows, (r) => r.preview.adoptions),
      rowsWithAdoption: rows.filter((r) => r.preview.adoptions > 0).length,
    },
    revision: {
      promptTokens: sum(rows, (r) => r.revision.promptTokens),
      completionTokens: sum(rows, (r) => r.revision.completionTokens),
      totalTokens: revisionTotal,
      avgTotalTokens: n ? Math.round(revisionTotal / n) : 0,
      includesReviewAll: rows.every((r) => r.revision.includesReview),
    },
    groundingFailures: rows.filter((r) => !r.final.groundingOk).map((r) => ({
      caseId: r.caseId,
      issues: r.final.groundingIssues,
      sourceRefAccuracy: r.final.sourceRefAccuracy,
      refBlockAccuracy: r.final.refBlockAccuracy,
      anchorCoverage: r.final.anchorCoverage,
    })),
  };
}

function buildDelta(ds, gpt) {
  return {
    normalSubmitRate: round4(gpt.normalSubmit.rate - ds.normalSubmit.rate),
    knowledgeCoverage: round4(gpt.scores.knowledgeCoverage - ds.scores.knowledgeCoverage),
    sourceRefAccuracy: round4(gpt.scores.sourceRefAccuracy - ds.scores.sourceRefAccuracy),
    honestMissingAnnotation: round4(gpt.scores.honestMissingAnnotation - ds.scores.honestMissingAnnotation),
    layoutHealth: round4(gpt.scores.layoutHealth - ds.scores.layoutHealth),
    overall: round4(gpt.scores.overall - ds.scores.overall),
    groundingOkRate: round4(gpt.scores.groundingOk.rate - ds.scores.groundingOk.rate),
    layoutHealthyRate: round4(gpt.scores.layoutHealthy.rate - ds.scores.layoutHealthy.rate),
    hardPassRate: round4(gpt.scores.hardPass.rate - ds.scores.hardPass.rate),
    avgThinPages: round4(gpt.layout.avgThinPages - ds.layout.avgThinPages),
    avgRounds: round4(gpt.avgRounds - ds.avgRounds),
    delegateReviewCalls: gpt.delegateReview.calls - ds.delegateReview.calls,
    delegateOfferedSteps: gpt.delegateReview.offeredSteps - ds.delegateReview.offeredSteps,
    previewCalls: gpt.preview.calls - ds.preview.calls,
    previewAdoptions: gpt.preview.adoptions - ds.preview.adoptions,
    revisionTotalTokens: gpt.revision.totalTokens - ds.revision.totalTokens,
    revisionAvgTokens: round4(gpt.revision.avgTotalTokens - ds.revision.avgTotalTokens),
  };
}

function buildToolUsage(rows) {
  const callCounts = {};
  const rowCounts = {};
  for (const row of rows) {
    for (const tool of row.toolSequence) callCounts[tool] = (callCounts[tool] ?? 0) + 1;
    for (const tool of new Set(row.toolSequence)) rowCounts[tool] = (rowCounts[tool] ?? 0) + 1;
  }
  return {
    totalCallsByTool: sortObject(callCounts),
    rowsUsingTool: sortObject(rowCounts),
  };
}

function buildPairing(batchLedgers, dsBatches, gptBatches, allRows) {
  const issues = [];
  const dsRows = allRows.filter((r) => r.model === MODEL_FLASH);
  const gptRows = allRows.filter((r) => r.model === MODEL_GPT);
  const dsByCase = new Map(dsRows.map((r) => [r.caseId, r]));
  const gptByCase = new Map(gptRows.map((r) => [r.caseId, r]));
  const batchById = new Map([...dsBatches, ...gptBatches].map((b) => [b.id, b]));
  const pairs = [];
  for (const meta of CASE_META) {
    const ds = dsByCase.get(meta.id);
    const gpt = gptByCase.get(meta.id);
    if (!ds || !gpt) {
      issues.push(`${meta.id}: 缺少 ${!ds ? 'Flash' : 'GPT-6.3'} 行`);
      continue;
    }
    const dsBatch = batchById.get(ds.batchId);
    const gptBatch = batchById.get(gpt.batchId);
    const dsDraftCalls = (dsBatch?.data.calls ?? []).filter((call) => call.kind === 'draft' && call.id === meta.id);
    const dsDraftEntries = (dsBatch?.data.drafts ?? []).filter((d) => d.id === meta.id);
    const gptDraftCalls = (gptBatch?.data.calls ?? []).filter((call) => call.kind === 'draft' && call.id === meta.id);
    const gptDraftEntries = (gptBatch?.data.drafts ?? []).filter((d) => d.id === meta.id);
    const sameDraft = !!ds.draftHash && ds.draftHash === gpt.draftHash;
    const gptDraftFrozen = gpt.draftFrozen === true;
    const gptDraftRunMatches = gpt.draftRun === ds.batchId;
    const dsDraftCallCount = dsDraftCalls.length;
    const gptDraftCallCount = gptDraftCalls.length;
    if (!sameDraft) issues.push(`${meta.id}: 双模型 draftHash 不一致`);
    if (!gptDraftFrozen) issues.push(`${meta.id}: GPT 行 draftFrozen 不为 true`);
    if (!gptDraftRunMatches) issues.push(`${meta.id}: GPT draftRun=${gpt.draftRun ?? 'null'} 未指向 DS 批次 ${ds.batchId}`);
    if (dsDraftCallCount !== 1 || dsDraftEntries.length !== 1) issues.push(`${meta.id}: DS 物理 draft 请求/草稿条目不是 1`);
    if (gptDraftCallCount !== 0 || gptDraftEntries.length !== 0) issues.push(`${meta.id}: GPT 出现物理 draft 请求或草稿条目`);
    pairs.push({
      caseId: meta.id,
      caseTitle: meta.title,
      language: meta.language,
      languageLabel: meta.languageLabel,
      fileName: meta.fileName,
      draftHash: ds.draftHash,
      sameDraft,
      dsBatchId: ds.batchId,
      gptBatchId: gpt.batchId,
      dsDraftCallCount,
      dsDraftEntryCount: dsDraftEntries.length,
      gptDraftCallCount,
      gptDraftEntryCount: gptDraftEntries.length,
      gptDraftFrozen,
      gptDraftRun: gpt.draftRun,
      gptDraftRunMatches,
      gptDraftSource: gpt.draftSource,
      dsExit: ds.exit,
      gptExit: gpt.exit,
      dsOverall: ds.final.overall,
      gptOverall: gpt.final.overall,
      deltaOverall: round4(gpt.final.overall - ds.final.overall),
    });
  }
  const dsLedgers = batchLedgers.filter((l) => l.model === MODEL_FLASH);
  const gptLedgers = batchLedgers.filter((l) => l.model === MODEL_GPT);
  const dsPhysicalDraftRequests = sum(dsLedgers, (l) => l.byKind.draft.requests);
  const dsDraftRows = sum(dsLedgers, (l) => l.draftRows);
  const gptPhysicalDraftRequests = sum(gptLedgers, (l) => l.byKind.draft.requests);
  const gptDraftRows = sum(gptLedgers, (l) => l.draftRows);
  if (dsPhysicalDraftRequests !== CASE_ORDER.length || dsDraftRows !== CASE_ORDER.length) {
    issues.push(`DS 物理 draft 请求 ${dsPhysicalDraftRequests} / 草稿 ${dsDraftRows} 与案件数 ${CASE_ORDER.length} 不一致`);
  }
  if (gptPhysicalDraftRequests !== 0 || gptDraftRows !== 0) {
    issues.push(`GPT 物理 draft 请求 ${gptPhysicalDraftRequests} / 草稿 ${gptDraftRows} 不为 0`);
  }
  if (!gptRows.every((r) => r.draftFrozen === true)) issues.push('存在未冻结初稿的 GPT 行');

  const roundFailures = allRows.filter((r) => !r.roundUsage.ok).map((r) => ({
    model: r.model,
    caseId: r.caseId,
    checks: r.roundUsage.checks,
  }));
  const rowsAddUp = allRows.filter((r) => r.revision.promptTokens + r.revision.completionTokens === r.revision.totalTokens).length;
  const apiUsageRowsOk = allRows.filter((r) => r.revision.apiUsageOk).length;
  const batchRevisionOk = batchLedgers.every((l) => l.reconciliation.matches);
  return {
    pairs,
    caseCount: pairs.length,
    matchCount: pairs.filter((p) => p.sameDraft).length,
    allDraftsMatch: pairs.length === CASE_ORDER.length && pairs.every((p) => p.sameDraft),
    allFrozen: pairs.length === CASE_ORDER.length && pairs.every((p) => p.gptDraftFrozen && p.gptDraftRunMatches),
    allPaired: issues.length === 0 && pairs.length === CASE_ORDER.length &&
      pairs.every((p) => p.sameDraft && p.gptDraftFrozen && p.gptDraftRunMatches && p.dsDraftCallCount === 1 && p.gptDraftCallCount === 0),
    dsPhysicalDraftRequests,
    dsDraftRows,
    gptPhysicalDraftRequests,
    gptDraftRows,
    roundUsages: {
      matched: allRows.length - roundFailures.length,
      total: allRows.length,
      allMatch: roundFailures.length === 0,
      failures: roundFailures,
    },
    revisionTokens: {
      rows: allRows.length,
      rowsAddUp,
      allRowsAddUp: rowsAddUp === allRows.length,
      apiUsageRowsOk,
      allApiUsageRowsOk: apiUsageRowsOk === allRows.length,
      batchPhysicalMatches: batchRevisionOk,
      allBatchPhysicalMatch: batchRevisionOk,
      includesReviewRows: allRows.filter((r) => r.revision.includesReview).length,
      allIncludesReview: allRows.every((r) => r.revision.includesReview),
    },
    issues,
  };
}

function buildGapAnalysis(allRows) {
  const dsByCase = new Map(allRows.filter((r) => r.model === MODEL_FLASH).map((r) => [r.caseId, r]));
  const gptByCase = new Map(allRows.filter((r) => r.model === MODEL_GPT).map((r) => [r.caseId, r]));
  const allGaps = CASE_META.map((meta, order) => {
    const ds = dsByCase.get(meta.id);
    const gpt = gptByCase.get(meta.id);
    if (!ds || !gpt) return null;
    const delta = round4(gpt.final.overall - ds.final.overall);
    return {
      caseId: meta.id,
      title: meta.title,
      language: meta.language,
      languageLabel: meta.languageLabel,
      order,
      dsOverall: ds.final.overall,
      gptOverall: gpt.final.overall,
      delta,
      absDelta: Math.abs(delta),
    };
  }).filter(Boolean);
  const sorted = [...allGaps].sort((a, b) => b.absDelta - a.absDelta || a.order - b.order);
  return {
    top: sorted.slice(0, 2).map(({ order, absDelta, ...rest }) => rest),
    all: allGaps.map(({ order, absDelta, ...rest }) => rest),
  };
}

function buildLedgerSummary(batchLedgers) {
  const dsLedgers = batchLedgers.filter((l) => l.model === MODEL_FLASH);
  const gptLedgers = batchLedgers.filter((l) => l.model === MODEL_GPT);
  const total = combineLedgers(batchLedgers);
  const ds = combineLedgers(dsLedgers);
  const gpt = combineLedgers(gptLedgers);
  const dsDraftTokens = ds.byKind.draft.totalTokens;
  const dsRevisionTokens = ds.rowRevisionTokens.totalTokens;
  const gptRevisionTokens = gpt.rowRevisionTokens.totalTokens;
  const closureSum = dsDraftTokens + dsRevisionTokens + gptRevisionTokens;
  const closed = closureSum === total.totalTokens &&
    total.totalTokens === total.promptTokens + total.completionTokens &&
    dsRevisionTokens === ds.byKind.step.totalTokens + ds.byKind.review.totalTokens &&
    gptRevisionTokens === gpt.byKind.step.totalTokens + gpt.byKind.review.totalTokens;
  return {
    batches: batchLedgers,
    byModel: {
      deepseekFlash: ds,
      gpt63: gpt,
    },
    total,
    closure: {
      dsDraftTokens,
      dsRevisionTokens,
      gptRevisionTokens,
      sum: closureSum,
      totalLedgerTokens: total.totalTokens,
      closed,
      formula: `${fmtInt(dsDraftTokens)} + ${fmtInt(dsRevisionTokens)} + ${fmtInt(gptRevisionTokens)} = ${fmtInt(closureSum)}；账本总 Token = ${fmtInt(total.totalTokens)}`,
    },
  };
}

function buildSelfBootstrap(allRows) {
  const caseId = 'ts-exploration-context';
  const meta = CASE_BY_ID[caseId];
  const ds = allRows.find((r) => r.model === MODEL_FLASH && r.caseId === caseId) ?? null;
  const gpt = allRows.find((r) => r.model === MODEL_GPT && r.caseId === caseId) ?? null;
  return {
    caseId,
    title: meta?.title ?? caseId,
    fileName: meta?.fileName ?? 'exploration-context.ts',
    sourceFacts: [
      'packages/shared/src/exploration-context.ts 第 7 行 MAX_EXPLORATION_CHARS = 64_000，第 8 行 RECENT_TURNS = 2；第 355-362 行按 MAX_EXPLORATION_CHARS 计算 reviewReserve / compactReview 保底。',
      '第 105-120 行 pairResults 用 toolCallId 建立索引并按调用顺序重排结果，校验失败直接抛错；第 143-147 行 succeeded 判定工具结果是否有效。',
      '第 244-266 行 expirePreview / expireReview 通过 STALE_VARIANTS / STALE_REVIEW 折叠旧结果并保持工具调用配对；调用方 runner.ts 不在本文件内。',
    ],
    deepseekFlash: ds ? rowBrief(ds) : null,
    gpt63: gpt ? rowBrief(gpt) : null,
  };
}

function buildConclusion({ overall, byLanguage, ledger, pairing, allRows, selfBootstrap }) {
  const ds = overall.deepseekFlash;
  const gp = overall.gpt63;
  const d = overall.delta;
  const dsCached = ledger.byModel.deepseekFlash.cachedPromptTokens;
  const gptCached = ledger.byModel.gpt63.cachedPromptTokens;
  const offeredAll = ds.delegateReview.offeredSteps + gp.delegateReview.offeredSteps;
  const workStepsAll = ds.totalRounds + gp.totalRounds;
  const dsSelf = allRows.find((r) => r.model === MODEL_FLASH && r.caseId === selfBootstrap.caseId);
  const gptSelf = allRows.find((r) => r.model === MODEL_GPT && r.caseId === selfBootstrap.caseId);
  const summary = {
    headline: `同一 Agent Harness 下，10 案配对样本中 GPT-6.3 Astra 平均 overall ${fmtNum(gp.scores.overall)}，高于 DeepSeek Flash 的 ${fmtNum(ds.scores.overall)}（${fmtSigned(d.overall, 4)}）`,
    decision: 'M4 多语言 10 案封板对照：GPT-6.3 Astra 在整体与排版健康维度占优，DeepSeek Flash 在知识规则覆盖上略高；两模型均未完成真实仓库自举案',
    bullets: [
      `整体：GPT-6.3 Astra 平均 overall ${fmtNum(gp.scores.overall)} vs Flash ${fmtNum(ds.scores.overall)}（${fmtSigned(d.overall, 4)}）；正常提交率 ${rateText(gp.normalSubmit.count, gp.rows)} vs ${rateText(ds.normalSubmit.count, ds.rows)}（${fmtSignedPct(d.normalSubmitRate)}）。`,
      `四维结构：Flash 关键知识覆盖 ${fmtNum(ds.scores.knowledgeCoverage)} vs GPT ${fmtNum(gp.scores.knowledgeCoverage)}（${fmtSigned(d.knowledgeCoverage, 4)}），源码引用准确率 ${fmtNum(ds.scores.sourceRefAccuracy)} vs ${fmtNum(gp.scores.sourceRefAccuracy)}（${fmtSigned(d.sourceRefAccuracy, 4)}）；GPT 诚实缺失标注 ${fmtNum(gp.scores.honestMissingAnnotation)} vs Flash ${fmtNum(ds.scores.honestMissingAnnotation)}（${fmtSigned(d.honestMissingAnnotation, 4)}），物理布局健康 ${fmtNum(gp.scores.layoutHealth)} vs ${fmtNum(ds.scores.layoutHealth)}（${fmtSigned(d.layoutHealth, 4)}）；groundingOk 均为 ${rateText(ds.scores.groundingOk.count, ds.rows)} vs ${rateText(gp.scores.groundingOk.count, gp.rows)}。`,
      `物理版面：Flash layoutHealthy ${rateText(ds.scores.layoutHealthy.count, ds.rows)}、平均每行偏空页 ${fmtNum(ds.layout.avgThinPages)}（共 ${ds.layout.thinPagesTotal} 页）；GPT layoutHealthy ${rateText(gp.scores.layoutHealthy.count, gp.rows)}、平均每行偏空页 ${fmtNum(gp.layout.avgThinPages)}（共 ${gp.layout.thinPagesTotal} 页）；两者 hardPass 均为 ${rateText(ds.scores.hardPass.count, ds.rows)} vs ${rateText(gp.scores.hardPass.count, gp.rows)}。`,
      `工具与审查：两模型主动 delegate_review 调用均为 0 次（工作轮工具暴露合计 ${offeredAll}/${workStepsAll}，Flash ${ds.delegateReview.offeredSteps}/${ds.totalRounds}、GPT ${gp.delegateReview.offeredSteps}/${gp.totalRounds}）；preview_variants Flash ${ds.preview.calls} 次/采纳 ${ds.preview.adoptions} 次，GPT ${gp.preview.calls} 次/采纳 ${gp.preview.adoptions} 次；平均轮数 Flash ${fmtNum(ds.avgRounds)} vs GPT ${fmtNum(gp.avgRounds)}。`,
      `成本：修版总 Token Flash ${fmtInt(ds.revision.totalTokens)}（均 ${fmtInt(ds.revision.avgTotalTokens)}/行） vs GPT ${fmtInt(gp.revision.totalTokens)}（均 ${fmtInt(gp.revision.avgTotalTokens)}/行）；另 Flash 冻结初稿阶段消耗 draft ${fmtInt(ledger.closure.dsDraftTokens)} Token（10 次请求），GPT 复用冻结初稿为 0 次 draft。缓存命中输入 Token Flash ${fmtInt(dsCached)} / GPT ${fmtInt(gptCached)}（仅备注，不扣减）。`,
      `分语言：Java（7 案）平均 overall GPT ${fmtNum(byLanguage.java.gpt63.scores.overall)} vs Flash ${fmtNum(byLanguage.java.deepseekFlash.scores.overall)}（${fmtSigned(byLanguage.java.delta.overall, 4)}）；TypeScript/TSX（3 案）GPT ${fmtNum(byLanguage.typescript.gpt63.scores.overall)} vs Flash ${fmtNum(byLanguage.typescript.deepseekFlash.scores.overall)}（${fmtSigned(byLanguage.typescript.delta.overall, 4)}）。`,
    ],
    boundaries: [
      `真实仓库自举案 ${selfBootstrap.caseId} 两模型均以 needs_input 结束：Flash note="${dsSelf?.note ?? ''}"；GPT note="${gptSelf?.note ?? ''}"。两模型均未通过 hardPass 与 groundingOk，Flash 偏空 ${dsSelf?.layout.thinPages.length ?? 0} 页/溢出 ${dsSelf?.layout.overflowPages.length ?? 0} 页，GPT 偏空 ${gptSelf?.layout.thinPages.length ?? 0} 页/溢出 ${gptSelf?.layout.overflowPages.length ?? 0} 页。`,
      'GPT 在自举案中对 expirePreview/expireReview 使用 split_code 拆成 244-251 与 252-266 两段；br 代码块（244-251）末尾多包含一个空行，被 verifyCodeGrounding 判为 SOURCE_REF_CODE_MISMATCH，而 Flash 的 reference 块均未出现片段不一致（但 anchorCoverage 仍不足）。',
      '关键知识覆盖由确定性关键词/正则规则对可见正文打分，对措辞敏感；本次 Flash 在 lock-release-boundary 的 releaseBoundary/missingRenewal、GPT 在 tx-self-invocation 的 requiresNewNotApplied/sameClassEntryNoTransaction 等规则上存在“语义已触及但措辞未命中”的情况，解读知识分数时需同时核对正文。',
      'delegate_review 在两模型全部工作轮请求中已暴露但 0 次调用，live 审查质量、误报率与返工成本没有真实样本；preview_variants 使用稀疏（Flash 4 次 0 采纳、GPT 1 次 1 采纳）。',
      '两模型各 10 条配对轨迹，样本量有限；本报告为同一 Harness 下的离线对账与描述性对比，不做统计显著性外推。',
    ],
  };
  return summary;
}

function publicRow(row) {
  const { deck, ...rest } = row;
  return rest;
}

function buildReport(dsRunIds, gptRunIds) {
  const dsBatches = loadBatches(dsRunIds, MODEL_FLASH);
  const gptBatches = loadBatches(gptRunIds, MODEL_GPT);
  const allBatches = [...dsBatches, ...gptBatches];

  const unsortedRows = [];
  for (const batch of allBatches) {
    const calls = Array.isArray(batch.data.calls) ? batch.data.calls : [];
    for (const raw of batch.data.rows) unsortedRows.push(normalizeRow(batch, raw, calls));
  }
  const rowByModelCase = new Map(unsortedRows.map((row) => [`${row.model}|${row.caseId}`, row]));
  const orderedRows = [];
  for (const caseId of CASE_ORDER) {
    for (const model of [MODEL_FLASH, MODEL_GPT]) {
      const row = rowByModelCase.get(`${model}|${caseId}`);
      if (row) orderedRows.push(row);
    }
  }
  for (const row of unsortedRows) {
    if (!orderedRows.includes(row)) orderedRows.push(row);
  }

  const batchLedgers = allBatches.map((batch) => summarizeBatch(batch, orderedRows));
  const dsRows = orderedRows.filter((r) => r.model === MODEL_FLASH);
  const gptRows = orderedRows.filter((r) => r.model === MODEL_GPT);
  const aggregateFor = (rows, model) => aggregateRows(rows);
  const overall = {
    deepseekFlash: aggregateFor(dsRows, MODEL_FLASH),
    gpt63: aggregateFor(gptRows, MODEL_GPT),
  };
  overall.delta = buildDelta(overall.deepseekFlash, overall.gpt63);

  const byLanguage = {};
  for (const lang of ['java', 'typescript']) {
    const dsLang = dsRows.filter((r) => r.language === lang);
    const gptLang = gptRows.filter((r) => r.language === lang);
    const dsAgg = aggregateRows(dsLang);
    const gptAgg = aggregateRows(gptLang);
    byLanguage[lang] = {
      language: lang,
      languageLabel: LANG_LABEL[lang],
      cases: CASE_META.filter((c) => c.language === lang).map((c) => c.id),
      deepseekFlash: dsAgg,
      gpt63: gptAgg,
      delta: buildDelta(dsAgg, gptAgg),
    };
  }

  const pairing = buildPairing(batchLedgers, dsBatches, gptBatches, orderedRows);
  const ledger = buildLedgerSummary(batchLedgers);
  const toolUsage = {
    deepseekFlash: buildToolUsage(dsRows),
    gpt63: buildToolUsage(gptRows),
  };
  const gapAnalysis = buildGapAnalysis(orderedRows);
  const selfBootstrap = buildSelfBootstrap(orderedRows);
  const conclusion = buildConclusion({ overall, byLanguage, ledger, pairing, allRows: orderedRows, selfBootstrap });

  const cases = CASE_META.map((meta) => {
    const ds = rowByModelCase.get(`${MODEL_FLASH}|${meta.id}`);
    const gpt = rowByModelCase.get(`${MODEL_GPT}|${meta.id}`);
    return {
      caseId: meta.id,
      title: meta.title,
      heading: meta.heading,
      language: meta.language,
      languageLabel: meta.languageLabel,
      fileName: meta.fileName,
      draftHash: ds?.draftHash ?? null,
      sameDraft: !!ds && !!gpt && ds.draftHash === gpt.draftHash,
      deltaOverall: ds && gpt ? round4(gpt.final.overall - ds.final.overall) : null,
      deepseekFlash: ds ? rowBrief(ds) : null,
      gpt63: gpt ? rowBrief(gpt) : null,
    };
  });

  const summary = {
    schemaVersion: 1,
    reportTitle: 'M4 多语言（7 Java + 3 TypeScript/TSX）10 案双模型封板对照',
    models: {
      deepseekFlash: { id: MODEL_FLASH, label: MODEL_META[MODEL_FLASH].label, thinking: dsBatches[0]?.data.thinking ?? null },
      gpt63: { id: MODEL_GPT, label: MODEL_META[MODEL_GPT].label, thinking: gptBatches[0]?.data.thinking ?? null },
    },
    batches: batchLedgers.map((ledgerItem, idx) => {
      const batch = allBatches[idx];
      return {
        id: ledgerItem.id,
        model: ledgerItem.model,
        modelLabel: ledgerItem.modelLabel,
        role: ledgerItem.role,
        roleLabel: ledgerItem.roleLabel,
        started: ledgerItem.started,
        finished: ledgerItem.finished,
        thinking: batch.data.thinking ?? null,
        cases: ledgerItem.cases,
        caseCount: ledgerItem.caseCount,
        arms: batch.data.arms ?? [],
        modes: {
          delegateReview: batch.data.delegateReviewModes ?? null,
          autoReviewGate: batch.data.autoReviewGateModes ?? null,
        },
        concurrency: batch.data.concurrency ?? null,
        maxCalls: batch.data.maxCalls ?? null,
        draftRun: batch.data.draftRun ?? null,
        transport: batch.data.transport ?? null,
        policy: batch.data.policy ?? null,
        rows: ledgerItem.rows,
        calls: ledgerItem.calls,
        physical: {
          draft: ledgerItem.byKind.draft.requests,
          step: ledgerItem.byKind.step.requests,
          review: ledgerItem.byKind.review.requests,
        },
        ledger: ledgerItem,
      };
    }),
    ledger,
    pairing,
    overall,
    byLanguage,
    cases,
    gapAnalysis,
    selfBootstrap,
    toolUsage,
    conclusion,
    rows: orderedRows.map(publicRow),
  };

  const markdown = renderMarkdown({ summary, orderedRows });
  const html = renderHtml({ summary, orderedRows });
  return { summary, markdown, html, orderedRows };
}

function metricOverallRows(overall) {
  const ds = overall.deepseekFlash;
  const gp = overall.gpt63;
  const d = overall.delta;
  return [
    ['样本行数 n', String(ds.rows), String(gp.rows), `+${gp.rows - ds.rows}`],
    ['正常提交率（exit=completed）', rateText(ds.normalSubmit.count, ds.rows), rateText(gp.normalSubmit.count, gp.rows), fmtSignedPct(d.normalSubmitRate)],
    ['关键知识点覆盖率（均值）', fmtNum(ds.scores.knowledgeCoverage), fmtNum(gp.scores.knowledgeCoverage), fmtSigned(d.knowledgeCoverage, 4)],
    ['源码引用准确率（均值）', fmtNum(ds.scores.sourceRefAccuracy), fmtNum(gp.scores.sourceRefAccuracy), fmtSigned(d.sourceRefAccuracy, 4)],
    ['缺失实现诚实标注（均值）', fmtNum(ds.scores.honestMissingAnnotation), fmtNum(gp.scores.honestMissingAnnotation), fmtSigned(d.honestMissingAnnotation, 4)],
    ['groundingOk', rateText(ds.scores.groundingOk.count, ds.rows), rateText(gp.scores.groundingOk.count, gp.rows), fmtSignedPct(d.groundingOkRate)],
    ['物理布局健康 layoutHealth（均值）', fmtNum(ds.scores.layoutHealth), fmtNum(gp.scores.layoutHealth), fmtSigned(d.layoutHealth, 4)],
    ['layoutHealthy 达成行数', rateText(ds.scores.layoutHealthy.count, ds.rows), rateText(gp.scores.layoutHealthy.count, gp.rows), fmtSignedPct(d.layoutHealthyRate)],
    ['平均偏空页数（每行）', fmtNum(ds.layout.avgThinPages), fmtNum(gp.layout.avgThinPages), fmtSigned(d.avgThinPages, 4)],
    ['无溢出 hardPass', rateText(ds.scores.hardPass.count, ds.rows), rateText(gp.scores.hardPass.count, gp.rows), fmtSignedPct(d.hardPassRate)],
    ['平均 overall', fmtNum(ds.scores.overall), fmtNum(gp.scores.overall), fmtSigned(d.overall, 4)],
    ['平均轮数', fmtNum(ds.avgRounds), fmtNum(gp.avgRounds), fmtSigned(d.avgRounds, 4)],
    ['主动 delegate_review 调用次数', `${ds.delegateReview.calls}（${ds.delegateReview.rowsWithCalls} 行）`, `${gp.delegateReview.calls}（${gp.delegateReview.rowsWithCalls} 行）`, `${d.delegateReviewCalls >= 0 ? '+' : ''}${d.delegateReviewCalls}`],
    ['delegate_review 工作轮暴露次数', String(ds.delegateReview.offeredSteps), String(gp.delegateReview.offeredSteps), `${d.delegateOfferedSteps >= 0 ? '+' : ''}${d.delegateOfferedSteps}`],
    ['preview_variants 调用次数', String(ds.preview.calls), String(gp.preview.calls), `${d.previewCalls >= 0 ? '+' : ''}${d.previewCalls}`],
    ['preview_variants 采纳次数（apply_variant）', String(ds.preview.adoptions), String(gp.preview.adoptions), `${d.previewAdoptions >= 0 ? '+' : ''}${d.previewAdoptions}`],
    ['修版平均 Token（每行）', fmtInt(ds.revision.avgTotalTokens), fmtInt(gp.revision.avgTotalTokens), fmtTokensSigned(d.revisionAvgTokens)],
    ['修版总 Token', fmtInt(ds.revision.totalTokens), fmtInt(gp.revision.totalTokens), fmtTokensSigned(d.revisionTotalTokens)],
    ['退出状态分布', JSON.stringify(ds.exits), JSON.stringify(gp.exits), '—'],
  ];
}

function metricLanguageRows(ds, gp) {
  const df = ds.deepseekFlash;
  const gf = ds.gpt63;
  const tsf = gp.deepseekFlash;
  const tsg = gp.gpt63;
  const dJava = ds.delta;
  const dTs = gp.delta;
  return [
    ['样本行数 n', String(df.rows), String(gf.rows), '—', String(tsf.rows), String(tsg.rows), '—'],
    ['正常提交率', rateText(df.normalSubmit.count, df.rows), rateText(gf.normalSubmit.count, gf.rows), fmtSignedPct(dJava.normalSubmitRate), rateText(tsf.normalSubmit.count, tsf.rows), rateText(tsg.normalSubmit.count, tsg.rows), fmtSignedPct(dTs.normalSubmitRate)],
    ['关键知识点覆盖率', fmtNum(df.scores.knowledgeCoverage), fmtNum(gf.scores.knowledgeCoverage), fmtSigned(dJava.knowledgeCoverage, 4), fmtNum(tsf.scores.knowledgeCoverage), fmtNum(tsg.scores.knowledgeCoverage), fmtSigned(dTs.knowledgeCoverage, 4)],
    ['源码引用准确率', fmtNum(df.scores.sourceRefAccuracy), fmtNum(gf.scores.sourceRefAccuracy), fmtSigned(dJava.sourceRefAccuracy, 4), fmtNum(tsf.scores.sourceRefAccuracy), fmtNum(tsg.scores.sourceRefAccuracy), fmtSigned(dTs.sourceRefAccuracy, 4)],
    ['缺失实现诚实标注', fmtNum(df.scores.honestMissingAnnotation), fmtNum(gf.scores.honestMissingAnnotation), fmtSigned(dJava.honestMissingAnnotation, 4), fmtNum(tsf.scores.honestMissingAnnotation), fmtNum(tsg.scores.honestMissingAnnotation), fmtSigned(dTs.honestMissingAnnotation, 4)],
    ['groundingOk', rateText(df.scores.groundingOk.count, df.rows), rateText(gf.scores.groundingOk.count, gf.rows), fmtSignedPct(dJava.groundingOkRate), rateText(tsf.scores.groundingOk.count, tsf.rows), rateText(tsg.scores.groundingOk.count, tsg.rows), fmtSignedPct(dTs.groundingOkRate)],
    ['物理布局健康 layoutHealth', fmtNum(df.scores.layoutHealth), fmtNum(gf.scores.layoutHealth), fmtSigned(dJava.layoutHealth, 4), fmtNum(tsf.scores.layoutHealth), fmtNum(tsg.scores.layoutHealth), fmtSigned(dTs.layoutHealth, 4)],
    ['layoutHealthy 达成行数', rateText(df.scores.layoutHealthy.count, df.rows), rateText(gf.scores.layoutHealthy.count, gf.rows), fmtSignedPct(dJava.layoutHealthyRate), rateText(tsf.scores.layoutHealthy.count, tsf.rows), rateText(tsg.scores.layoutHealthy.count, tsg.rows), fmtSignedPct(dTs.layoutHealthyRate)],
    ['平均偏空页数', fmtNum(df.layout.avgThinPages), fmtNum(gf.layout.avgThinPages), fmtSigned(dJava.avgThinPages, 4), fmtNum(tsf.layout.avgThinPages), fmtNum(tsg.layout.avgThinPages), fmtSigned(dTs.avgThinPages, 4)],
    ['无溢出 hardPass', rateText(df.scores.hardPass.count, df.rows), rateText(gf.scores.hardPass.count, gf.rows), fmtSignedPct(dJava.hardPassRate), rateText(tsf.scores.hardPass.count, tsf.rows), rateText(tsg.scores.hardPass.count, tsg.rows), fmtSignedPct(dTs.hardPassRate)],
    ['平均 overall', fmtNum(df.scores.overall), fmtNum(gf.scores.overall), fmtSigned(dJava.overall, 4), fmtNum(tsf.scores.overall), fmtNum(tsg.scores.overall), fmtSigned(dTs.overall, 4)],
    ['平均轮数', fmtNum(df.avgRounds), fmtNum(gf.avgRounds), fmtSigned(dJava.avgRounds, 4), fmtNum(tsf.avgRounds), fmtNum(tsg.avgRounds), fmtSigned(dTs.avgRounds, 4)],
    ['主动 delegate_review 调用', String(df.delegateReview.calls), String(gf.delegateReview.calls), `${dJava.delegateReviewCalls >= 0 ? '+' : ''}${dJava.delegateReviewCalls}`, String(tsf.delegateReview.calls), String(tsg.delegateReview.calls), `${dTs.delegateReviewCalls >= 0 ? '+' : ''}${dTs.delegateReviewCalls}`],
    ['preview_variants 调用 / 采纳', `${df.preview.calls} / ${df.preview.adoptions}`, `${gf.preview.calls} / ${gf.preview.adoptions}`, `${dJava.previewCalls >= 0 ? '+' : ''}${dJava.previewCalls} / ${dJava.previewAdoptions >= 0 ? '+' : ''}${dJava.previewAdoptions}`, `${tsf.preview.calls} / ${tsf.preview.adoptions}`, `${tsg.preview.calls} / ${tsg.preview.adoptions}`, `${dTs.previewCalls >= 0 ? '+' : ''}${dTs.previewCalls} / ${dTs.previewAdoptions >= 0 ? '+' : ''}${dTs.previewAdoptions}`],
    ['修版平均 Token', fmtInt(df.revision.avgTotalTokens), fmtInt(gf.revision.avgTotalTokens), fmtTokensSigned(dJava.revisionAvgTokens), fmtInt(tsf.revision.avgTotalTokens), fmtInt(tsg.revision.avgTotalTokens), fmtTokensSigned(dTs.revisionAvgTokens)],
    ['修版总 Token', fmtInt(df.revision.totalTokens), fmtInt(gf.revision.totalTokens), fmtTokensSigned(dJava.revisionTotalTokens), fmtInt(tsf.revision.totalTokens), fmtInt(tsg.revision.totalTokens), fmtTokensSigned(dTs.revisionTotalTokens)],
  ];
}

function caseGapNarrative(caseId, ds, gpt, meta) {
  const dsMiss = meta.knowledgeIds.filter((id) => !ds.final.knowledge[id]);
  const gptMiss = meta.knowledgeIds.filter((id) => !gpt.final.knowledge[id]);
  const base = `初稿同源（draftHash=${String(ds.draftHash).slice(0, 12)}…，初稿 overall ${fmtNum(ds.initial.overall)}）；终稿 Flash overall ${fmtNum(ds.final.overall)}，GPT ${fmtNum(gpt.final.overall)}（Δ ${fmtSigned(round4(gpt.final.overall - ds.final.overall), 4)}）。知识规则 Flash ${meta.knowledgeIds.length - dsMiss.length}/${meta.knowledgeIds.length}${dsMiss.length ? `（未命中：${dsMiss.join(', ')}）` : ''}，GPT ${meta.knowledgeIds.length - gptMiss.length}/${meta.knowledgeIds.length}${gptMiss.length ? `（未命中：${gptMiss.join(', ')}）` : ''}；诚实标注 Flash ${ds.final.honestyMatched}/${ds.final.honestyRequired} vs GPT ${gpt.final.honestyMatched}/${gpt.final.honestyRequired}；布局 Flash layoutHealth=${fmtNum(ds.final.layoutHealth)}（偏空 ${ds.layout.thinPages.length} 页，${ds.layout.cards} 张） vs GPT layoutHealth=${fmtNum(gpt.final.layoutHealth)}（偏空 ${gpt.layout.thinPages.length} 页，${gpt.layout.cards} 张）；轮数 Flash ${ds.rounds} vs GPT ${gpt.rounds}；修版 Tokens Flash ${fmtInt(ds.revision.totalTokens)} vs GPT ${fmtInt(gpt.revision.totalTokens)}。`;
  const notes = {
    'lock-release-boundary': '真实代码事实：InventoryLockService.java 只给出 30 秒 TTL、UUID token、setIfAbsent、判空后通过 eval 调用外部 unlock.lua，类内无续期实现；deduct 虽接收 token 但方法体未使用。两模型均无禁述命中且诚实标注 3/3、sourceRef 与 groundingOk 与 hardPass 均通过；差距主要来自 GPT 命中全部 5 项知识规则并将偏空页清零（9 张卡片、layoutHealthy=true），Flash 的稿件虽已提到外部 Lua、判空与无续期，但未同时命中 releaseBoundary/missingRenewal 规则的全部关键词组合，且残留 2 页偏空（10 张卡片）。',
    'tx-self-invocation': '真实代码事实：OrderPaymentService.java 中 payAndAudit 第 20 行 this 调用 writeAudit、payFromSameClass 第 37 行直接调用 payAndAudit，两处都绕过 Spring 代理；writeAudit 虽标 REQUIRES_NEW 但在第 20 行自调用下不生效，且内部捕获 RuntimeException 未重抛。GPT 把偏空页清零（10 张卡片，layoutHealthy=true）并把诚实标注从 1/2 提到 2/2；Flash 保留 4/5 知识规则但残留 4 页偏空（12 张卡片）且诚实标注 1/2。GPT 正文已说明第 20/37 行直接调用绕过代理，但其措辞未命中 requiresNewNotApplied/sameClassEntryNoTransaction 两条规则，知识覆盖反而降到 2/5；两者都未命中 outerRollbackRollsBackAudit，均无禁述命中。',
  };
  return `${base}${notes[caseId] ? `\n\n${notes[caseId]}` : ''}`;
}

function renderMarkdown({ summary, orderedRows }) {
  const { batches, ledger, pairing, overall, byLanguage, cases, gapAnalysis, selfBootstrap, conclusion } = summary;
  const lines = [];
  lines.push('# M4 多语言（7 Java + 3 TypeScript/TSX）10 案双模型封板对照验收报告');
  lines.push('');
  lines.push('> 本报告由 `scripts/benchmarks/code-suite-report.mjs` 离线聚合 4 个归档批次的 `runs.json` 生成，零网络请求，不包含生成时间戳，`--check` 可逐字节复现；输出前已执行密钥正则扫描。');
  lines.push('');
  lines.push('## 1. 实验设置、批次与配对完整性');
  lines.push('');
  lines.push(`- 模型：DeepSeek Flash（\`${MODEL_FLASH}\`，thinking=\`${summary.models.deepseekFlash.thinking}\`）与 GPT-6.3 Astra（\`${MODEL_GPT}\`，thinking=\`${summary.models.gpt63.thinking}\`）；同一套 Agent Harness、同一套 \`generated-explore\` 策略与评分器。`);
  lines.push('- 配对方式：先用 DeepSeek Flash 生成 10 份初稿（2 案冒烟 + 8 案扩跑），GPT-6.3 Astra 通过 `--draft-run` 严格复用对应冻结初稿，不重新发送 draft 请求。');
  lines.push('- 评分维度：关键知识点覆盖率、源码引用准确率、缺失实现诚实标注、物理布局健康（0/1）；`overall` 为四维算术平均。');
  lines.push('');
  lines.push('### 1.1 批次配置');
  lines.push('');
  lines.push(mdTable(
    ['模型/角色', '批次目录', 'thinking', '初始稿来源', '案例数', '行数', 'maxCalls', '并发', 'delegate/autoGate'],
    batches.map((b) => [
      b.roleLabel,
      b.id,
      b.thinking ?? '—',
      b.draftRun ? `冻结自 ${b.draftRun}` : '实时生成',
      String(b.caseCount),
      String(b.rows),
      String(b.maxCalls ?? '—'),
      String(b.concurrency ?? '—'),
      `${JSON.stringify(b.modes.delegateReview)} / ${JSON.stringify(b.modes.autoReviewGate)}`,
    ]),
  ));
  lines.push('');
  lines.push('### 1.2 配对完整性校验');
  lines.push('');
  const pairingOk = pairing.allPaired && pairing.allDraftsMatch && pairing.allFrozen;
  lines.push(`- 初稿配对：${pairing.matchCount}/${pairing.caseCount} 案双模型 \`draftHash\` 逐案一致；${pairing.allPaired ? '通过' : '未通过'}。`);
  lines.push(`- GPT 冻结初稿：${pairing.pairs.filter((p) => p.gptDraftFrozen).length}/${pairing.caseCount} 行 \`draftFrozen=true\`，${pairing.pairs.filter((p) => p.gptDraftRunMatches).length}/${pairing.caseCount} 行 \`draftRun\` 指向对应 DS 批次；GPT 侧物理 \`draft\` 请求 ${pairing.gptPhysicalDraftRequests} 次、\`data.drafts\` ${pairing.gptDraftRows} 条（门槛 0 / 0）。`);
  lines.push(`- DS 初稿账本：物理 \`draft\` 请求 ${pairing.dsPhysicalDraftRequests} 次、\`data.drafts\` ${pairing.dsDraftRows} 条，10 案各 1 次（每案仅 1 个物理 draft 请求，后续行不重复计数）。`);
  lines.push(`- roundUsages / revisionTokens 核对：${pairing.roundUsages.matched}/${pairing.roundUsages.total} 行通过（每行 \`roundUsages\` 数量与步数一致，prompt/completion 求和分别等于 \`revisionPromptTokens\`/\`revisionCompletionTokens\`，且之和等于 \`revisionTokens\`，\`revisionTokensIncludesReview\` 全为 true）；${pairing.revisionTokens.rowsAddUp}/${pairing.revisionTokens.rows} 行 prompt+completion=total；${pairing.revisionTokens.apiUsageRowsOk}/${pairing.revisionTokens.rows} 行 \`apiUsage.revision\` / \`rowPhysicalRequests\` 与行级统计一致；批次级物理 step+review Token 与行级 \`revisionTokens\` 4/4 一致：${pairing.revisionTokens.allBatchPhysicalMatch ? '通过' : '失败'}。`);
  if (pairing.issues.length) {
    lines.push(`- 配对检查问题：${pairing.issues.join('；')}`);
  } else {
    lines.push('- 结论：配对完整性校验全部通过。');
  }
  lines.push('');
  lines.push(mdTable(
    ['案例（id）', '语言', 'draftHash', '双模型一致', 'Flash 批次 / draft 请求', 'GPT 批次 / draftRun', 'draftFrozen', 'GPT 物理 draft'],
    pairing.pairs.map((p) => [
      `${p.caseTitle}（${p.caseId}）`,
      p.languageLabel,
      p.draftHash,
      p.sameDraft ? '一致' : '不一致',
      `${p.dsBatchId} / ${p.dsDraftCallCount}`,
      `${p.gptBatchId} / ${p.gptDraftRun ?? '—'}（${p.gptDraftRunMatches ? '匹配' : '不匹配'}）`,
      String(p.gptDraftFrozen),
      String(p.gptDraftCallCount),
    ]),
  ));
  lines.push('');
  lines.push('## 2. 双模型整体对比（n=10 vs n=10）');
  lines.push('');
  lines.push(mdTable(
    ['指标', 'DeepSeek Flash (n=10)', 'GPT-6.3 Astra (n=10)', '差值（GPT − Flash）'],
    metricOverallRows(overall),
  ));
  lines.push('');
  lines.push('核心观察：');
  lines.push('');
  lines.push(`- GPT-6.3 Astra 平均 overall ${fmtNum(overall.gpt63.scores.overall)}，高于 Flash 的 ${fmtNum(overall.deepseekFlash.scores.overall)}（${fmtSigned(overall.delta.overall, 4)}）；正常提交率 ${rateText(overall.gpt63.normalSubmit.count, overall.gpt63.rows)} vs ${rateText(overall.deepseekFlash.normalSubmit.count, overall.deepseekFlash.rows)}。`);
  lines.push(`- Flash 在关键知识点覆盖率（${fmtNum(overall.deepseekFlash.scores.knowledgeCoverage)} vs ${fmtNum(overall.gpt63.scores.knowledgeCoverage)}）与源码引用准确率（${fmtNum(overall.deepseekFlash.scores.sourceRefAccuracy)} vs ${fmtNum(overall.gpt63.scores.sourceRefAccuracy)}）上略高；GPT 在缺失实现诚实标注（${fmtNum(overall.gpt63.scores.honestMissingAnnotation)} vs ${fmtNum(overall.deepseekFlash.scores.honestMissingAnnotation)}）与物理布局健康（${fmtNum(overall.gpt63.scores.layoutHealth)} vs ${fmtNum(overall.deepseekFlash.scores.layoutHealth)}）上更高。`);
  lines.push(`- 物理版面：Flash 10 行中 layoutHealthy 为 ${overall.deepseekFlash.scores.layoutHealthy.count}/10、共 ${overall.deepseekFlash.layout.thinPagesTotal} 页偏空（平均 ${fmtNum(overall.deepseekFlash.layout.avgThinPages)} 页/行）；GPT 为 ${overall.gpt63.scores.layoutHealthy.count}/10、共 ${overall.gpt63.layout.thinPagesTotal} 页偏空（平均 ${fmtNum(overall.gpt63.layout.avgThinPages)} 页/行）；两者 hardPass 均为 ${overall.deepseekFlash.scores.hardPass.count}/10 与 ${overall.gpt63.scores.hardPass.count}/10。`);
  lines.push(`- 审查与试排：两模型主动 \`delegate_review\` 均为 0 次（工作轮暴露 Flash ${overall.deepseekFlash.delegateReview.offeredSteps} 次、GPT ${overall.gpt63.delegateReview.offeredSteps} 次）；\`preview_variants\` Flash ${overall.deepseekFlash.preview.calls} 次/采纳 ${overall.deepseekFlash.preview.adoptions} 次，GPT ${overall.gpt63.preview.calls} 次/采纳 ${overall.gpt63.preview.adoptions} 次。`);
  lines.push('');
  lines.push('## 3. 分语言对比：Java（7 案） vs TypeScript/TSX（3 案）');
  lines.push('');
  lines.push(mdTable(
    ['指标', 'Flash Java (n=7)', 'GPT Java (n=7)', 'Δ Java', 'Flash TS/TSX (n=3)', 'GPT TS/TSX (n=3)', 'Δ TS/TSX'],
    metricLanguageRows(byLanguage.java, byLanguage.typescript),
  ));
  lines.push('');
  lines.push(`- Java 7 案：GPT 平均 overall ${fmtNum(byLanguage.java.gpt63.scores.overall)} vs Flash ${fmtNum(byLanguage.java.deepseekFlash.scores.overall)}（${fmtSigned(byLanguage.java.delta.overall, 4)}）；Flash 关键知识覆盖 ${fmtNum(byLanguage.java.deepseekFlash.scores.knowledgeCoverage)} vs GPT ${fmtNum(byLanguage.java.gpt63.scores.knowledgeCoverage)}，GPT 的布局健康均值 ${fmtNum(byLanguage.java.gpt63.scores.layoutHealth)} vs Flash ${fmtNum(byLanguage.java.deepseekFlash.scores.layoutHealth)}。`);
  lines.push(`- TypeScript/TSX 3 案：GPT 平均 overall ${fmtNum(byLanguage.typescript.gpt63.scores.overall)} vs Flash ${fmtNum(byLanguage.typescript.deepseekFlash.scores.overall)}（${fmtSigned(byLanguage.typescript.delta.overall, 4)}）；两模型在该语言组均有 1 案 \`needs_input\`（\`ts-exploration-context\`），该案拉低了两侧提交率与布局健康。`);
  lines.push(`- 泛化观察：Java 组 GPT 优势 ${fmtSigned(byLanguage.java.delta.overall, 4)}，TypeScript 组 ${fmtSigned(byLanguage.typescript.delta.overall, 4)}；TypeScript 样本仅 3 案，波动较大，不能仅凭均值判断语言间能力差异。`);
  lines.push('');
  lines.push('## 4. 逐案 10 对配对明细（20 行）');
  lines.push('');
  const pushCaseRows = [];
  for (const caseId of CASE_ORDER) {
    const meta = CASE_BY_ID[caseId];
    const ds = orderedRows.find((r) => r.model === MODEL_FLASH && r.caseId === caseId);
    const gpt = orderedRows.find((r) => r.model === MODEL_GPT && r.caseId === caseId);
    if (!ds || !gpt) continue;
    const delta = round4(gpt.final.overall - ds.final.overall);
    for (const row of [ds, gpt]) {
      pushCaseRows.push([
        `${meta.title}（${caseId}）`,
        row.languageLabel,
        `${row.modelShort}`,
        row.draftHash === gpt.draftHash ? `一致（${String(row.draftHash).slice(0, 12)}…）` : '不一致',
        row.exit,
        fmtNum(row.final.knowledgeCoverage),
        fmtNum(row.final.sourceRefAccuracy),
        fmtNum(row.final.honestMissingAnnotation),
        fmtNum(row.final.layoutHealth),
        fmtNum(row.final.overall),
        `${row.layout.thinPages.length} 页${row.layout.thinPages.length ? ` [${row.layout.thinPages.join(',')}]` : ''}`,
        row.final.groundingOk ? 'ok' : `false${row.final.groundingIssues.length ? `: ${row.final.groundingIssues.join(', ')}` : ''}`,
        String(row.rounds),
        fmtInt(row.revision.totalTokens),
        fmtSigned(delta, 4),
      ]);
    }
  }
  lines.push(mdTable(
    ['案例（id）', '语言', '模型', 'draftHash 配对', '退出状态', '知识覆盖', 'sourceRef', '诚实标注', '布局健康', 'overall', '偏空页', 'groundingOk', '轮数', '修版 Token', 'Δoverall'],
    pushCaseRows,
  ));
  lines.push('');
  lines.push('## 5. 真实账本（物理请求与 Token，不重复计数）');
  lines.push('');
  const ledgerRows = batches.map((b) => [
    b.roleLabel,
    b.id,
    `${b.caseCount} 案 / ${b.rows} 行`,
    String(b.calls),
    `${b.physical.draft} / ${b.physical.step} / ${b.physical.review}`,
    fmtInt(b.ledger.promptTokens),
    fmtInt(b.ledger.completionTokens),
    fmtInt(b.ledger.totalTokens),
    fmtInt(b.ledger.cachedPromptTokens),
    `${b.ledger.errors} / ${b.ledger.truncations} / ${b.ledger.retries}`,
    `${b.ledger.invalidToolCalls} / ${b.ledger.rowErrors}`,
  ]);
  const t = ledger.total;
  ledgerRows.push([
    '合计',
    '4 个批次',
    `${sum(batches, (b) => b.caseCount)} 案 / ${t.rowCount} 行`,
    String(t.calls),
    `${t.byKind.draft.requests} / ${t.byKind.step.requests} / ${t.byKind.review.requests}`,
    fmtInt(t.promptTokens),
    fmtInt(t.completionTokens),
    fmtInt(t.totalTokens),
    fmtInt(t.cachedPromptTokens),
    `${t.errors} / ${t.truncations} / ${t.retries}`,
    `${t.invalidToolCalls} / ${t.rowErrors}`,
  ]);
  lines.push(mdTable(
    ['批次', '批次目录', '案例 / 行', '物理请求', 'draft / step / review', '输入 Token', '输出 Token', '总 Token', '缓存命中输入 Token（仅备注）', '错误 / 截断 / 重试', '无效工具参数 / 行级错误'],
    ledgerRows,
  ));
  lines.push('');
  lines.push(`- 物理请求账本（以各批次 \`runs.json\` 的 \`calls\` 为准）：4 批共 ${t.calls} 次 = draft ${t.byKind.draft.requests} + step ${t.byKind.step.requests} + review ${t.byKind.review.requests}；其中 DS 冒烟/扩跑 draft ${batches.filter((b) => b.model === MODEL_FLASH).map((b) => b.physical.draft).join(' + ')}，GPT 两批 draft 均为 0。`);
  lines.push(`- Token 闭合：**总 Token ${fmtInt(t.totalTokens)} = DS draft ${fmtInt(ledger.closure.dsDraftTokens)} + DS revision ${fmtInt(ledger.closure.dsRevisionTokens)} + GPT revision ${fmtInt(ledger.closure.gptRevisionTokens)} = ${fmtInt(ledger.closure.sum)}**（${ledger.closure.closed ? '闭合通过' : '闭合失败'}）。`);
  lines.push(`- 分项对账：DS revision ${fmtInt(ledger.closure.dsRevisionTokens)} = DS step ${fmtInt(ledger.byModel.deepseekFlash.byKind.step.totalTokens)} + DS review ${fmtInt(ledger.byModel.deepseekFlash.byKind.review.totalTokens)}；GPT revision ${fmtInt(ledger.closure.gptRevisionTokens)} = GPT step ${fmtInt(ledger.byModel.gpt63.byKind.step.totalTokens)} + GPT review ${fmtInt(ledger.byModel.gpt63.byKind.review.totalTokens)}；DS draft ${fmtInt(ledger.closure.dsDraftTokens)} = draft 请求 ${ledger.byModel.deepseekFlash.byKind.draft.requests} 次的 prompt+completion 之和。`);
  lines.push(`- 错误/截断/重试：HTTP/请求错误 ${t.errors}、截断（finish=length）${t.truncations}、退避重试 ${t.retries}、工具参数无效调用 ${t.invalidToolCalls}、行级错误 ${t.rowErrors}；两模型均无 HTTP 4xx/5xx 与 schema 失败记录。`);
  lines.push(`- 缓存命中输入 Token 仅作备注、不扣减：DS ${fmtInt(ledger.byModel.deepseekFlash.cachedPromptTokens)}，GPT ${fmtInt(ledger.byModel.gpt63.cachedPromptTokens)}，合计 ${fmtInt(t.cachedPromptTokens)}。`);
  lines.push('');
  lines.push('## 6. 典型自举案例与差异分析');
  lines.push('');
  lines.push('### 6.1 真实仓库自举：`ts-exploration-context`');
  lines.push('');
  lines.push(`- 案例文件：\`${selfBootstrap.fileName}\`（仓库 \`packages/shared/src/exploration-context.ts\`）；真实源码要点：`);
  for (const fact of selfBootstrap.sourceFacts) lines.push(`  - ${fact}`);
  const dsSelf = orderedRows.find((r) => r.model === MODEL_FLASH && r.caseId === selfBootstrap.caseId);
  const gptSelf = orderedRows.find((r) => r.model === MODEL_GPT && r.caseId === selfBootstrap.caseId);
  if (dsSelf && gptSelf) {
    lines.push('');
    lines.push(mdTable(
      ['模型', '退出状态', 'overall', '知识覆盖', 'sourceRef', '诚实标注', 'layoutHealthy / hardPass', '卡片/偏空/溢出', 'groundingOk / issues', '轮数', '修版 Token', '工具序列'],
      [dsSelf, gptSelf].map((r) => [
        r.modelLabel,
        r.exit,
        fmtNum(r.final.overall),
        fmtNum(r.final.knowledgeCoverage),
        fmtNum(r.final.sourceRefAccuracy),
        fmtNum(r.final.honestMissingAnnotation),
        `${r.final.layoutHealthy} / ${r.final.hardPass}`,
        `${r.layout.cards} / ${r.layout.thinPages.length} 页 [${r.layout.thinPages.join(',')}] / ${r.layout.overflowPages.length} 页 [${r.layout.overflowPages.join(',')}]`,
        `${r.final.groundingOk} / ${r.final.groundingIssues.length ? r.final.groundingIssues.join(', ') : '[]'}`,
        String(r.rounds),
        fmtInt(r.revision.totalTokens),
        r.toolSequenceCompressed,
      ]),
    ));
    lines.push('');
    lines.push(`- 终稿 note：Flash「${dsSelf.note ?? '—'}」；GPT「${gptSelf.note ?? '—'}」。`);
    lines.push(`- 知识规则明细：Flash ${JSON.stringify(dsSelf.final.knowledge)}；GPT ${JSON.stringify(gptSelf.final.knowledge)}；两模型诚实标注均为 ${dsSelf.final.honestyMatched}/${dsSelf.final.honestyRequired} 与 ${gptSelf.final.honestyMatched}/${gptSelf.final.honestyRequired}，sourceRef 准确率 ${fmtNum(dsSelf.final.sourceRefAccuracy)} vs ${fmtNum(gptSelf.final.sourceRefAccuracy)}（anchorCoverage ${fmtNum(dsSelf.final.anchorCoverage)} vs ${fmtNum(gptSelf.final.anchorCoverage)}）。`);
    lines.push('- 差异分析：两模型共享同一份初稿且均以 `needs_input` 结束，未通过 hardPass/groundingOk。Flash 5 轮只做 `outline_source`、4 次 `read_source`、`inspect_deck` 与 `finish`，没有写画布；终稿溢出 2 页（第 7、11 页），偏空 4 页，groundingOk=false 但无 `groundingIssues`（属于 anchorCoverage=2/3 导致的关键锚点覆盖不足）。GPT 同样 5 轮，除 5 次 `read_source` 与 `inspect_deck` 外，第 4 轮两次调用 `split_code` 把 `expirePreview`/`expireReview` 拆为 244-251 与 252-266 两个代码块，溢出页降到 1 页（第 7 页），但偏空页增到 6 页；其中 `br` 代码块（244-251）代码文本末尾多一个换行（`"…}\\n\\n"` vs 源码该范围 `"…}\\n"`），被 `verifyCodeGrounding` 判为 `SOURCE_REF_CODE_MISMATCH br`，最终 groundingOk=false，overall 反而比 Flash 低 0.0138。两模型均未命中 `atomicPairResults` 与 `missingCaller`（可见正文未同时出现规则要求的 `ToolTurnGroup`/`pairResults` 及 `runner.ts`/`CodeReviewService` 缺失标注），但都命中 `reviewReserveBudget` 与 `staleFoldingKeepsPairing`。');
  }
  lines.push('');
  lines.push('### 6.2 差距最大的 2 个案例（按 |Δoverall| 排序）');
  lines.push('');
  gapAnalysis.top.forEach((gap, index) => {
    const ds = orderedRows.find((r) => r.model === MODEL_FLASH && r.caseId === gap.caseId);
    const gpt = orderedRows.find((r) => r.model === MODEL_GPT && r.caseId === gap.caseId);
    const meta = CASE_BY_ID[gap.caseId];
    lines.push(`#### 6.2.${index + 1} ${gap.title}（\`${gap.caseId}\`，${gap.languageLabel}，Δoverall ${fmtSigned(gap.delta, 4)}）`);
    lines.push('');
    if (ds && gpt) {
      lines.push(caseGapNarrative(gap.caseId, ds, gpt, meta));
      lines.push('');
      lines.push(mdTable(
        ['模型', '退出状态', '卡片', '偏空页', '溢出页', 'overall', '知识', '诚实', '轮数', '工具序列', '修版 Token', 'summary/note'],
        [ds, gpt].map((r) => [
          r.modelLabel,
          r.exit,
          String(r.layout.cards),
          `${r.layout.thinPages.length} [${r.layout.thinPages.join(',')}]`,
          `${r.layout.overflowPages.length} [${r.layout.overflowPages.join(',')}]`,
          fmtNum(r.final.overall),
          `${Object.values(r.final.knowledge).filter(Boolean).length}/${meta.knowledgeIds.length}`,
          `${r.final.honestyMatched}/${r.final.honestyRequired}`,
          String(r.rounds),
          r.toolSequenceCompressed,
          fmtInt(r.revision.totalTokens),
          (r.summary ?? r.note ?? '').replace(/\s+/g, ' ').slice(0, 180),
        ]),
      ));
      lines.push('');
    }
  });
  lines.push('其他案例并非单向差距：Flash 在 `java-optimistic-cas`（0.7500 vs 0.6875，Δ -0.0625）、`retry-state-machine`（0.5833 vs 0.5417，Δ -0.0416）与 `ts-exploration-context`（0.4583 vs 0.4445，Δ -0.0138）上略高；`overlong-scheduler`（0.5801 vs 0.5801）与 `ts-async-race-hook`（0.6250 vs 0.6250）持平；GPT 在 `lock-release-boundary`（+0.3500）、`tx-self-invocation`（+0.2750）、`java-threadpool-reject`（+0.2500）等案领先。');
  lines.push('');
  lines.push('## 7. 客观结论与剩余边界');
  lines.push('');
  lines.push(`**${conclusion.headline}。**`);
  lines.push('');
  for (const item of conclusion.bullets) lines.push(`- ${item}`);
  lines.push('');
  lines.push('剩余边界：');
  lines.push('');
  for (const item of conclusion.boundaries) lines.push(`- ${item}`);
  lines.push('');
  lines.push('## 8. 产出文件与离线校验');
  lines.push('');
  lines.push('- 产出文件：`验收报告.md`、`汇总.json`、`逐稿对照.html`。');
  lines.push('- 本报告不包含任何 API Key；报告脚本在写出前对 3 个产出执行密钥正则扫描（sk-/Bearer/API key 赋值/Google/GitHub/Stripe/私钥头等模式），要求 0 命中。');
  lines.push('- `--check` 逐字节校验：重新生成 3 个文件并与归档文件比较，逐字节一致则 PASS。');
  lines.push('- 交互 HTML `逐稿对照.html` 支持按模型（Flash / GPT-6.3）、语言（Java / TypeScript）、状态（completed / needs_input 等）筛选，并逐行展开 4 维打分、工具序列、`verifyCodeGrounding` 结果与最终卡片内容。');
  lines.push('');
  return lines.join('\n');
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
  return parts.join('');
}

function renderToolsBlock(row) {
  const rows = row.toolsByStep.map((step) => {
    const tools = step.tools.length
      ? step.tools.map((t) => {
        const extra = [
          t.page !== undefined ? `page=${typeof t.page === 'object' ? JSON.stringify(t.page) : t.page}` : '',
          t.action ? `action=${t.action}` : '',
          t.variantId ? `variant=${t.variantId}` : '',
          t.blockId ? `block=${t.blockId}` : '',
          t.afterLines !== undefined ? `after=${t.afterLines}` : '',
        ].filter(Boolean).join(' ');
        return `<span class="tool${t.invalid ? ' invalid' : ''}">${esc(t.name)}${t.invalid ? ' (invalid)' : ''}${extra ? ` <small>${esc(extra)}</small>` : ''}</span>`;
      }).join(' ')
      : '<span class="muted">（无工具调用）</span>';
    return `<tr><td>${step.round}</td><td>${esc(step.phase ?? '—')}</td><td>${esc(step.finishReason ?? '—')}</td><td>${tools}</td><td>${step.usage ? `${esc(step.usage.promptTokens ?? '')}/${esc(step.usage.completionTokens ?? '')}` : '—'}</td><td>${step.ms !== null ? `${esc(step.ms)} ms` : '—'}${step.rejectedFinish ? ' · rejectedFinish' : ''}</td></tr>`;
  }).join('');
  const decisions = row.decisions.length
    ? `<p class="muted">决策记录：${row.decisions.map((d) => `R${d.round} ${d.tool}${d.status ? `=${d.status}` : ''}${d.changed ? '*' : ''}${d.reason ? `(${d.reason})` : ''}`).join('；')}</p>`
    : '<p class="muted">决策记录：—</p>';
  return `<table class="mini"><thead><tr><th>#</th><th>phase</th><th>finish</th><th>工具</th><th>prompt/out</th><th>耗时</th></tr></thead><tbody>${rows}</tbody></table>` +
    `<p class="muted">扁平工具序列：${esc(row.toolSequenceCompressed)}</p>${decisions}`;
}

function renderScoresBlock(row) {
  const i = row.initial;
  const f = row.final;
  const knowledgeRows = Object.entries(f.knowledge ?? {}).map(([id, ok]) => `<span class="tag ${ok ? 'ok' : 'bad'}">${esc(id)}=${ok ? '✓' : '✗'}</span>`).join(' ');
  const layoutPages = (row.layout.layoutPages ?? []).map((page) => `<span class="tag">${esc(page.blocks.join(' + '))} <small>fill=${esc(page.fill)}</small></span>`).join(' ');
  const domLines = (row.layout.domCodeLines ?? []).map((item) => `${esc(item.blockId)}: ${esc(item.count)} 行 [${esc((item.lineNumbers ?? []).join(','))}]`).join('；');
  const roundUsageRows = row.roundUsages.map((u) => `<tr><td>${u.round}</td><td>${esc((u.toolNames ?? []).join(', ') || '—')}</td><td>${fmtInt(u.promptTokens)}</td><td>${fmtInt(u.completionTokens)}</td><td>${fmtInt(u.promptTokens + u.completionTokens)}</td></tr>`).join('');
  return `<div class="score-grid">
    <div><h4>终稿四维与硬校验（4 维明细）</h4>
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
      <h4>roundUsages 与 revisionTokens 核对</h4>
      <p class="muted">核对${row.roundUsage.ok ? '通过' : '未通过'}：${row.roundUsage.entries} 条 roundUsages / ${row.roundUsage.steps} 步，prompt ${fmtInt(row.roundUsage.promptTokens)} + completion ${fmtInt(row.roundUsage.completionTokens)} = ${fmtInt(row.roundUsage.totalTokens)}；行级 revisionTokens=${fmtInt(row.roundUsage.revisionTokens)}，includesReview=${row.revision.includesReview}。</p>
      <table class="mini"><thead><tr><th>轮</th><th>工具</th><th>prompt</th><th>completion</th><th>合计</th></tr></thead><tbody>${roundUsageRows}</tbody></table>
    </div>
    <div><h4>排版与代码行</h4>
      <p>cards=${esc(row.layout.cards)} · thinPages=${esc(JSON.stringify(row.layout.thinPages))} · overflowPages=${esc(JSON.stringify(row.layout.overflowPages))} · layoutHealthy=${row.layout.layoutHealthy} · hardPass=${row.layout.hardPass}</p>
      <p>fills=${esc(JSON.stringify(row.layout.fills))}</p>
      <p class="muted">分页：${layoutPages || '—'}</p>
      <p class="muted">DOM 代码行：${esc(domLines || '—')}</p>
      <p class="muted">修订用量：prompt=${fmtInt(row.revision.promptTokens)} / completion=${fmtInt(row.revision.completionTokens)} / total=${fmtInt(row.revision.totalTokens)} · includesReview=${row.revision.includesReview} · usageIncomplete=${row.revision.usageIncomplete} · apiUsageOk=${row.revision.apiUsageOk}</p>
      <p class="muted">工具行为：delegate_review 暴露 ${row.review.offeredSteps}/${row.review.stepCalls} 工作轮、实际调用 ${row.review.delegateReviewCalls} 次；preview_variants ${row.preview.calls} 次、采纳 ${row.preview.adoptions} 次；step 物理请求 ${row.stepCalls} 次。</p>
    </div>
  </div>`;
}

function renderGroundingBlock(row) {
  const g = row.grounding;
  const items = [];
  items.push(`<div class="callout ${g.verifyOk ? 'ok' : 'bad'}"><strong>verifyCodeGrounding.ok = ${esc(g.verifyOk)}</strong> · issues=${esc(g.verifyIssues.length ? JSON.stringify(g.verifyIssues) : '[]')}</div>`);
  items.push(`<div class="callout ${g.finalOk ? 'ok' : 'bad'}"><strong>final groundingOk = ${esc(g.finalOk)}</strong> · final issues=${esc(g.finalIssues.length ? JSON.stringify(g.finalIssues) : '[]')} · refBlockAccuracy=${fmtNum(g.refBlockAccuracy)} · anchorCoverage=${fmtNum(g.anchorCoverage)}</div>`);
  if (row.note) items.push(`<div><strong>note：</strong>${esc(row.note)}</div>`);
  if (row.summary) items.push(`<div><strong>summary：</strong>${esc(row.summary)}</div>`);
  if (row.error) items.push(`<div class="callout bad"><strong>error：</strong>${esc(row.error)}</div>`);
  if (row.review.requests?.length || row.review.reviews?.length) {
    for (const review of row.review.reviews ?? []) {
      items.push(`<div class="review-item"><strong>verdict=${esc(review.verdict)}</strong> · issues=${esc(review.issueCount ?? review.issues?.length ?? 0)} · ${esc(review.summary ?? '')}</div>`);
    }
  } else {
    items.push(`<div class="callout warn">本行未产生 live review 请求：delegate_review 工作轮暴露 ${row.review.offeredSteps}/${row.review.stepCalls} 次、实际调用 ${row.review.delegateReviewCalls} 次、物理 review 请求 ${row.reviewCalls} 次。</div>`);
  }
  return items.join('');
}

function renderHtml({ summary, orderedRows }) {
  const { ledger, overall, pairing, conclusion, batches } = summary;
  const filterButtons = (groupName, options, activeValue = 'all') => options.map(([value, label]) =>
    `<button type="button" class="filter-btn${value === activeValue ? ' active' : ''}" data-filter="${esc(groupName)}" data-value="${esc(value)}">${esc(label)}</button>`).join('');
  const statuses = ['completed', 'needs_input'];
  for (const row of orderedRows) if (row.exit && !statuses.includes(row.exit)) statuses.push(row.exit);
  const bodyRows = orderedRows.map((row, index) => {
    const detailId = `detail-${index}`;
    const f = row.final;
    const exitClass = row.exit === 'completed' ? 'ok' : row.exit === 'needs_input' ? 'warn' : 'bad';
    const groundingClass = f.groundingOk ? 'ok' : 'bad';
    return `<tr class="run-row" data-model="${esc(row.model)}" data-language="${esc(row.language)}" data-exit="${esc(row.exit ?? '')}" data-case="${esc(row.caseId)}" data-detail="${detailId}">
      <td><span class="badge model-${row.modelKey === 'deepseekFlash' ? 'flash' : 'gpt'}">${esc(row.modelShort)}</span></td>
      <td><span class="badge lang-${esc(row.language)}">${esc(FILTER_LANG_LABEL[row.language] ?? row.language)}</span></td>
      <td>${esc(row.caseTitle)}<br><small class="muted">${esc(row.caseId)}</small></td>
      <td><span class="badge ${exitClass}">${esc(row.exit)}</span><br><small class="muted">${esc(row.batchId)}</small></td>
      <td>${esc(row.rounds)}</td>
      <td>${fmtNum(f.knowledgeCoverage)}</td>
      <td>${fmtNum(f.sourceRefAccuracy)}</td>
      <td>${fmtNum(f.honestMissingAnnotation)}</td>
      <td>${fmtNum(f.layoutHealth)}</td>
      <td><strong>${fmtNum(f.overall)}</strong><br><small class="muted">${fmtNum(row.initial.overall)} → ${fmtNum(f.overall)}</small></td>
      <td>${row.layout.thinPages.length} 页${row.layout.thinPages.length ? `<br><small class="muted">[${esc(row.layout.thinPages.join(','))}]</small>` : ''}</td>
      <td><span class="badge ${groundingClass}">${f.groundingOk ? 'ok' : 'false'}</span>${f.groundingIssues.length ? `<br><small class="muted">${esc(f.groundingIssues.join(', '))}</small>` : ''}</td>
      <td>${fmtInt(row.revision.totalTokens)}<br><small class="muted">${esc(row.rounds)} 轮</small></td>
      <td><button type="button" class="toggle-btn" aria-expanded="false" aria-controls="${detailId}">展开</button></td>
    </tr>
    <tr class="detail-row" id="${detailId}" hidden><td colspan="14">
      <div class="detail-grid">
        <section><h3>4 维打分与排版</h3>${renderScoresBlock(row)}</section>
        <section><h3>实际工具序列</h3><div class="muted">${esc(row.modelLabel)} · ${esc(row.languageLabel)} · ${esc(row.caseId)} · draftHash=${esc(row.draftHash ?? '—')} · source=${esc(row.draftSource ?? '—')}${row.draftFrozen ? '（冻结）' : ''} · draftRun=${esc(row.draftRun ?? '—')}</div>${renderToolsBlock(row)}</section>
        <section><h3>verifyCodeGrounding 与运行结果</h3>${renderGroundingBlock(row)}</section>
        <section><h3>最终卡片内容（deck）</h3>${renderDeck(row.deck)}</section>
      </div>
    </td></tr>`;
  }).join('');

  const stats = [
    [String(orderedRows.length), '逐稿行数（10 案 × 2 模型）'],
    [String(ledger.total.calls), `物理请求（draft ${ledger.total.byKind.draft.requests} / step ${ledger.total.byKind.step.requests} / review ${ledger.total.byKind.review.requests}）`],
    [fmtInt(ledger.total.totalTokens), `总 Token（输入 ${fmtInt(ledger.total.promptTokens)} / 输出 ${fmtInt(ledger.total.completionTokens)}）`],
    [`${pairing.matchCount}/${pairing.caseCount}`, '双模型 draftHash 配对一致'],
    ['0', `GPT 物理 draft 请求（冻结行 ${pairing.pairs.filter((p) => p.gptDraftFrozen).length}/${pairing.caseCount}）`],
    [`${overall.deepseekFlash.scores.layoutHealthy.count} / ${overall.gpt63.scores.layoutHealthy.count}`, 'layoutHealthy 行数（Flash / GPT）'],
    [`${fmtNum(overall.deepseekFlash.scores.overall)} / ${fmtNum(overall.gpt63.scores.overall)}`, '平均 overall（Flash / GPT）'],
  ].map(([value, label]) => `<div class="stat"><b>${esc(value)}</b><span>${esc(label)}</span></div>`).join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>M4 多语言 10 案双模型逐稿对照</title>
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
.badge.model-flash { background:#dbeafe; color:#1d4ed8; }
.badge.model-gpt { background:#ede9fe; color:#6d28d9; }
.badge.lang-java { background:#ffedd5; color:#9a3412; }
.badge.lang-typescript { background:#cffafe; color:#155e75; }
.badge.ok { background:var(--ok-bg); color:var(--ok); }
.badge.warn { background:var(--warn-bg); color:var(--warn); }
.badge.bad { background:var(--bad-bg); color:var(--bad); }
.detail-row > td { background:#f8fafc; padding:0; border-bottom:2px solid var(--line); }
.detail-grid { display:grid; grid-template-columns: 1fr 1fr; gap:16px; padding:16px 18px 20px; }
.detail-grid section { min-width:0; }
.detail-grid section:nth-child(3), .detail-grid section:nth-child(4) { grid-column: 1 / -1; }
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
.review-item { border-left:3px solid var(--line); padding:6px 10px; margin:8px 0; background:#fff; border-radius:0 8px 8px 0; font-size:12px; }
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
.noscript { background:var(--warn-bg); padding:10px; border-radius:8px; margin-bottom:12px; }
@media (max-width: 1100px) { .detail-grid, .score-grid { grid-template-columns: 1fr; } .detail-grid section:nth-child(3), .detail-grid section:nth-child(4) { grid-column:auto; } }
@media (max-width: 700px) { body { padding:14px; } th, td { padding:6px; } }
</style>
</head>
<body>
<h1>M4 多语言 10 案双模型逐稿对照</h1>
<p class="lede">DeepSeek Flash vs GPT-6.3 Astra · 7 Java + 3 TypeScript/TSX 配对封板对照 · 逐行可展开查看 4 维打分、工具序列、verifyCodeGrounding 结果与最终卡片内容。本页由离线脚本从归档 <code>runs.json</code> 生成，不含 API Key。</p>
<div class="stats">${stats}</div>
<div class="card">
  <div class="filters" role="group" aria-label="逐稿筛选">
    <div class="filter-group"><span>模型</span>${filterButtons('model', [['all', '全部'], [MODEL_FLASH, 'Flash'], [MODEL_GPT, 'GPT-6.3']])}</div>
    <div class="filter-group"><span>语言</span>${filterButtons('language', [['all', '全部'], ['java', 'Java'], ['typescript', 'TypeScript']])}</div>
    <div class="filter-group"><span>状态</span>${filterButtons('exit', [['all', '全部'], ...statuses.map((s) => [s, s])])}</div>
    <div class="filter-group"><span>当前显示：<b id="visible-count">${orderedRows.length}</b> 条</span></div>
  </div>
  <noscript><div class="noscript">当前环境未启用 JavaScript：筛选与行内展开不可用，但所有轨迹行与详情内容仍在页面中。</div></noscript>
  <div class="table-wrap">
    <table id="runs-table">
      <thead><tr>
        <th>模型</th><th>语言</th><th>案例</th><th>状态 / 批次</th><th>轮数</th>
        <th>知识覆盖</th><th>sourceRef</th><th>诚实标注</th><th>布局健康</th><th>overall（初→终）</th>
        <th>偏空页</th><th>grounding</th><th>修版 Tokens</th><th>详情</th>
      </tr></thead>
      <tbody>${bodyRows}</tbody>
    </table>
  </div>
</div>
<div class="card">
  <h2>客观结论</h2>
  <p><strong>${esc(conclusion.headline)}。</strong></p>
  <ul>${conclusion.bullets.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>
  <p class="muted">剩余边界：${esc(conclusion.boundaries.join('；'))}</p>
  <p class="muted">批次：${batches.map((b) => `${esc(b.roleLabel)}（${esc(b.id)}）`).join('；')}</p>
</div>
<script>
(function () {
  var filters = { model: 'all', language: 'all', exit: 'all' };
  var rows = Array.prototype.slice.call(document.querySelectorAll('#runs-table tr.run-row'));
  function applyFilters() {
    var shown = 0;
    rows.forEach(function (row) {
      var match = (filters.model === 'all' || row.dataset.model === filters.model) &&
        (filters.language === 'all' || row.dataset.language === filters.language) &&
        (filters.exit === 'all' || row.dataset.exit === filters.exit);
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

const SECRET_PATTERNS = [
  ['openai-like-key', /\bsk-[A-Za-z0-9_-]{16,}\b/g],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{10,}\b/g],
  ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi],
  ['api-key-assignment', /\b(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?token|auth[_-]?token|password)\b\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}/gi],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{20,}\b/g],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g],
  ['stripe-key', /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
];

function scanSecrets(outputs) {
  const hits = [];
  for (const [name, content] of Object.entries(outputs)) {
    for (const [patternName, regex] of SECRET_PATTERNS) {
      regex.lastIndex = 0;
      if (regex.test(content)) hits.push(`${name}:${patternName}`);
      regex.lastIndex = 0;
    }
  }
  return hits;
}

function parseCli(argv = process.argv.slice(2)) {
  const opts = { check: false, dsRuns: [], gptRuns: [], outDir: null };
  const pushList = (target, value, flag) => {
    if (!value || value.startsWith('--')) throw new Error(`${flag} 需要批次 ID 列表`);
    for (const id of value.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!target.includes(id)) target.push(id);
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') { opts.check = true; continue; }
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[i + 1];
    if (name === '--ds-runs' || name === '--ds-run') {
      pushList(opts.dsRuns, value, name);
      if (eq < 0) i++;
      continue;
    }
    if (name === '--gpt-runs' || name === '--gpt-run') {
      pushList(opts.gptRuns, value, name);
      if (eq < 0) i++;
      continue;
    }
    if (name === '--out-dir' || name === '--out') {
      if (!value || value.startsWith('--')) throw new Error(`${name} 需要输出目录`);
      if (eq < 0) i++;
      opts.outDir = path.isAbsolute(value) ? value : path.resolve(ROOT, value);
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/benchmarks/code-suite-report.mjs --ds-runs <id[,id]> --gpt-runs <id[,id]> [--out-dir <dir>] [--check]');
      process.exit(0);
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
  }
  if (!opts.dsRuns.length) throw new Error('缺少 --ds-runs');
  if (!opts.gptRuns.length) throw new Error('缺少 --gpt-runs');
  return opts;
}

function main() {
  const opts = parseCli();
  const outDir = opts.outDir ?? DEFAULT_OUT_DIR;
  const { summary, markdown, html } = buildReport(opts.dsRuns, opts.gptRuns);
  const outputs = {
    '验收报告.md': markdown,
    '汇总.json': JSON.stringify(summary, null, 2) + '\n',
    '逐稿对照.html': html,
  };
  const secretHits = scanSecrets(outputs);
  if (secretHits.length) {
    throw new Error(`检测到疑似密钥模式，已中止输出：${secretHits.join(', ')}`);
  }
  if (opts.check) {
    const mismatches = [];
    for (const [name, content] of Object.entries(outputs)) {
      const file = path.join(outDir, name);
      if (!fs.existsSync(file)) {
        mismatches.push(`${name}: 文件不存在`);
        continue;
      }
      const existing = fs.readFileSync(file, 'utf8');
      if (existing !== content) mismatches.push(`${name}: 内容不一致（现有 ${Buffer.byteLength(existing)} bytes，期望 ${Buffer.byteLength(content)} bytes）`);
    }
    if (mismatches.length) {
      console.error(`FAIL --check ${outDir}`);
      for (const item of mismatches) console.error(`- ${item}`);
      process.exit(1);
    }
    console.log(`PASS --check 逐字节一致（3 个文件）：${outDir}`);
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const [name, content] of Object.entries(outputs)) {
    fs.writeFileSync(path.join(outDir, name), content, 'utf8');
    console.log(`WROTE ${path.join(outDir, name)} (${Buffer.byteLength(content)} bytes)`);
  }
  console.log(`密钥正则扫描：通过（${SECRET_PATTERNS.length} 类模式，0 命中）`);
  console.log(`批次配对：${summary.pairing.matchCount}/${summary.pairing.caseCount} draftHash 一致；GPT 物理 draft ${summary.pairing.gptPhysicalDraftRequests}；roundUsages ${summary.pairing.roundUsages.matched}/${summary.pairing.roundUsages.total}；Token 闭合 ${summary.ledger.closure.closed ? '通过' : '失败'}`);
}

main();
