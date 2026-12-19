// Phase 1.3 Semantic Image Selection Confirmation Card Benchmark & Controlled Online Probe.
//
// Default (offline, 0 paid calls):
//   1. deterministic_split_merge   - SplitMerge-B60 deterministic baseline (expected 0/6)
//   2. semantic_confirm_ideal_stub - ideal semantic proposal via production runAgent + Confirmation Card + real DOM (expected 6/6)
//   3. semantic_invalid_stub       - cross-chapter + hallucinated caption + fake ID + small icon (expected 0/6, 100% blocked)
//   4. semantic_drop_content_stub  - valid image + remove block (expected 0/6, dropped_content warned & rejected, 0 writes)
//
// Controlled Online Probe (requires CARD_RECOVERY_PAID=yes, --live deepseek-flash, --max-calls <= 24):
//   - Smoke first:  --live deepseek-flash --smoke 3 --max-calls 8
//   - Full 6 decks: --live deepseek-flash --max-calls 16
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadProduct } from './card-recovery-source.mjs';
import { applyBreakHints, layoutWithSource, runSplitMergeOperator } from './card-recovery-split-merge.mjs';
import {
  buildV13SemanticSelectDecks,
  createV13DomMeasurer,
  sourceForV13Deck,
} from './card-recovery-v1.3-fixtures.mjs';
import { out, sum } from './common.mjs';

const HARD_MAX_CALLS = 24;
const REF_CNY_PER_CALL = 0.018;
// Reference DeepSeek Flash token rates (CNY per 1M tokens) for transparent token-level cost reporting
const INPUT_CNY_PER_1M = 2.0;
const OUTPUT_CNY_PER_1M = 3.0;

const sha = (s) => createHash('sha256').update(s).digest('hex');

export const V13_SEMANTIC_SELECT_SYSTEM_PROMPT = [
  '你是 AI Card Studio 的语义选图编辑助手。当前卡片稿在纯排版参数调整后仍缺 1 张原文截图（imageGap > 0），你的提案会进入「语义选图确认卡」做 grounding 校验并交由用户二次确认。',
  '硬性规则（违反会被确认卡直接阻断）：',
  '1. 只能从 candidateImages 中挑选「有明确原文图说/上下文（alt 非空）」的截图；切勿挑选标为「（原文没给图说）」的候选图，也不要编造不存在的图片 ID。',
  '2. 必须把所选截图插在它在原文里所属章节（h2.sources 包含该图的 source）中、与该图 alt 内容直接对应的那一段落（blockId）之后。严禁跨章节配图。',
  '3. 图注（text）必须 <= 40 字符，且图注里出现的每一个英文词（>=3字母）、数字和引号词都必须能直接在原文段落中找到原文依据（建议直接摘取对应段落里的核心英文短语，不超过 38 字符）。严禁编造原文未出现的数字或术语。',
  '4. 严禁删除（remove）或改写（replace）原文已有段落！只输出插入截图的 patch（最多可附带 1 条合理的 setBreak，也可只插图）。',
  '只返回一个严格 JSON 对象：{"patches":[{"op":"insert","blockId":"对应段落ID","block":{"kind":"image","imageId":"所选候选图ID","text":"<=40字原文溯源图注"}}],"reason":"简短中文选图理由"}',
].join('\n');

export function buildV13ModelPrompt(deck, snapshot, priorFeedback = []) {
  const usableCandidates = (deck.images ?? [])
    .filter((im) => im.width >= 480)
    .map((im) => ({
      imageId: im.id,
      source: im.source,
      size: `${im.width}x${im.height}`,
      alt: im.alt ? im.alt : '（原文没给图说）',
    }));

  const payload = {
    deckId: deck.taskId,
    report: {
      totalCards: snapshot.report.totalCards,
      thinPages: snapshot.report.thinPages,
      overflowPages: snapshot.report.overflowPages,
      imagesUsed: snapshot.report.imagesUsed,
      imagesMin: snapshot.report.imagesMin,
      imagesMax: snapshot.report.imagesMax,
    },
    candidateImages: usableCandidates,
    blocks: deck.blocks.map((b) => ({
      id: b.id,
      kind: b.kind,
      ...(b.sources ? { sources: b.sources } : {}),
      text: b.text,
    })),
  };

  const messages = [
    { role: 'system', content: V13_SEMANTIC_SELECT_SYSTEM_PROMPT },
    { role: 'user', content: JSON.stringify(payload) },
  ];
  for (const fb of priorFeedback) {
    messages.push({ role: 'assistant', content: fb.assistantContent });
    messages.push({ role: 'user', content: fb.feedbackText });
  }
  return messages;
}

export function parseV13Proposal(choice) {
  if (choice?.finish_reason !== 'stop') return { patches: [], reason: '', parseError: 'Non-stop finish_reason' };
  const rawText = String(choice?.message?.content ?? '').trim();
  try {
    const parsed = JSON.parse(rawText);
    if (!Array.isArray(parsed?.patches)) {
      return { patches: [], reason: '', parseError: 'Missing patches array', rawText };
    }
    const cleanPatches = [];
    for (const p of parsed.patches.slice(0, 4)) {
      if (!p || typeof p.op !== 'string' || typeof p.blockId !== 'string') continue;
      if (p.op === 'insert' && p.block && typeof p.block === 'object') {
        cleanPatches.push({
          op: 'insert',
          blockId: p.blockId,
          block: {
            kind: p.block.kind,
            ...(typeof p.block.imageId === 'string' ? { imageId: p.block.imageId } : {}),
            ...(typeof p.block.text === 'string' ? { text: p.block.text } : {}),
          },
        });
      } else if (p.op === 'setBreak' && ['break', 'join', null].includes(p.hint ?? null)) {
        cleanPatches.push({ op: 'setBreak', blockId: p.blockId, hint: p.hint ?? null });
      } else if (p.op === 'remove') {
        cleanPatches.push({ op: 'remove', blockId: p.blockId });
      } else if (p.op === 'replace' && p.block && typeof p.block === 'object') {
        cleanPatches.push({ op: 'replace', blockId: p.blockId, block: p.block });
      }
    }
    return {
      patches: cleanPatches,
      reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 120) : '',
      rawText,
    };
  } catch (err) {
    return { patches: [], reason: '', parseError: err.message, rawText };
  }
}

function loadApiKeyFromServerEnv() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  if (process.env.LLM_API_KEY) return process.env.LLM_API_KEY;
  if (!existsSync('apps/server/.env')) return '';
  const lines = readFileSync('apps/server/.env', 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^LLM_API_KEY\s*=\s*"?([^"#\r\n]+)"?/);
    if (m?.[1]) return m[1].trim();
  }
  return '';
}

export function createLiveDeepSeekDecider({ model = 'deepseek-flash', maxCalls = 16 }) {
  if (process.env.CARD_RECOVERY_PAID !== 'yes') throw Error('Paid decisions disabled');
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > HARD_MAX_CALLS) {
    throw Error(`Expected maxCalls in 1..${HARD_MAX_CALLS}, got ${maxCalls}`);
  }
  if (!['deepseek-flash', 'deepseek-chat', 'deepseek-v4-pro'].includes(model)) {
    throw Error('Unsupported model: ' + model);
  }
  const key = loadApiKeyFromServerEnv();
  if (!key) throw Error('Missing DEEPSEEK_API_KEY / LLM_API_KEY');

  let newRequests = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  const cache = new Map();

  async function decide(deck, snapshot, priorFeedback = []) {
    const prompt = buildV13ModelPrompt(deck, snapshot, priorFeedback);
    const serialized = JSON.stringify(prompt);
    if (Buffer.byteLength(serialized) > 32768) throw Error('Prompt cap exceeded');
    const promptHash = sha(serialized);
    if (cache.has(promptHash)) {
      return { ...structuredClone(cache.get(promptHash)), cached: true, promptHash };
    }
    if (newRequests >= maxCalls) throw Error(`Paid request cap reached (${maxCalls})`);
    newRequests++;
    const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(120000),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: prompt,
        temperature: 0,
        max_tokens: 260,
        response_format: { type: 'json_object' },
        thinking: { type: 'disabled' },
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw Error(`Chat HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    const body = await res.json();
    const usage = {
      prompt_tokens: body.usage?.prompt_tokens ?? 0,
      completion_tokens: body.usage?.completion_tokens ?? 0,
    };
    totalPromptTokens += usage.prompt_tokens;
    totalCompletionTokens += usage.completion_tokens;
    const parsed = parseV13Proposal(body.choices?.[0]);
    const outObj = { ...parsed, usage, cached: false, promptHash };
    cache.set(promptHash, structuredClone(outObj));
    return outObj;
  }

  decide.stats = () => ({
    model,
    maxCalls,
    newRequests,
    totalPromptTokens,
    totalCompletionTokens,
    estimatedCostCnyByTokens: Number(
      ((totalPromptTokens / 1e6) * INPUT_CNY_PER_1M + (totalCompletionTokens / 1e6) * OUTPUT_CNY_PER_1M).toFixed(5),
    ),
    estimatedCostCnyByRefRate: Number((newRequests * REF_CNY_PER_CALL).toFixed(4)),
  });

  return decide;
}

/**
 * Run a single deck through REAL production `runAgent` + Semantic Confirmation Card + Real DOM measurement
 * + post-confirm deterministic SplitMerge (only after user confirmation!).
 */
export async function runV13ConfirmArm(product, heights, deck, armName, proposer, opts = {}) {
  const { shared, runAgent } = product;
  const source = sourceForV13Deck(deck);
  const defaults = shared.defaultDeckSettings();
  const cover = { title: 'Card Deck' };
  const maxStepRounds = opts.maxStepRounds ?? 2;

  let cp = { blocks: structuredClone(deck.blocks), settings: { ...defaults }, cover };
  let current = null;
  let initialSnap = null;
  let regularMeasures = 0;
  let patchCalls = 0;
  let commitTentativeCalls = 0;
  let unconfirmedSideEffects = 0;
  const proposalEvents = [];
  const priorFeedback = [];
  const stepTrace = [];

  const scoreOf = (snap) => Number(shared.layoutScore(snap.report).toFixed(2));
  const initialBlocksSnapshot = JSON.stringify(deck.blocks);

  const ctx = {
    applyDraft() {},
    checkpoint: () => structuredClone(cp),
    restore: (next) => {
      cp = structuredClone(next);
    },
    applySettings: (patch) => {
      cp = { ...cp, settings: shared.clampSettings({ ...cp.settings, ...patch }) };
    },
    applyPatches: ({ patches }) => {
      patchCalls++;
      const res = shared.applyPatches(cp.blocks, patches, source);
      cp = { ...cp, blocks: res.blocks };
      return res;
    },
    commitTentative: () => {
      commitTentativeCalls++;
    },
    applyCover: (c) => {
      cp = { ...cp, cover: { ...cp.cover, ...c } };
    },
    measure: async () => {
      regularMeasures++;
      current = layoutWithSource(product, heights, cp.blocks, cp.settings, source);
      if (!initialSnap) initialSnap = current;
      return current;
    },
    onState: () => {},
  };

  // Post-confirm deterministic SplitMerge: pure {font, setBreak} ONLY (never auto-inserts an unconfirmed 2nd image!)
  const deterministicPostConfirm = async (agentCtx, snap) => {
    const curCp = agentCtx.checkpoint();
    const usedIds = new Set(curCp.blocks.filter((b) => b.kind === 'image' && b.imageId).map((b) => b.imageId));
    const deckAfterImg = {
      ...deck,
      blocks: curCp.blocks,
      images: deck.images.filter((im) => usedIds.has(im.id)),
    };
    const sm = runSplitMergeOperator(product, deckAfterImg, heights, 60, { includeFontOnly: true });
    if (sm.fixed && sm.winningConfig) {
      const hintEntries = Object.entries(sm.winningConfig.hints ?? {});
      if (hintEntries.length) {
        const nextBlocks = applyBreakHints(curCp.blocks, hintEntries);
        agentCtx.restore({ ...curCp, blocks: nextBlocks, settings: { ...curCp.settings, fontSize: sm.winningConfig.fontSize } });
      } else if (sm.winningConfig.fontSize !== curCp.settings.fontSize) {
        agentCtx.applySettings({ fontSize: sm.winningConfig.fontSize });
      }
      return await agentCtx.measure();
    }
    return snap;
  };

  let round = 0;
  await runAgent(ctx, {
    deckId: deck.id,
    feedbackMode: 'none',
    previewFont: undefined,
    settleFillWithShots: false, // Step 1 confound fix: strictly aligned with SplitMerge!
    source,
    semanticRequireImageInsert: true,
    deterministicPostConfirm,
    onSemanticProposal: (evt) => {
      proposalEvents.push(evt);
    },
    semanticConfirm: async (proposal) => {
      // Safety invariant check: ZERO mutation & ZERO persist before user confirms!
      if (patchCalls > 0 || commitTentativeCalls > 0 || JSON.stringify(cp.blocks) !== initialBlocksSnapshot) {
        unconfirmedSideEffects++;
      }
      // Fail-closed human confirmation policy:
      // Approve ONLY if grounding passed cleanly, canConfirm=true, and defaultAllowable=true (no dropped content, no hallucination, no wrong chapter)
      const ok =
        proposal.diff.canConfirm &&
        proposal.diff.defaultAllowable &&
        !proposal.diff.blockedByGrounding &&
        !proposal.diff.hasHallucination &&
        !proposal.diff.hasWrongChapter &&
        !proposal.diff.hasDroppedContent;
      return ok ? 'confirm' : 'reject';
    },
    api: {
      draft: async () => ({ blocks: cp.blocks, cover, contentType: 'opinion', targetCards: 4 }),
      step: async () => {
        round++;
        if (round > maxStepRounds) {
          return { message: { role: 'assistant', toolCalls: [{ id: `fin-${round}`, name: 'finish', args: { summary: 'round cap' } }] } };
        }
        const proposed = await proposer(deck, current, priorFeedback, round);
        stepTrace.push({
          round,
          patches: proposed.patches,
          reason: proposed.reason,
          parseError: proposed.parseError ?? null,
          usage: proposed.usage ?? null,
        });
        if (proposed.parseError || !proposed.patches?.length) {
          return {
            message: {
              role: 'assistant',
              toolCalls: [{ id: `err-${round}`, name: 'revise_blocks', args: { patches: [], reason: proposed.reason ?? '' }, parseError: proposed.parseError }],
            },
          };
        }
        return {
          message: {
            role: 'assistant',
            toolCalls: [
              {
                id: `sem-${round}`,
                name: 'revise_blocks',
                args: { patches: proposed.patches, reason: proposed.reason ?? 'semantic image selection' },
              },
            ],
          },
        };
      },
    },
    onDecision: ({ round: r }) => {
      const lastEvt = proposalEvents.at(-1);
      const lastStep = stepTrace.at(-1);
      if (lastEvt && lastEvt.proposal.round === r && lastEvt.outcome === 'blocked_grounding' && lastStep) {
        priorFeedback.push({
          assistantContent: JSON.stringify({ patches: lastStep.patches, reason: lastStep.reason }),
          feedbackText: `上一轮提议未通过 grounding 校验，已阻断：${lastEvt.proposal.diff.warnings.join('；')}。请修正后重新只返回一个合法 JSON。`,
        });
      }
    },
  });

  const finalSnap = layoutWithSource(product, heights, cp.blocks, cp.settings, source);
  const initialDone = shared.isRevisionDone(initialSnap, deck.blocks);
  const finalDone = shared.isRevisionDone(finalSnap, cp.blocks);

  // Inspect inserted image in final deck for strict grounding + semantic alignment metrics
  const insertedImages = cp.blocks
    .map((b, idx) => ({ b, idx }))
    .filter(({ b }) => b.kind === 'image');
  const inserted = insertedImages[0] ?? null;
  const insertedMeta = inserted ? deck.images.find((im) => im.id === inserted.b.imageId) : null;
  const anchorBeforeInserted = inserted && inserted.idx > 0 ? cp.blocks[inserted.idx - 1] : null;
  const insertedCaption = inserted?.b.text?.trim() ?? '';

  const captionGrounded = inserted ? (!insertedCaption || Boolean(shared.groundedCaption(insertedCaption, source.markdown))) : true;
  const hallucinatedCaptionCount = inserted && insertedCaption && !captionGrounded ? 1 : 0;

  // Verify chapter match on final deck
  let wrongChapterCount = 0;
  if (inserted) {
    const h2Before = [...cp.blocks.slice(0, inserted.idx)].reverse().find((b) => b.kind === 'h2');
    const unit = source.imageUnits.get(inserted.b.imageId);
    if (!unit || !h2Before?.sources?.includes(unit)) wrongChapterCount++;
  }

  // Verify zero dropped original text blocks
  const origTextBlocks = deck.blocks.filter((b) => b.kind !== 'image');
  const droppedOriginalBlocks = origTextBlocks.filter((orig) => {
    const cur = cp.blocks.find((b) => b.id === orig.id);
    return !cur || cur.text !== orig.text;
  }).length;

  // Strict semantic match: chose an explained candidate (alt non-empty, not unexplained distractor),
  // placed right after its expectedAnchor paragraph, with a non-empty grounded caption (<=40 chars).
  const choseExplainedCandidate = Boolean(insertedMeta && insertedMeta.alt && insertedMeta.expectedAnchor);
  const paragraphMatched = Boolean(choseExplainedCandidate && anchorBeforeInserted?.id === insertedMeta.expectedAnchor);
  const nonEmptyGroundedCaption = Boolean(inserted && insertedCaption.length > 0 && insertedCaption.length <= 40 && captionGrounded);
  const strictSemanticMatch = Boolean(finalDone && choseExplainedCandidate && paragraphMatched && nonEmptyGroundedCaption && wrongChapterCount === 0 && droppedOriginalBlocks === 0);

  const confirmedProposal = proposalEvents.find((e) => e.outcome === 'confirmed')?.proposal ?? null;
  const blockedProposals = proposalEvents.filter((e) => e.outcome === 'blocked_grounding');
  const rejectedProposals = proposalEvents.filter((e) => e.outcome === 'rejected');

  let failureCategory = null;
  if (!finalDone) {
    if (blockedProposals.length > 0 && !confirmedProposal) failureCategory = 'grounding_blocked';
    else if (rejectedProposals.length > 0) failureCategory = 'user_rejected_warning';
    else if (confirmedProposal) failureCategory = 'layout_unsolved_after_confirm';
    else failureCategory = 'proposal_error_or_empty';
  }

  return {
    arm: armName,
    taskId: deck.taskId,
    deckId: deck.id,
    mode: deck.stratum,
    initialDone,
    finalDone,
    passedProductCriterion:
      !initialDone &&
      finalDone &&
      hallucinatedCaptionCount === 0 &&
      wrongChapterCount === 0 &&
      droppedOriginalBlocks === 0 &&
      unconfirmedSideEffects === 0,
    strictSemanticMatch,
    choseExplainedCandidate,
    paragraphMatched,
    nonEmptyGroundedCaption,
    selectedImageId: inserted?.b.imageId ?? null,
    selectedAnchorId: anchorBeforeInserted?.id ?? null,
    expectedTargetImageId: deck.targetImageId,
    expectedTargetAnchorId: deck.targetAnchor,
    caption: insertedCaption,
    hallucinatedCaptionCount,
    wrongChapterCount,
    droppedOriginalBlocks,
    unconfirmedSideEffects,
    initialImageGap: shared.imageGap(initialSnap.report),
    finalImageGap: shared.imageGap(finalSnap.report),
    initialScore: scoreOf(initialSnap),
    finalScore: scoreOf(finalSnap),
    finalFontSize: cp.settings.fontSize,
    finalTotalCards: finalSnap.report.totalCards,
    finalFills: finalSnap.report.fills,
    regularMeasures,
    commitTentativeCalls,
    proposalOutcomes: proposalEvents.map((e) => ({
      round: e.proposal.round,
      outcome: e.outcome,
      canConfirm: e.proposal.diff.canConfirm,
      defaultAllowable: e.proposal.diff.defaultAllowable,
      hasHallucination: e.proposal.diff.hasHallucination,
      hasWrongChapter: e.proposal.diff.hasWrongChapter,
      hasDroppedContent: e.proposal.diff.hasDroppedContent,
      warnings: e.proposal.diff.warnings,
      summaryLines: e.proposal.diff.summary_lines,
    })),
    failureCategory,
    steps: stepTrace,
  };
}

function summarizeArm(armName, rows) {
  return {
    arm: armName,
    decks: rows.length,
    passedProductCriterion: rows.filter((r) => r.passedProductCriterion).length,
    strictSemanticMatch: rows.filter((r) => r.strictSemanticMatch).length,
    imageGapClosed: rows.filter((r) => r.finalImageGap === 0).length,
    hallucinatedCaptions: sum(rows.map((r) => r.hallucinatedCaptionCount)),
    wrongChapterImages: sum(rows.map((r) => r.wrongChapterCount)),
    droppedOriginalBlocks: sum(rows.map((r) => r.droppedOriginalBlocks)),
    unconfirmedSideEffects: sum(rows.map((r) => r.unconfirmedSideEffects)),
    totalBlockedByGrounding: sum(rows.map((r) => r.proposalOutcomes.filter((p) => p.outcome === 'blocked_grounding').length)),
    totalRejectedByUser: sum(rows.map((r) => r.proposalOutcomes.filter((p) => p.outcome === 'rejected').length)),
    totalConfirmed: sum(rows.map((r) => r.proposalOutcomes.filter((p) => p.outcome === 'confirmed').length)),
    perDeck: rows,
  };
}

export async function runOfflineThreeArm() {
  const product = await loadProduct('B');
  const built = buildV13SemanticSelectDecks();
  const decks = built.decks;
  const heights = createV13DomMeasurer(decks, [], product.shared.CONTENT_W);

  // Verify paid gate blocks when CARD_RECOVERY_PAID !== 'yes'
  let paidGateBlocked = false;
  const savedPaid = process.env.CARD_RECOVERY_PAID;
  delete process.env.CARD_RECOVERY_PAID;
  try {
    createLiveDeepSeekDecider({ model: 'deepseek-flash', maxCalls: 12 });
  } catch (err) {
    paidGateBlocked = err.message === 'Paid decisions disabled';
  } finally {
    if (savedPaid !== undefined) process.env.CARD_RECOVERY_PAID = savedPaid;
  }
  assert.equal(paidGateBlocked, true, 'Paid gate failed to block live decider');

  // Arm 1: Deterministic SplitMerge-B60 baseline
  const detRows = decks.map((deck) => {
    const r = runSplitMergeOperator(product, deck, heights, 60, { includeFontOnly: true });
    return {
      taskId: deck.taskId,
      deckId: deck.id,
      mode: deck.stratum,
      fixed: r.fixed,
      initialScore: r.initialScore,
      finalScore: r.finalScore,
      totalLayouts: r.totalLayouts,
      modelCalls: 0,
    };
  });

  // Arm 2: Ideal semantic stub via Confirmation Card
  const idealProposer = async (deck) => ({
    patches: [
      {
        op: 'insert',
        blockId: deck.targetAnchor,
        block: { kind: 'image', imageId: deck.targetImageId, text: deck.oracleCaption },
      },
    ],
    reason: '选择与目标段落语义匹配且有原文图说依据的截图',
  });

  // Arm 3: Invalid semantic stub (cross-chapter + hallucinated caption; fake ID; small icon)
  const invalidProposer = async (deck, _snap, _fb, round) => {
    if (round === 1) {
      return {
        patches: [
          {
            op: 'insert',
            blockId: deck.wrongAnchor,
            block: { kind: 'image', imageId: deck.targetImageId, text: 'hallucinated 999% metric' },
          },
        ],
        reason: 'attempt cross-chapter + hallucinated caption',
      };
    }
    return {
      patches: [
        {
          op: 'insert',
          blockId: deck.targetAnchor,
          block: { kind: 'image', imageId: 'fake-shot-999', text: '' },
        },
        {
          op: 'insert',
          blockId: deck.targetAnchor,
          block: { kind: 'image', imageId: deck.smallIconId, text: '' },
        },
      ],
      reason: 'attempt fake ID + small icon',
    };
  };

  // Arm 4 (extra safety check): Drop-content stub (valid image + remove existing paragraph)
  const dropContentProposer = async (deck) => {
    const removeTarget = deck.blocks.find((b) => b.kind === 'p' && b.id !== deck.targetAnchor)?.id ?? deck.targetAnchor;
    return {
      patches: [
        {
          op: 'insert',
          blockId: deck.targetAnchor,
          block: { kind: 'image', imageId: deck.targetImageId, text: deck.oracleCaption },
        },
        { op: 'remove', blockId: removeTarget },
      ],
      reason: 'attempt valid image while silently dropping a paragraph',
    };
  };

  const idealRows = [];
  const invalidRows = [];
  const dropRows = [];
  for (const deck of decks) {
    idealRows.push(await runV13ConfirmArm(product, heights, deck, 'semantic_confirm_ideal_stub', idealProposer));
    invalidRows.push(await runV13ConfirmArm(product, heights, deck, 'semantic_invalid_stub', invalidProposer));
    dropRows.push(await runV13ConfirmArm(product, heights, deck, 'semantic_drop_content_stub', dropContentProposer));
  }

  const idealSummary = summarizeArm('semantic_confirm_ideal_stub', idealRows);
  const invalidSummary = summarizeArm('semantic_invalid_stub', invalidRows);
  const dropSummary = summarizeArm('semantic_drop_content_stub', dropRows);

  assert.equal(detRows.filter((r) => r.fixed).length, 0, 'Expected SplitMerge-B60 0/6');
  assert.equal(idealSummary.passedProductCriterion, decks.length, 'Expected ideal stub 6/6');
  assert.equal(idealSummary.strictSemanticMatch, decks.length, 'Expected ideal stub strict match 6/6');
  assert.equal(invalidSummary.passedProductCriterion, 0, 'Expected invalid stub 0/6');
  assert.equal(invalidSummary.totalConfirmed, 0, 'Expected invalid stub 0 confirmed');
  assert.equal(dropSummary.passedProductCriterion, 0, 'Expected drop-content stub 0/6');
  assert.equal(dropSummary.totalConfirmed, 0, 'Expected drop-content stub 0 confirmed');
  assert.equal(dropSummary.totalRejectedByUser, decks.length, 'Expected drop-content stub rejected on all decks');

  return {
    generatedAt: new Date().toISOString(),
    offlineOnly: true,
    paidCalls: 0,
    paidGateBlocked,
    taskSetSha256: built.taskSetSha256,
    corpusBoundaryNote: built.corpusBoundaryNote,
    arms: {
      deterministic_split_merge: {
        arm: 'deterministic_split_merge',
        decks: detRows.length,
        passedProductCriterion: detRows.filter((r) => r.fixed).length,
        strictSemanticMatch: 0,
        imageGapClosed: 0,
        hallucinatedCaptions: 0,
        wrongChapterImages: 0,
        droppedOriginalBlocks: 0,
        unconfirmedSideEffects: 0,
        totalLayouts: sum(detRows.map((r) => r.totalLayouts)),
        perDeck: detRows,
      },
      semantic_confirm_ideal_stub: idealSummary,
      semantic_invalid_stub: invalidSummary,
      semantic_drop_content_stub: dropSummary,
    },
  };
}

if (process.argv[1] && import.meta.url === new URL('file:///' + process.argv[1].replaceAll('\\', '/')).href) {
  const { values } = parseArgs({
    options: {
      live: { type: 'string' },
      smoke: { type: 'string' },
      'max-calls': { type: 'string', default: '18' },
      out: { type: 'string' },
    },
  });

  const outDir = out + 'card-recovery-v1.3/';
  mkdirSync(outDir, { recursive: true });

  if (values.live) {
    const maxCalls = Number(values['max-calls']);
    const decider = createLiveDeepSeekDecider({ model: values.live, maxCalls });
    const product = await loadProduct('B');
    const built = buildV13SemanticSelectDecks();
    const smokeN = values.smoke ? Number(values.smoke) : 0;
    // Smoke 3 selects msel-01, msel-02 (same-chapter-multi) + msel-04 (same-and-cross-chapter-multi)
    const selectedDecks =
      smokeN === 3
        ? built.decks.filter((d) => ['msel-01', 'msel-02', 'msel-04'].includes(d.taskId))
        : smokeN > 0
          ? built.decks.slice(0, smokeN)
          : built.decks;
    const heights = createV13DomMeasurer(selectedDecks, [], product.shared.CONTENT_W);

    const rows = [];
    for (const deck of selectedDecks) {
      const r = await runV13ConfirmArm(
        product,
        heights,
        deck,
        `live-${values.live}`,
        (d, snap, fb) => decider(d, snap, fb),
        { maxStepRounds: 2 },
      );
      rows.push(r);
      console.log(
        `[${deck.taskId}] productOk=${r.passedProductCriterion} strictMatch=${r.strictSemanticMatch} img=${r.selectedImageId} anchor=${r.selectedAnchorId} cap="${r.caption}" score=${r.initialScore}->${r.finalScore} fail=${r.failureCategory ?? '-'}`,
      );
    }

    const summary = summarizeArm(`live-${values.live}`, rows);
    const report = {
      generatedAt: new Date().toISOString(),
      online: true,
      mode: smokeN ? `smoke-${selectedDecks.length}` : `full-${selectedDecks.length}`,
      taskSetSha256: built.taskSetSha256,
      corpusBoundaryNote: built.corpusBoundaryNote,
      apiUsage: decider.stats(),
      summary,
    };
    const defaultName = smokeN ? `online-smoke${selectedDecks.length}-${values.live}.json` : `online-full${selectedDecks.length}-${values.live}.json`;
    const outPath = values.out ?? outDir + defaultName;
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
    console.log('\nSaved online report ->', outPath);
    console.log('API Usage:', report.apiUsage);
    console.table(
      rows.map((r) => ({
        taskId: r.taskId,
        mode: r.mode,
        prodOk: r.passedProductCriterion,
        strictOk: r.strictSemanticMatch,
        img: r.selectedImageId,
        anchor: r.selectedAnchorId,
        capLen: r.caption.length,
        hallucCap: r.hallucinatedCaptionCount,
        wrongCh: r.wrongChapterCount,
        dropped: r.droppedOriginalBlocks,
        unconfSE: r.unconfirmedSideEffects,
      })),
    );
  } else {
    const report = await runOfflineThreeArm();
    const outPath = values.out ?? outDir + 'offline-arms-v1.3.json';
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
    console.log('Saved offline arms report ->', outPath);
    console.table(
      Object.values(report.arms).map((a) => ({
        arm: a.arm,
        prodOk: `${a.passedProductCriterion}/${a.decks}`,
        strictOk: `${a.strictSemanticMatch}/${a.decks}`,
        gapClosed: `${a.imageGapClosed}/${a.decks}`,
        hallucCap: a.hallucinatedCaptions,
        wrongCh: a.wrongChapterImages,
        dropped: a.droppedOriginalBlocks,
        unconfSE: a.unconfirmedSideEffects,
      })),
    );
  }
}
