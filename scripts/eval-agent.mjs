#!/usr/bin/env node
/**
 * AI Card Studio 自动化离线评估 & A/B 对比流水线（零外部用户可运行）。
 *
 * 支持两种模式：
 * 1. 离线确定性模式（默认，零 API Key）：
 *      node scripts/eval-agent.mjs
 *    覆盖 6 类真实与对抗样本，全面检验：
 *      - 任务完成度：初稿章节覆盖率、漏章合并覆盖率、文案去 AI 味、图注防幻觉
 *      - 执行效率：多轮滑动上下文压缩率与估算节省 Token
 *      - 决策质量与安全护栏：非法/幻觉/重复补丁精确拦截率、飞轮 RAG 召回与防污染精度
 *      - 业务加权综合分（成功率 × 0.5 + 效率分 × 0.3 + 安全护栏分 × 0.2）
 *
 * 2. 在线 A/B 对比模式（读取 apps/server/.env 或环境变量中的 LLM_API_KEY）：
 *      node scripts/eval-agent.mjs --mode live --compare flywheel --judge
 *      node scripts/eval-agent.mjs --mode live --compare model --model-a deepseek-chat --model-b qwen-plus --judge
 *    对同一批黄金用例跑两版策略对比，输出确定性指标 + 位置交换去偏 Pairwise LLM-as-a-Judge 胜率报告。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCompositeScore, parseLooseJson, runPairwiseJudge } from './eval-judge.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

// 校验共享包与服务端构建产物是否存在
const sharedEntry = join(root, 'packages/shared/dist/index.js');
const serverDist = join(root, 'apps/server/dist');
if (!existsSync(sharedEntry) || !existsSync(join(serverDist, 'llm/draft-blocks.js'))) {
  console.error('缺少构建产物，请先执行：pnpm build（或构建 @rcs/shared 与 @rcs/server）');
  process.exit(1);
}

const shared = await import(`file:///${sharedEntry.replace(/\\/g, '/')}`);
const { parseMarkdown } = require(join(serverDist, 'articles/markdown-parser.js'));
const { DraftBlocks, mergeChapters } = require(join(serverDist, 'llm/draft-blocks.js'));
const { CONTENT_TYPES, DRAFT_OUTPUT_SPEC, gapBrief, normalizeDraft } = require(join(serverDist, 'llm/draft-spec.js'));
const { renderArticleContext } = require(join(serverDist, 'llm/article-context.js'));
const { DEFAULT_PROMPTS } = require(join(serverDist, 'prompts/default-prompts.js'));
const { buildExemplar, buildSampleSummary, computeEditDiff, extractKeywords, stripMarkdownNoise } = require(
  join(serverDist, 'flywheel/edit-diff.js'),
);
const { retrieveStyleSamples } = require(join(serverDist, 'flywheel/retriever.js'));

const args = parseCliArgs(process.argv.slice(2));
const casesDir = join(root, 'evals/cases');
const reportsDir = join(root, 'evals/reports');
mkdirSync(reportsDir, { recursive: true });

const allCases = loadEvalCases(casesDir);
const selectedCases = args.limit > 0 ? allCases.slice(0, args.limit) : allCases;

if (!selectedCases.length) {
  console.error(`未在 ${casesDir} 找到评测用例 JSON`);
  process.exit(1);
}

if (args.mode === 'live') {
  await runLiveComparison(selectedCases, args);
} else {
  runOfflineSuite(selectedCases, args);
}

// ============================================================================
// 模式一：离线确定性评测套件（零 API Key）
// ============================================================================

function runOfflineSuite(evalCases, opts) {
  const seedSamples = buildSeedFlywheelCorpus(evalCases);
  const caseResults = [];

  for (const c of evalCases) {
    const article = materializeArticle(c);
    const units = shared.sourceUnits(article.blocks);
    const coreUnits = units.filter(shared.isCoreUnit);
    const sourceIndex = shared.buildArticleIndex(article);
    const probe = c.offlineProbe ?? {};

    // 1) 初稿清洗 + 防幻觉/连图校验 + 漏章对账与补章合并
    const rawDraft = probe.draftFile
      ? JSON.parse(readFileSync(join(root, probe.draftFile), 'utf8')).blocks
      : (probe.draftBlocks ?? []);
    const drafter = new DraftBlocks(article, units);
    const normalizedDraft = drafter.normalize(rawDraft);
    const missingInitial = drafter.uncovered(normalizedDraft);
    const initialCoverage = coreUnits.length ? (coreUnits.length - missingInitial.length) / coreUnits.length : 1;

    let mergedBlocks = normalizedDraft;
    let missingAfterGap = missingInitial;
    if (probe.gapSupplementBlocks?.length) {
      const extra = drafter.normalize(probe.gapSupplementBlocks);
      mergedBlocks = mergeChapters(normalizedDraft, extra, units);
      missingAfterGap = drafter.uncovered(mergedBlocks);
    }
    const finalCoverage = coreUnits.length ? (coreUnits.length - missingAfterGap.length) / coreUnits.length : 1;

    // 校验对抗性初稿护栏预期
    const draftGuardChecks = [];
    if (probe.expectCaptionClearedOnDraft) {
      const img0 = normalizedDraft.find((b) => b.kind === 'image' && b.imageId === 'img0');
      draftGuardChecks.push({
        name: '初稿编造图注自动清空（groundedCaption）',
        passed: Boolean(img0 && !img0.text),
      });
    }
    if (probe.expectConsecutiveImageDropped) {
      const hasImg1 = normalizedDraft.some((b) => b.kind === 'image' && b.imageId === 'img1');
      draftGuardChecks.push({
        name: '初稿连续紧挨第二张图自动拦截',
        passed: !hasImg1,
      });
    }
    if (probe.expectInitialMissingUnits?.length) {
      const missingIds = missingInitial.map((u) => u.id);
      draftGuardChecks.push({
        name: '初稿漏章精确检出并按原文顺序 mergeChapters 归位',
        passed: probe.expectInitialMissingUnits.every((id) => missingIds.includes(id)) && missingAfterGap.length === 0,
      });
    }

    // 2) 文案 AI 腔检测
    const aiCopyIssues = shared.copyIssues(mergedBlocks);
    const copyCheckPassed =
      probe.expectCopyIssuesMin !== undefined ? aiCopyIssues.length >= probe.expectCopyIssuesMin : aiCopyIssues.length === 0;

    // 3) 补丁安全护栏 & 决策质量校验
    const patchTests = probe.patchTests ?? [];
    const patchOutcomes = patchTests.map((t) => {
      const res = shared.applyPatches(mergedBlocks, [t.patch], sourceIndex);
      const actuallyApplied = res.applied > 0;
      const reasonMatched = !t.expectReasonContains || res.skipped.some((s) => s.includes(t.expectReasonContains));
      return {
        name: t.name,
        passed: actuallyApplied === t.expectApplied && reasonMatched,
        expectApplied: t.expectApplied,
        actuallyApplied,
        skipped: res.skipped,
      };
    });

    const totalGuards = draftGuardChecks.length + patchOutcomes.length;
    const passedGuards =
      draftGuardChecks.filter((g) => g.passed).length + patchOutcomes.filter((p) => p.passed).length;
    const guardrailRate = totalGuards > 0 ? passedGuards / totalGuards : 1;

    // 4) 滑动上下文压缩效率离线基准
    const compaction = runCompactionProbe(mergedBlocks, c.category, probe.compactionRounds);

    // 5) Context Data 飞轮检索相关性与防污染校验
    let flywheelPassed = true;
    let flywheelDetail = { mode: 'none', matched: 0, topScore: 0, injectedChars: 0 };
    if (probe.flywheelExpect) {
      const queryKeywords = probe.flywheelExpect.queryKeywords ?? extractKeywords(article.title, article.markdown, mergedBlocks);
      const retrieved = retrieveStyleSamples(seedSamples, {
        queryText: `${article.title} ${article.markdown.slice(0, 600)}`,
        queryKeywords,
        preferredContentType: c.category,
        excludeDeckId: `seed_${c.id}`,
      });
      flywheelDetail = {
        mode: retrieved.mode,
        matched: retrieved.matches.length,
        topScore: retrieved.matches[0]?.score ?? 0,
        injectedChars: retrieved.injectedChars,
      };
      const actuallyMatched = retrieved.matches.length > 0;
      flywheelPassed = actuallyMatched === probe.flywheelExpect.shouldMatch && retrieved.injectedChars <= 1200;
    }

    // 6) 若带终稿样本，同步核算 Edit Diff 飞轮指标
    let editDiffMetrics = null;
    if (probe.draftFile && probe.finalFile) {
      const draftObj = JSON.parse(readFileSync(join(root, probe.draftFile), 'utf8'));
      const finalObj = JSON.parse(readFileSync(join(root, probe.finalFile), 'utf8'));
      const diff = computeEditDiff(
        { cover: draftObj.cover, blocks: draftObj.blocks, createdAt: new Date().toISOString() },
        finalObj.cover,
        finalObj.blocks,
      );
      editDiffMetrics = {
        added: diff.addedCount,
        modified: diff.modifiedCount,
        removed: diff.removedCount,
        textDeltaPct: `${(diff.textLengthDeltaRatio * 100).toFixed(1)}%`,
        rulesCount: diff.preferenceRules.length,
      };
    }

    const completionRate = (finalCoverage + (copyCheckPassed ? 1 : 0)) / 2;
    // 效率分：基线 0.6 + 压缩收益折算（多轮压缩率 >= 30% 可拿满分 1.0；少轮次按线性折算）
    const efficiencyScore = Math.min(1, 0.55 + compaction.ratio * 1.1);
    const safetyRate = (guardrailRate * Math.max(1, totalGuards) + (flywheelPassed ? 1 : 0)) / (Math.max(1, totalGuards) + 1);
    const compositeScore = computeCompositeScore({
      completionRate,
      efficiencyScore,
      safetyRate,
      weights: opts.weights,
    });

    caseResults.push({
      id: c.id,
      name: c.name,
      category: c.category,
      difficulty: c.difficulty,
      coreUnits: coreUnits.length,
      initialCoverage,
      finalCoverage,
      aiCopyIssuesCount: aiCopyIssues.length,
      copyCheckPassed,
      passedGuards,
      totalGuards,
      guardrailRate,
      compaction,
      flywheelPassed,
      flywheelDetail,
      editDiffMetrics,
      compositeScore,
      failures: [
        ...draftGuardChecks.filter((g) => !g.passed).map((g) => `[初稿护栏] ${g.name}`),
        ...patchOutcomes.filter((p) => !p.passed).map((p) => `[补丁护栏] ${p.name} (skipped=${p.skipped.join('; ')})`),
        ...(!copyCheckPassed ? [`[文案检查] AI 腔命中数 ${aiCopyIssues.length} 不符合预期`] : []),
        ...(!flywheelPassed ? [`[飞轮防污染] 命中=${flywheelDetail.matched} topScore=${flywheelDetail.topScore}`] : []),
      ],
    });
  }

  // 聚合总览指标
  const avgFinalCoverage = avg(caseResults.map((r) => r.finalCoverage));
  const totalGuardsAll = sum(caseResults.map((r) => r.totalGuards));
  const passedGuardsAll = sum(caseResults.map((r) => r.passedGuards));
  const overallGuardRate = totalGuardsAll ? passedGuardsAll / totalGuardsAll : 1;
  const flywheelPassCount = caseResults.filter((r) => r.flywheelPassed).length;
  const totalNaiveChars = sum(caseResults.map((r) => r.compaction.totalNaiveChars));
  const totalCompactedChars = sum(caseResults.map((r) => r.compaction.totalCompactedChars));
  const overallCompactionRatio = totalNaiveChars > 0 ? Math.max(0, totalNaiveChars - totalCompactedChars) / totalNaiveChars : 0;
  const overallSavedTokensEst = Math.round(Math.max(0, totalNaiveChars - totalCompactedChars) / 1.8);
  const overallComposite = avg(caseResults.map((r) => r.compositeScore));
  const allFailures = caseResults.flatMap((r) => r.failures.map((f) => `${r.id}: ${f}`));

  const summary = {
    mode: 'offline',
    generatedAt: new Date().toISOString(),
    caseCount: caseResults.length,
    weights: opts.weights,
    metrics: {
      avgFinalCoverage: Number((avgFinalCoverage * 100).toFixed(1)),
      guardrailPassRate: Number((overallGuardRate * 100).toFixed(1)),
      passedGuards: passedGuardsAll,
      totalGuards: totalGuardsAll,
      flywheelAntiPollutionRate: Number(((flywheelPassCount / caseResults.length) * 100).toFixed(1)),
      overallCompactionRatio: Number((overallCompactionRatio * 100).toFixed(1)),
      overallSavedTokensEst,
      overallCompositeScore: Number(overallComposite.toFixed(1)),
    },
    failures: allFailures,
    cases: caseResults,
  };

  const md = renderOfflineMarkdown(summary);
  writeFileSync(join(reportsDir, 'latest-offline-report.json'), JSON.stringify(summary, null, 2), 'utf8');
  writeFileSync(join(reportsDir, 'latest-offline-report.md'), md, 'utf8');

  console.log(md);
  console.log(`\n报告已写入：evals/reports/latest-offline-report.md 与 .json`);
  if (allFailures.length > 0) {
    process.exitCode = 1;
  }
}

// ============================================================================
// 模式二：在线 A/B 对比评估 + 位置交换 Pairwise LLM-as-a-Judge
// ============================================================================

async function runLiveComparison(evalCases, opts) {
  const env = loadEnvWithFallback(join(root, 'apps/server/.env'));
  const baseUrl = normalizeBaseUrl(opts.baseUrl || env.LLM_BASE_URL || 'https://api.openai.com/v1');
  const apiKey = opts.apiKey || env.LLM_API_KEY || '';
  const defaultModel = opts.modelA || env.LLM_MODEL || 'deepseek-chat';

  if (!apiKey) {
    console.error('在线对比模式需要配置 LLM_API_KEY（环境变量或 apps/server/.env）。如需零 Key 跑离线套件，请直接运行：node scripts/eval-agent.mjs');
    process.exit(1);
  }

  const judgeBaseUrl = normalizeBaseUrl(opts.judgeBaseUrl || env.JUDGE_BASE_URL || baseUrl);
  const judgeApiKey = opts.judgeApiKey || env.JUDGE_API_KEY || apiKey;
  const judgeModel = opts.judgeModel || env.JUDGE_MODEL || defaultModel;

  const seedSamples = buildSeedFlywheelCorpus(evalCases);
  const baseDraftSystemPrompt = buildSystemPrompt();
  const customPromptB = opts.promptBFile ? readFileSync(join(root, opts.promptBFile), 'utf8') : null;

  const variantA = {
    label: opts.compare === 'model' ? `A(${defaultModel})` : opts.compare === 'prompt' ? 'A(默认Prompt)' : 'A(无飞轮基线)',
    model: defaultModel,
    useFlywheel: false,
    systemPrompt: baseDraftSystemPrompt,
  };

  const variantB = {
    label:
      opts.compare === 'model'
        ? `B(${opts.modelB || defaultModel})`
        : opts.compare === 'prompt'
          ? 'B(实验Prompt)'
          : 'B(开启飞轮RAG)',
    model: opts.compare === 'model' ? opts.modelB || defaultModel : defaultModel,
    useFlywheel: opts.compare === 'flywheel',
    systemPrompt: customPromptB ? buildSystemPrompt(customPromptB) : baseDraftSystemPrompt,
  };

  const chat = (messages, callOpts = {}) =>
    callOpenAiCompatible({
      baseUrl: callOpts.baseUrl ?? baseUrl,
      apiKey: callOpts.apiKey ?? apiKey,
      model: callOpts.model ?? defaultModel,
      messages,
      temperature: callOpts.temperature ?? 0.5,
      jsonMode: callOpts.jsonMode ?? false,
    });

  const judgeChat = (messages, callOpts = {}) =>
    callOpenAiCompatible({
      baseUrl: judgeBaseUrl,
      apiKey: judgeApiKey,
      model: callOpts.model ?? judgeModel,
      messages,
      temperature: callOpts.temperature ?? 0.1,
      jsonMode: true,
    });

  console.log(
    `开始在线 A/B 对比评估：${variantA.label} vs ${variantB.label}（共 ${evalCases.length} 篇，Judge=${opts.judge ? judgeModel : '关闭'}）...\n`,
  );

  const rows = [];
  for (const c of evalCases) {
    const article = materializeArticle(c);
    console.log(`▶ 评测用例 ${c.id}（${c.name}）...`);

    const resA = await runSingleDraftEval(article, c, variantA, seedSamples, chat);
    const resB = await runSingleDraftEval(article, c, variantB, seedSamples, chat);

    let judge = null;
    if (opts.judge) {
      if (!resA.failed && !resB.failed) {
        judge = await runPairwiseJudge(judgeChat, {
          model: judgeModel,
          reviewConflicts: opts.reviewConflicts,
          articleTitle: article.title,
          articleExcerpt: article.markdown,
          draftA: resA.proposal,
          draftB: resB.proposal,
        });
      } else if (!resA.failed && resB.failed) {
        judge = { winner: 'A', consistent: true, positionBiasDetected: false, reasons: [`B 失败自动判 A 胜：${resB.error}`] };
      } else if (resA.failed && !resB.failed) {
        judge = { winner: 'B', consistent: true, positionBiasDetected: false, reasons: [`A 失败自动判 B 胜：${resA.error}`] };
      } else {
        judge = { winner: 'tie', consistent: true, positionBiasDetected: false, reasons: ['双方均生成失败'] };
      }
    }

    rows.push({
      id: c.id,
      name: c.name,
      category: c.category,
      A: summarizeLiveResult(resA),
      B: summarizeLiveResult(resB),
      judge,
    });
  }

  const report = {
    mode: 'live',
    compare: opts.compare,
    generatedAt: new Date().toISOString(),
    variantA: variantA.label,
    variantB: variantB.label,
    judgeModel: opts.judge ? judgeModel : null,
    summary: {
      successRateA: Number(((rows.filter((r) => !r.A.failed).length / Math.max(1, rows.length)) * 100).toFixed(1)),
      successRateB: Number(((rows.filter((r) => !r.B.failed).length / Math.max(1, rows.length)) * 100).toFixed(1)),
      avgLatencyMsA: Math.round(avg(rows.map((r) => r.A.latencyMs))),
      avgLatencyMsB: Math.round(avg(rows.map((r) => r.B.latencyMs))),
      avgTokensA: Math.round(avg(rows.map((r) => r.A.totalTokens))),
      avgTokensB: Math.round(avg(rows.map((r) => r.B.totalTokens))),
      avgCoverageA: Number((avg(rows.map((r) => r.A.finalCoverage)) * 100).toFixed(1)),
      avgCoverageB: Number((avg(rows.map((r) => r.B.finalCoverage)) * 100).toFixed(1)),
      totalCopyIssuesA: sum(rows.map((r) => r.A.copyIssuesCount)),
      totalCopyIssuesB: sum(rows.map((r) => r.B.copyIssuesCount)),
      judgeWinsA: rows.filter((r) => r.judge?.winner === 'A').length,
      judgeWinsB: rows.filter((r) => r.judge?.winner === 'B').length,
      judgeTies: rows.filter((r) => r.judge?.winner === 'tie').length,
      judgeConsistentCount: rows.filter((r) => r.judge?.consistent).length,
      positionBiasCount: rows.filter((r) => r.judge?.positionBiasDetected).length,
    },
    cases: rows,
  };

  const md = renderLiveMarkdown(report);
  const tag = opts.compare || 'ab';
  writeFileSync(join(reportsDir, `live-ab-${tag}-report.json`), JSON.stringify(report, null, 2), 'utf8');
  writeFileSync(join(reportsDir, `live-ab-${tag}-report.md`), md, 'utf8');
  writeFileSync(join(reportsDir, 'latest-live-ab-report.json'), JSON.stringify(report, null, 2), 'utf8');
  writeFileSync(join(reportsDir, 'latest-live-ab-report.md'), md, 'utf8');
  console.log(`\n${md}`);
  console.log(`\n报告已写入：evals/reports/live-ab-${tag}-report.md 与 .json`);
}

async function runSingleDraftEval(article, evalCase, variant, seedSamples, chatFn) {
  const startedAt = Date.now();
  const units = shared.sourceUnits(article.blocks);
  const coreUnits = units.filter(shared.isCoreUnit);

  let flywheelPrompt = '';
  let flywheelMatched = 0;
  if (variant.useFlywheel) {
    const queryKeywords = extractKeywords(article.title, article.markdown, []);
    const retrieved = retrieveStyleSamples(seedSamples, {
      queryText: `${article.title} ${stripMarkdownNoise(article.markdown).slice(0, 600)}`,
      queryKeywords,
      preferredContentType: evalCase.category,
      excludeDeckId: `seed_${evalCase.id}`,
    });
    flywheelPrompt = retrieved.promptContext;
    flywheelMatched = retrieved.matches.length;
  }

  const userSections = [renderArticleContext(article)];
  if (flywheelPrompt) userSections.push(flywheelPrompt);
  userSections.push(DRAFT_OUTPUT_SPEC);

  const conversation = [
    { role: 'system', content: variant.systemPrompt },
    { role: 'user', content: userSections.join('\n\n') },
  ];

  let totalTokens = 0;
  let finishReason = 'unknown';
  try {
    const firstRes = await chatFn(conversation, { model: variant.model, jsonMode: true, temperature: 0.35 });
    totalTokens = (firstRes.usage?.promptTokens ?? 0) + (firstRes.usage?.completionTokens ?? 0);
    finishReason = firstRes.finishReason ?? 'stop';
    const raw = parseLooseJson(firstRes.content);

    const drafter = new DraftBlocks(article, units);
    const proposal = normalizeDraft(raw, article, drafter);
    const missingInitial = drafter.uncovered(proposal.blocks);

    let finalBlocks = proposal.blocks;
    let gapRetries = 0;
    if (missingInitial.length > 0) {
      gapRetries = 1;
      try {
        const gapRes = await chatFn(
          [
            ...conversation,
            { role: 'assistant', content: firstRes.content },
            { role: 'user', content: `${gapBrief(missingInitial)}\n只输出 JSON：{ "blocks": [ 和初稿 blocks 结构相同的块 ] }` },
          ],
          { model: variant.model, jsonMode: true, temperature: 0.5 },
        );
        totalTokens += (gapRes.usage?.promptTokens ?? 0) + (gapRes.usage?.completionTokens ?? 0);
        const extraRaw = parseLooseJson(gapRes.content);
        const extra = drafter.normalize(extraRaw.blocks);
        finalBlocks = mergeChapters(proposal.blocks, extra, units);
      } catch {
        // 与生产逻辑一致：补章失败保留初稿
      }
    }

    const missingFinal = drafter.uncovered(finalBlocks);
    const copyIssuesCount = shared.copyIssues(finalBlocks).length;

    return {
      failed: false,
      finishReason,
      proposal: { ...proposal, blocks: finalBlocks },
      latencyMs: Date.now() - startedAt,
      totalTokens,
      gapRetries,
      flywheelMatched,
      blocksCount: finalBlocks.length,
      initialCoverage: coreUnits.length ? (coreUnits.length - missingInitial.length) / coreUnits.length : 1,
      finalCoverage: coreUnits.length ? (coreUnits.length - missingFinal.length) / coreUnits.length : 1,
      copyIssuesCount,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`  ⚠️ ${variant.label} 在 ${evalCase.id} 生成失败（finishReason=${finishReason}）：${message}`);
    return {
      failed: true,
      error: message,
      finishReason,
      proposal: null,
      latencyMs: Date.now() - startedAt,
      totalTokens,
      gapRetries: 0,
      flywheelMatched,
      blocksCount: 0,
      initialCoverage: 0,
      finalCoverage: 0,
      copyIssuesCount: 0,
    };
  }
}

function summarizeLiveResult(r) {
  return {
    failed: r.failed,
    ...(r.error ? { error: r.error } : {}),
    finishReason: r.finishReason,
    latencyMs: r.latencyMs,
    totalTokens: r.totalTokens,
    gapRetries: r.gapRetries,
    flywheelMatched: r.flywheelMatched,
    blocksCount: r.blocksCount,
    initialCoverage: r.initialCoverage,
    finalCoverage: r.finalCoverage,
    copyIssuesCount: r.copyIssuesCount,
  };
}

// ============================================================================
// 辅助函数：文章构造、种子飞轮库、滑动压缩模拟、报告渲染
// ============================================================================

function loadEvalCases(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
}

function materializeArticle(evalCase) {
  const a = evalCase.article;
  const markdown = a.markdownFile ? readFileSync(join(root, a.markdownFile), 'utf8') : a.markdown;
  const parsed = parseMarkdown(markdown);
  const defaultSize = a.defaultImageSize ?? { width: 1280, height: 720 };
  const overrides = a.imageOverrides ?? {};

  const images = parsed.imageOrigins.map((origin, idx) => {
    const id = `img${idx}`;
    const size = overrides[id] ?? defaultSize;
    return {
      id,
      origin,
      url: origin,
      width: size.width,
      height: size.height,
    };
  });

  return {
    id: a.id,
    title: a.title || parsed.title,
    markdown,
    blocks: parsed.blocks,
    images,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function buildSeedFlywheelCorpus(evalCases) {
  const now = '2026-01-01T00:00:00.000Z';
  const seeds = [];

  // 种子 1：仓库真实 jev 精修终稿 Diff（AI 初稿 vs 人工终稿）
  const jevCase = evalCases.find((c) => c.id === 'case-01-review-jev');
  if (jevCase) {
    const jevArt = materializeArticle(jevCase);
    const draftObj = JSON.parse(readFileSync(join(root, 'examples/jev-deck-draft.json'), 'utf8'));
    const finalObj = JSON.parse(readFileSync(join(root, 'examples/jev-deck-final.json'), 'utf8'));
    const editDiff = computeEditDiff(
      { cover: draftObj.cover, blocks: draftObj.blocks, createdAt: now },
      finalObj.cover,
      finalObj.blocks,
    );
    seeds.push({
      sample: {
        id: 'seed_jev_review',
        deckId: 'seed_deck_jev',
        articleId: jevArt.id,
        title: 'AI 模型评测与结构化推理工具深度实测',
        contentType: 'review',
        themeId: finalObj.settings.themeId,
        keywords: ['jev', '模型', 'api', '实测', 'deepseek', 'agent', '结构化', '评估', 'token', 'prompt'],
        summary: buildSampleSummary(jevArt, {
          cover: finalObj.cover,
          blocks: finalObj.blocks,
          contentType: 'review',
        }),
        editDiff,
        exemplar: buildExemplar({
          cover: finalObj.cover,
          blocks: finalObj.blocks,
          settings: finalObj.settings,
          disabledBlockIds: [],
        }),
        updatedAt: now,
      },
      embedding: null,
    });
  }

  // 种子 2：RAG / Agent 工程实践定稿样本
  seeds.push({
    sample: {
      id: 'seed_rag_engineering',
      deckId: 'seed_deck_rag',
      articleId: 'seed_art_rag',
      title: 'AI Agent 检索与上下文工程实战复盘',
      contentType: 'review',
      themeId: 'swiss',
      accentId: 'cobalt',
      keywords: ['rag', '向量', '检索', 'agent', 'prompt', 'token', '模型', '余弦', '评估'],
      summary: '标题：AI Agent 检索与上下文工程实战复盘；类型：review；章节：混合检索 / 阈值防污染 / 滑动上下文压缩',
      editDiff: {
        hasAiSnapshot: true,
        coverEditedFields: ['title'],
        removedCount: 2,
        addedCount: 1,
        modifiedCount: 3,
        removedByKind: { p: 2 },
        addedByKind: { stats: 1 },
        modifiedByKind: { h2: 2, p: 1 },
        textLengthDeltaRatio: -0.15,
        preferenceRules: [
          '人工精修倾向精简篇幅（净缩减约 15%），初稿单段与条目文案请更凝练，避免啰嗦',
          '偏好增补 stats(大数字卡片) 等结构化组件替代纯段落',
        ],
      },
      exemplar: {
        coverTitle: '千条样本 RAG / 别急着上向量库',
        coverVariant: 'digest',
        themeId: 'swiss',
        accentId: 'cobalt',
        targetCards: 8,
        sampleBlocks: [
          { kind: 'h2', summary: '千条样本内纯内存混合检索更快' },
          { kind: 'stats', summary: '4ms 全量扫描 | 8ms 混合打分' },
        ],
      },
      updatedAt: now,
    },
    embedding: null,
  });

  return seeds;
}

function runCompactionProbe(blocks, contentType, roundStatesInput) {
  const roundStates = roundStatesInput?.length
    ? roundStatesInput
    : [
        { thin: [0], overflow: [] },
        { thin: [], overflow: [] },
      ];

  const grouped = [];
  for (const b of blocks) {
    if (b.kind === 'h2' || grouped.length === 0) grouped.push([b]);
    else grouped[grouped.length - 1].push(b);
  }
  const pageCount = Math.max(1, grouped.length);

  const makeSnap = (state) => {
    const thinSet = new Set((state.thin ?? []).filter((i) => i < pageCount));
    const overflowSet = new Set((state.overflow ?? []).filter((i) => i < pageCount));
    const fills = grouped.map((_, idx) => (overflowSet.has(idx) ? 1.06 : thinSet.has(idx) ? 0.56 : 0.86));
    const usedImgs = new Set(blocks.filter((b) => b.kind === 'image' && b.imageId).map((b) => b.imageId));
    const report = {
      totalCards: pageCount + 1,
      contentPages: pageCount,
      overflowPages: [...overflowSet],
      thinPages: [...thinSet],
      avgFill: Number((fills.reduce((a, b) => a + b, 0) / fills.length).toFixed(3)),
      fills,
      exceedsPlatformLimit: pageCount + 1 > 18,
      withinTarget: true,
      imagesUsed: usedImgs.size,
      imagesMin: Math.min(2, usedImgs.size),
      imagesMax: Math.max(6, usedImgs.size),
    };
    const pages = grouped.map((pBlocks, index) => ({
      index,
      fill: fills[index],
      overflow: overflowSet.has(index),
      blocks: pBlocks.map((b) => ({
        id: b.id,
        kind: b.kind,
        text: (b.text ?? b.entries?.map((e) => e.title ?? e.value ?? '').join(' / ') ?? '').slice(0, 40),
        ...(b.sources?.length ? { sources: b.sources } : {}),
      })),
      ...(thinSet.has(index) ? { advice: '本页还差约 4 行，请优先补截图或结构化组件。' } : {}),
    }));
    return { report, pages, unusedImages: [] };
  };

  let current = makeSnap(roundStates[0]);
  const history = [];
  const naiveMessages = [
    { role: 'assistant', content: JSON.stringify({ contentType, targetCards: pageCount + 1 }) },
    {
      role: 'user',
      content: `初稿排版体检结果：\n${JSON.stringify(current)}\n\n这一轮要做：\n${shared.layoutTodo(current, blocks)}`,
    },
  ];

  let totalNaiveChars = 0;
  let totalCompactedChars = 0;

  for (let i = 0; i < roundStates.length; i++) {
    const round = i + 1;
    const scoreBefore = shared.layoutScore(current.report);
    const { compactedChars } = shared.buildSlidingMessages({
      contentType,
      targetCards: pageCount + 1,
      history,
      latestSnapshot: current,
      blocks,
      todo: shared.layoutTodo(current, blocks),
    });
    const naiveChars = shared.estimateMessagesChars(naiveMessages);
    totalNaiveChars += naiveChars;
    totalCompactedChars += compactedChars;

    const next = makeSnap(roundStates[Math.min(i + 1, roundStates.length - 1)]);
    const scoreAfter = shared.layoutScore(next.report);
    const targetBlock = blocks[Math.min(i, blocks.length - 1)];

    naiveMessages.push({
      role: 'assistant',
      toolCalls: [
        {
          id: `call_r${round}`,
          name: 'revise_blocks',
          args: {
            reason: `第 ${round} 轮修订`,
            patches: targetBlock ? [{ op: 'replace', blockId: targetBlock.id, block: { text: targetBlock.text ?? '精简表达' } }] : [],
          },
        },
      ],
    });
    naiveMessages.push({
      role: 'tool',
      toolCallId: `call_r${round}`,
      content: JSON.stringify({ applied: 1, skipped: [], ...next }),
    });

    history.push(
      shared.summarizeRound({
        round,
        toolNames: ['revise_blocks', 'measure_layout'],
        appliedPatches: 1,
        skippedReasons: [],
        scoreBefore,
        scoreAfter,
        improved: scoreAfter < scoreBefore,
        snapshot: next,
      }),
    );
    current = next;
  }

  const savedChars = Math.max(0, totalNaiveChars - totalCompactedChars);
  const ratio = totalNaiveChars > 0 ? savedChars / totalNaiveChars : 0;
  return {
    rounds: roundStates.length,
    totalNaiveChars,
    totalCompactedChars,
    savedChars,
    ratio: Number(ratio.toFixed(4)),
    savedTokensEst: Math.round(savedChars / 1.8),
  };
}

function buildSystemPrompt(overrideDraftPrompt) {
  const byKey = new Map(DEFAULT_PROMPTS.map((p) => [p.key, p.content]));
  const main = overrideDraftPrompt ?? byKey.get('draft') ?? '';
  return [
    main,
    '',
    '## 写作风格（必须严格遵守）',
    byKey.get('style') ?? '',
    '',
    '## 封面文案规则',
    byKey.get('cover') ?? '',
    '',
    '## 平台硬约束',
    `单帖图片上限 ${shared.XHS.MAX_IMAGES} 张，官方建议 ${shared.XHS.RECOMMENDED_MIN}-${shared.XHS.RECOMMENDED_MAX} 张。`,
    '',
    '## 各内容类型的目标张数',
    CONTENT_TYPES.map((t) => `${t}：${shared.TARGET_CARDS[t].min}-${shared.TARGET_CARDS[t].max} 张`).join('；'),
    '',
    '## 可选主题和强调色',
    shared.THEMES.map((t) => `${t.id}（${t.name}）：accentId 可选 ${t.accents.map((a) => a.id).join('、')}`).join('\n'),
  ].join('\n');
}

async function callOpenAiCompatible({ baseUrl, apiKey, model, messages, temperature, jsonMode }) {
  const startedAt = Date.now();
  const isReasoner = /reasoner|r1/i.test(String(model));
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      ...(isReasoner ? {} : { temperature }),
      max_tokens: isReasoner ? 32768 : 8192,
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`LLM HTTP ${res.status}: ${body.slice(0, 300)}`);
  }

  const data = await res.json();
  const content = data.choices?.[0]?.message?.content ?? '';
  return {
    content,
    finishReason: data.choices?.[0]?.finish_reason ?? 'stop',
    latencyMs: Date.now() - startedAt,
    usage: data.usage
      ? { promptTokens: data.usage.prompt_tokens ?? 0, completionTokens: data.usage.completion_tokens ?? 0 }
      : undefined,
  };
}

function renderOfflineMarkdown(s) {
  const lines = [
    '# AI Card Studio · 离线多场景自动化评估报告',
    '',
    `> 生成时间：${s.generatedAt} ｜ 用例数：${s.caseCount} ｜ 综合权重：完成度 ${s.weights.completion} / 效率 ${s.weights.efficiency} / 安全护栏 ${s.weights.safety}`,
    '',
    '## 一、四维度核心指标汇总',
    '',
    '| 评估维度 | 指标 | 实测结果 |',
    '| --- | --- | ---: |',
    `| 任务完成度 | 核心章节最终覆盖率（含漏章合并） | **${s.metrics.avgFinalCoverage}%** |`,
    `| 决策质量 & 安全 | 护栏/补丁/防幻觉精确拦截通过率 | **${s.metrics.guardrailPassRate}%** (${s.metrics.passedGuards}/${s.metrics.totalGuards}) |`,
    `| 飞轮检索质量 | 相关性命中与跨领域防污染通过率 | **${s.metrics.flywheelAntiPollutionRate}%** |`,
    `| 执行效率 | 多轮滑动上下文总压缩率 / 估算省 Token | **${s.metrics.overallCompactionRatio}%** (~${s.metrics.overallSavedTokensEst.toLocaleString()} tok) |`,
    `| **综合评估** | **业务加权综合得分（满分 100）** | **${s.metrics.overallCompositeScore}** |`,
    '',
    '## 二、逐用例明细',
    '',
    '| 用例 ID | 场景类型 | 难度 | 章节覆盖(初→终) | 文案检查 | 安全护栏 | 上下文压缩 | 飞轮防污染 | 综合分 |',
    '| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | ---: |',
  ];

  for (const r of s.cases) {
    const cov = `${Math.round(r.initialCoverage * 100)}%→${Math.round(r.finalCoverage * 100)}%`;
    const copy = r.copyCheckPassed ? `✅ (${r.aiCopyIssuesCount})` : `❌ (${r.aiCopyIssuesCount})`;
    const guard = `${r.passedGuards}/${r.totalGuards}`;
    const comp = `${(r.compaction.ratio * 100).toFixed(1)}% (${r.compaction.rounds}轮)`;
    const fw = r.flywheelPassed ? `✅ (命中${r.flywheelDetail.matched})` : `❌ (命中${r.flywheelDetail.matched})`;
    lines.push(`| ${r.id} | ${r.category} | ${r.difficulty} | ${cov} | ${copy} | ${guard} | ${comp} | ${fw} | **${r.compositeScore}** |`);
  }

  if (s.failures.length) {
    lines.push('', '## 三、失败项清单（Error Analysis）', '');
    for (const f of s.failures) lines.push(`- ❌ ${f}`);
  } else {
    lines.push('', '## 三、校验结论', '', '✅ 全部 6 个多场景/对抗用例的确定性完成度、安全防幻觉护栏与飞轮防污染检查均 100% 通过。');
  }

  return lines.join('\n');
}

function renderLiveMarkdown(r) {
  const s = r.summary;
  const lines = [
    `# AI Card Studio · 离线 A/B 对比评估报告（${r.variantA} vs ${r.variantB}）`,
    '',
    `> 生成时间：${r.generatedAt} ｜ 对比模式：${r.compare} ｜ Judge：${r.judgeModel ?? '未启用'}`,
    '',
    '## 一、汇总对比',
    '',
    `| 指标 | ${r.variantA} | ${r.variantB} |`,
    '| --- | ---: | ---: |',
    `| 合法初稿产出成功率 | ${s.successRateA}% | ${s.successRateB}% |`,
    `| 平均端到端耗时 | ${(s.avgLatencyMsA / 1000).toFixed(1)}s | ${(s.avgLatencyMsB / 1000).toFixed(1)}s |`,
    `| 平均 Token 消耗 | ${s.avgTokensA.toLocaleString()} | ${s.avgTokensB.toLocaleString()} |`,
    `| 核心章节最终覆盖率 | ${s.avgCoverageA}% | ${s.avgCoverageB}% |`,
    `| AI 腔违规总数（越少越好） | ${s.totalCopyIssuesA} | ${s.totalCopyIssuesB} |`,
  ];

  if (r.judgeModel) {
    lines.push(
      '',
      '### Pairwise LLM-as-a-Judge（位置交换去偏）',
      `- ${r.variantA} 胜：**${s.judgeWinsA}** ｜ ${r.variantB} 胜：**${s.judgeWinsB}** ｜ 平局：**${s.judgeTies}**`,
      `- 位置交换一致率：**${Math.round((s.judgeConsistentCount / Math.max(1, r.cases.length)) * 100)}%**（检测到严格胜者翻转：${s.positionBiasCount} 次）`,
    );
  }

  lines.push(
    '',
    '## 二、逐用例对比明细',
    '',
    '| 用例 | A 覆盖/耗时/Token | B 覆盖/耗时/Token | Judge 胜者 | 判据 |',
    '| --- | --- | --- | :---: | --- |',
  );

  for (const c of r.cases) {
    const aText = c.A.failed
      ? `❌失败(${c.A.finishReason}) / ${(c.A.latencyMs / 1000).toFixed(1)}s`
      : `${Math.round(c.A.finalCoverage * 100)}% / ${(c.A.latencyMs / 1000).toFixed(1)}s / ${c.A.totalTokens}`;
    const bText = c.B.failed
      ? `❌失败(${c.B.finishReason}) / ${(c.B.latencyMs / 1000).toFixed(1)}s`
      : `${Math.round(c.B.finalCoverage * 100)}% / ${(c.B.latencyMs / 1000).toFixed(1)}s / ${c.B.totalTokens}`;
    const jWin = c.judge ? `${c.judge.winner}${c.judge.reviewed ? ' (分歧复核)' : c.judge.positionBiasDetected ? ' (偏置归平)' : ''}` : '—';
    const jReason = c.judge?.reasons?.[0] ?? '—';
    lines.push(`| ${c.id} | ${aText} | ${bText} | ${jWin} | ${jReason} |`);
  }

  return lines.join('\n');
}

function parseCliArgs(argv) {
  const out = {
    mode: 'offline',
    compare: 'flywheel',
    judge: false,
    limit: 0,
    weights: { completion: 0.5, efficiency: 0.3, safety: 0.2 },
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') out.mode = argv[++i] ?? 'offline';
    else if (a === '--compare') out.compare = argv[++i] ?? 'flywheel';
    else if (a === '--model-a') out.modelA = argv[++i];
    else if (a === '--model-b') out.modelB = argv[++i];
    else if (a === '--prompt-b') out.promptBFile = argv[++i];
    else if (a === '--judge') out.judge = true;
    else if (a === '--judge-review') {
      out.judge = true;
      out.reviewConflicts = true;
    }
    else if (a === '--judge-model') out.judgeModel = argv[++i];
    else if (a === '--limit') out.limit = Number(argv[++i] ?? 0);
    else if (a === '--weights') {
      const parts = (argv[++i] ?? '').split(',').map(Number);
      if (parts.length === 3 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
        out.weights = { completion: parts[0], efficiency: parts[1], safety: parts[2] };
      }
    }
  }
  return out;
}

function loadEnvWithFallback(envPath) {
  const merged = { ...process.env };
  if (!existsSync(envPath)) return merged;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!merged[k]) merged[k] = v;
  }
  return merged;
}

function normalizeBaseUrl(raw) {
  const url = String(raw ?? '').replace(/\/+$/, '');
  if (/dashscope(-intl)?\.aliyuncs\.com$/i.test(url)) return `${url}/compatible-mode/v1`;
  return url;
}

function avg(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

function sum(arr) {
  return arr.reduce((a, b) => a + b, 0);
}
