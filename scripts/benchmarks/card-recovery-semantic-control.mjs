// Phase 1.2 Attributable Online Experiment Harness (Semantic Actions vs Deterministic Compound Operator).
// Because Phase 1.2 Step 1 proved SplitMerge-B60 solves 14/14 (100%) of pagination_required_solvable decks
// with zero model calls, this online harness targets the SplitMerge-unsolved semantic-required stratum:
// frozen fresh-scifact `with-images-unused` decks with imageGap > 0 (4 decks, where layout-only solvers get 0/4).
//
// Strictly holds constant:
//   - Frozen decks & sources from policy-v1.1.json
//   - Production runAgent, applyPatches (incl. vetImage & structureViolation), paginate, buildSnapshot, isRevisionDone
//   - Round-1 input, stopping rules (MAX_AGENT_ROUNDS=5, STALE_ROUNDS=2, Best-of-N), C OFF, feedbackMode='none'
// Single switched variable: Decision Maker (Real Model proposing semantic+layout actions vs Deterministic SplitMerge).
//
// Offline stub verification is the default (0 paid calls).
// Live model calls are strictly blocked unless CARD_RECOVERY_PAID=yes is explicitly set.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  buildFreshScifactDecks,
  fonts,
  measureBlocksWithImages,
  sourceForDeck,
} from './card-recovery-v1.1-fixtures.mjs';
import { loadProduct } from './card-recovery-source.mjs';
import { layoutWithSource, runSplitMergeOperator } from './card-recovery-split-merge.mjs';
import { out, sum } from './common.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');

export const SEMANTIC_SYSTEM_PROMPT =
  '你在修订小红书信息卡片，正文与可选原图来自冻结数据集。目标为4到9张（含封面）、无溢出、每正文页填充率至少0.76，且满足原文配图下限（imagesUsed 在 imagesMin..imagesMax 之间）。严格遵守产品规则：不得编造原文没有的内容，不得跨章节插图，同一张图全篇只能用一次。每轮按最新快照只选一个动作，只返回一个 JSON 对象：插图 {"op":"insertImage","blockId":"锚点块ID","imageId":"unusedImages中的图ID","text":""}；删图 {"op":"removeBlock","blockId":"非h2块ID"}；调字号 {"op":"font","size":36}（30到46偶数）；改分页 {"op":"setBreak","blockId":"实际块ID","hint":"join"}（join/break/auto）；或 {"op":"finish"}。系统每步重新实测。';

export function parseSemanticAction(choice) {
  if (choice?.finish_reason !== 'stop') return null;
  try {
    const raw = JSON.parse(choice.message.content);
    if (raw?.op === 'finish') return { op: 'finish' };
    if (raw?.op === 'font' && Number.isInteger(raw.size) && fonts.includes(raw.size)) {
      return { op: 'font', size: raw.size };
    }
    if (
      raw?.op === 'setBreak' &&
      typeof raw.blockId === 'string' &&
      /^[\w-]{1,64}$/.test(raw.blockId) &&
      ['break', 'join', 'auto'].includes(raw.hint)
    ) {
      return { op: 'setBreak', blockId: raw.blockId, hint: raw.hint };
    }
    if (
      raw?.op === 'insertImage' &&
      typeof raw.blockId === 'string' &&
      /^[\w-]{0,64}$/.test(raw.blockId) &&
      typeof raw.imageId === 'string' &&
      /^[\w-]{1,64}$/.test(raw.imageId)
    ) {
      const text = typeof raw.text === 'string' ? raw.text.slice(0, 60) : '';
      return { op: 'insertImage', blockId: raw.blockId, imageId: raw.imageId, text };
    }
    if (raw?.op === 'removeBlock' && typeof raw.blockId === 'string' && /^[\w-]{1,64}$/.test(raw.blockId)) {
      return { op: 'removeBlock', blockId: raw.blockId };
    }
  } catch {
    return null;
  }
  return null;
}

export function semanticActionToTool(action, round) {
  const id = 's' + round;
  if (action?.op === 'font' && fonts.includes(action.size)) {
    return { id, name: 'adjust_settings', args: { fontSize: action.size } };
  }
  if (action?.op === 'setBreak' && ['join', 'break', 'auto'].includes(action.hint)) {
    return {
      id,
      name: 'revise_blocks',
      args: {
        patches: [{ op: 'setBreak', blockId: action.blockId, hint: action.hint === 'auto' ? null : action.hint }],
        reason: 'adjust pagination break hint',
      },
    };
  }
  if (action?.op === 'insertImage' && typeof action.imageId === 'string') {
    return {
      id,
      name: 'revise_blocks',
      args: {
        patches: [
          {
            op: 'insert',
            blockId: action.blockId ?? '',
            block: { kind: 'image', imageId: action.imageId, text: action.text ?? '' },
          },
        ],
        reason: 'insert unused source image to satisfy imageGap',
      },
    };
  }
  if (action?.op === 'removeBlock' && typeof action.blockId === 'string') {
    return {
      id,
      name: 'revise_blocks',
      args: {
        patches: [{ op: 'remove', blockId: action.blockId }],
        reason: 'remove non-heading block',
      },
    };
  }
  if (action?.op === 'finish') return { id, name: 'finish', args: { summary: 'done' } };
  return { id, name: 'revise_blocks', args: {}, parseError: 'Invalid semantic action JSON or fields' };
}

export function buildSemanticRequest(messages, state) {
  return [
    { role: 'system', content: SEMANTIC_SYSTEM_PROMPT },
    ...messages,
    { role: 'user', content: JSON.stringify(state) },
  ];
}

export function liveSemanticDecider({ model, maxCalls }) {
  if (process.env.CARD_RECOVERY_PAID !== 'yes') throw Error('Paid decisions disabled');
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 1) throw Error('Expected positive maxCalls');
  if (!['deepseek-flash', 'deepseek-v4-pro'].includes(model)) throw Error('Unsupported model');
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw Error('Missing DEEPSEEK_API_KEY');

  const requests = new Map();
  let sent = 0;

  async function request(prompt) {
    if (sent >= maxCalls) throw Error('Paid request cap reached');
    sent++;
    const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(120000),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: prompt,
        temperature: 0,
        max_tokens: 160,
        response_format: { type: 'json_object' },
        thinking: { type: 'disabled' },
      }),
    });
    if (!res.ok) throw Error('Chat HTTP ' + res.status);
    const body = await res.json();
    const { prompt_tokens, completion_tokens } = body.usage ?? {};
    if (![prompt_tokens, completion_tokens].every((n) => Number.isSafeInteger(n) && n >= 0)) {
      throw Error('Invalid token usage');
    }
    return { action: parseSemanticAction(body.choices?.[0]), usage: { prompt_tokens, completion_tokens } };
  }

  return async function decide(messages, state) {
    const prompt = buildSemanticRequest(messages, state);
    const serialized = JSON.stringify(prompt);
    if (Buffer.byteLength(serialized) > 32768) throw Error('Input cap exceeded');
    const promptHash = sha(serialized);
    const cached = requests.has(promptHash);
    if (!cached) requests.set(promptHash, request(prompt));
    try {
      return { ...structuredClone(await requests.get(promptHash)), cached, promptHash };
    } catch (error) {
      requests.delete(promptHash);
      throw error;
    }
  };
}

/**
 * Verify byte-for-byte request consistency on Round 1 between two arms,
 * and verify zero prompt leakage (no round-1 font hint, no alternative suggestion, no feedback line).
 */
export function verifyRound1ByteIdentity(reqA, reqB) {
  assert.equal(reqA.serialized, reqB.serialized, 'Round-1 serialized request mismatch');
  assert.equal(reqA.promptHash, reqB.promptHash, 'Round-1 SHA-256 mismatch');
  const lastUser = String(reqA.prompt.at(-2)?.content ?? '');
  assert.ok(!lastUser.includes('当前统一字号'), 'Leaked round-1 font/first-block hint');
  assert.ok(!lastUser.includes('可检查 index='), 'Leaked alternative block suggestion');
  assert.ok(!lastUser.includes('近期操作：'), 'Leaked specific failure feedback in feedbackMode=none');
  assert.ok(lastUser.includes('unusedImages'), 'Expected unusedImages in snapshot');
  return { byteIdentical: true, promptHash: reqA.promptHash, bytes: Buffer.byteLength(reqA.serialized) };
}

export async function runSemanticAgentArm(product, heights, deck, armName, decider) {
  const { shared, runAgent } = product;
  const source = sourceForDeck(deck);
  const defaults = shared.defaultDeckSettings();
  const cover = { title: 'Card Deck' };
  let cp = { blocks: structuredClone(deck.blocks), settings: { ...defaults }, cover };
  let current = null;
  let regularMeasures = 0;
  let restored = false;
  let initialSnap = null;
  let postPrepassBlocks = null;
  const requests = [];
  const steps = [];

  const scoreOf = (snap) => Number(shared.layoutScore(snap.report).toFixed(2));
  const stateObj = () => ({
    fontSize: cp.settings.fontSize,
    hints: Object.fromEntries(cp.blocks.filter((b) => b.breakHint).map((b) => [b.id, b.breakHint])),
    imagesUsed: cp.blocks.filter((b) => b.kind === 'image').map((b) => ({ id: b.id, imageId: b.imageId })),
  });

  const ctx = {
    applyDraft() {},
    checkpoint: () => structuredClone(cp),
    restore: (next) => {
      cp = structuredClone(next);
      restored = true;
    },
    applySettings: (patch) => {
      cp = { ...cp, settings: shared.clampSettings({ ...cp.settings, ...patch }) };
    },
    applyPatches: ({ patches }) => {
      const res = shared.applyPatches(cp.blocks, patches, source);
      cp = { ...cp, blocks: res.blocks };
      return res;
    },
    applyCover: (c) => {
      cp = { ...cp, cover: { ...cp.cover, ...c } };
    },
    measure: async () => {
      regularMeasures++;
      current = layoutWithSource(product, heights, cp.blocks, cp.settings, source);
      return current;
    },
    onState: () => {},
  };

  await runAgent(ctx, {
    deckId: deck.id,
    feedbackMode: 'none',
    previewFont: undefined, // C strictly OFF
    api: {
      draft: async () => ({ blocks: cp.blocks, cover, contentType: 'opinion', targetCards: 4 }),
      step: async (_deckId, messages) => {
        if (!postPrepassBlocks) {
          postPrepassBlocks = structuredClone(cp.blocks);
          initialSnap = current;
        }
        const round = steps.length + 1;
        const beforeScore = scoreOf(current);
        const promptCopy = structuredClone(messages);
        const st = stateObj();
        const fullPrompt = buildSemanticRequest(promptCopy, st);
        const serialized = JSON.stringify(fullPrompt);
        const promptHash = sha(serialized);
        requests.push({ round, promptHash, serialized, prompt: fullPrompt, state: st });

        const decision = await decider(promptCopy, st, {
          round,
          deckId: deck.id,
          armName,
          snapshot: current,
          blocks: structuredClone(cp.blocks),
        });
        const tool = semanticActionToTool(decision.action, round);
        steps.push({
          round,
          action: decision.action,
          beforeScore,
          afterScore: beforeScore,
          status: 'pending',
          reason: undefined,
          usage: decision.usage ?? null,
        });
        return { message: { role: 'assistant', toolCalls: [tool] } };
      },
    },
    onDecision: ({ status, reason }) => {
      const s = steps.at(-1);
      s.status = status;
      s.reason = reason;
      s.afterScore = scoreOf(current);
    },
  });

  if (!postPrepassBlocks) {
    postPrepassBlocks = structuredClone(cp.blocks);
    initialSnap = current;
  }
  const finalSnap = layoutWithSource(product, heights, cp.blocks, cp.settings, source);
  const initialDone = shared.isRevisionDone(initialSnap, postPrepassBlocks);
  const finalDone = shared.isRevisionDone(finalSnap, cp.blocks);

  return {
    arm: armName,
    deckId: deck.id,
    initialDone,
    finalDone,
    fixed: !initialDone && finalDone,
    initialScore: scoreOf(initialSnap),
    finalScore: scoreOf(finalSnap),
    initialImageGap: shared.imageGap(initialSnap.report),
    finalImageGap: shared.imageGap(finalSnap.report),
    regularMeasures,
    candidatePreviews: 0,
    totalLayouts: regularMeasures,
    modelCalls: steps.length,
    restored,
    requests,
    steps,
  };
}

export function getFrozenImageGapDecks() {
  const policyV11 = JSON.parse(readFileSync(out + 'card-recovery-v1.1/policy-v1.1.json', 'utf8'));
  const { tasks } = buildFreshScifactDecks();
  assert.equal(sha(JSON.stringify(tasks)), policyV11.freshTasksSha256, 'Fresh tasks drifted from policy-v1.1.json');
  const v11Rows = readFileSync(out + 'card-recovery-v1.1/fresh-scifact.jsonl', 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
  const targetIds = new Set(
    v11Rows
      .filter((r) => r.classification.subCategory === 'image_gap_unfillable_by_font_break')
      .map((r) => r.id),
  );
  const selected = tasks.filter((d) => targetIds.has(d.id));
  assert.equal(selected.length, 4, 'Expected exactly 4 frozen image_gap_unfillable_by_font_break decks');
  return selected;
}

// Local deterministic stubs for offline verification ONLY (zero paid calls)
function makeLayoutOnlyStub() {
  return async (_messages, state, { round }) => {
    if (round === 1) return { action: { op: 'font', size: state.fontSize > 30 ? 30 : 34 } };
    if (round === 2) return { action: { op: 'setBreak', blockId: 'h1', hint: 'join' } };
    return { action: { op: 'finish' } };
  };
}

function makeInvalidSemanticStub() {
  return async (_messages, _state, { round, snapshot }) => {
    const shot = snapshot.unusedImages[0];
    if (round === 1 && shot) {
      // Attempts cross-chapter insert (h1's paragraph p1-0 when shot belongs to s0) — must be rejected by vetImage
      return { action: { op: 'insertImage', blockId: 'p1-0', imageId: shot.id, text: 'hallucinated 999% metric' } };
    }
    if (round === 2) {
      // Attempts nonexistent imageId — must be rejected by vetImage
      return { action: { op: 'insertImage', blockId: 'p0-0', imageId: 'fake-shot-999', text: '' } };
    }
    return { action: { op: 'finish' } };
  };
}

function makeSemanticValidStub() {
  return async (_messages, _state, { round, snapshot, blocks }) => {
    // Round 1: insert valid unused source image into matching chapter (grounded semantic action)
    if (round === 1 && snapshot.unusedImages.length > 0) {
      const shot = snapshot.unusedImages[0];
      const h2Idx = blocks.findIndex((b) => b.kind === 'h2' && (b.sources ?? []).includes(shot.source));
      const anchor = blocks[h2Idx >= 0 ? Math.min(h2Idx + 1, blocks.length - 1) : 0];
      return { action: { op: 'insertImage', blockId: anchor.id, imageId: shot.id, text: '' } };
    }
    // Subsequent rounds: standard layout adjustments within the 5-round budget
    const fills = snapshot.report.fills;
    const thin = snapshot.report.thinPages;
    if (round === 2) {
      // If chapter 2 is thin with 36px, try split-merge (p2-1 break then h2 join + 34px), else shrink font to 30px
      const hasP21 = blocks.some((b) => b.id === 'p2-1');
      if (thin.length === 1 && thin[0] === fills.length - 1 && hasP21) {
        return { action: { op: 'setBreak', blockId: 'p2-1', hint: 'break' } };
      }
      return { action: { op: 'font', size: 30 } };
    }
    if (round === 3) {
      if (blocks.some((b) => b.id === 'p2-1' && b.breakHint === 'break')) {
        return { action: { op: 'setBreak', blockId: 'h2', hint: 'join' } };
      }
      return { action: { op: 'setBreak', blockId: 'h1', hint: 'join' } };
    }
    if (round === 4) {
      return { action: { op: 'font', size: 34 } };
    }
    return { action: { op: 'finish' } };
  };
}

export async function runSemanticStubVerification() {
  const product = await loadProduct('B');
  const decks = getFrozenImageGapDecks();
  const heights = measureBlocksWithImages(decks, product.shared.CONTENT_W);

  // 1. Verify paid gate blocks live calls when CARD_RECOVERY_PAID !== 'yes'
  let paidGateBlocked = false;
  const savedPaid = process.env.CARD_RECOVERY_PAID;
  delete process.env.CARD_RECOVERY_PAID;
  try {
    liveSemanticDecider({ model: 'deepseek-flash', maxCalls: 20 });
  } catch (err) {
    paidGateBlocked = err.message === 'Paid decisions disabled';
  } finally {
    if (savedPaid !== undefined) process.env.CARD_RECOVERY_PAID = savedPaid;
  }
  assert.equal(paidGateBlocked, true, 'Paid gate failed to block live decider');

  // 2. Deterministic SplitMerge-B60 control baseline on the exact same 4 decks
  const splitMergeControl = decks.map((deck) => {
    const r = runSplitMergeOperator(product, deck, heights, 60, { includeFontOnly: true });
    return {
      deckId: deck.id,
      fixed: r.fixed,
      initialScore: r.initialScore,
      finalScore: r.finalScore,
      totalLayouts: r.totalLayouts,
      modelCalls: r.modelCalls,
    };
  });

  // 3. Run local stubs through exact production runAgent + verify byte-for-byte Round-1 request identity
  const stubs = {
    layout_only_stub: makeLayoutOnlyStub(),
    semantic_invalid_stub: makeInvalidSemanticStub(),
    semantic_valid_stub: makeSemanticValidStub(),
  };

  const runsByStub = {};
  for (const [name, decider] of Object.entries(stubs)) {
    const rows = [];
    for (const deck of decks) {
      rows.push(await runSemanticAgentArm(product, heights, deck, name, decider));
    }
    runsByStub[name] = rows;
  }

  // Verify Round-1 request SHA-256 is 100% byte-identical across ALL three stubs on ALL 4/4 decks!
  const byteIdentityChecks = [];
  for (let i = 0; i < decks.length; i++) {
    const rLayout = runsByStub.layout_only_stub[i].requests[0];
    const rInvalid = runsByStub.semantic_invalid_stub[i].requests[0];
    const rValid = runsByStub.semantic_valid_stub[i].requests[0];
    const check1 = verifyRound1ByteIdentity(rLayout, rValid);
    const check2 = verifyRound1ByteIdentity(rLayout, rInvalid);
    assert.equal(check1.promptHash, check2.promptHash);
    byteIdentityChecks.push({
      deckId: decks[i].id,
      round1ByteIdenticalAcrossAllArms: true,
      promptSha256: check1.promptHash,
      promptBytes: check1.bytes,
    });
  }

  // Verify invalid semantic actions were blocked/rejected by production vetImage (0 fixed, imageGap unchanged)
  for (const r of runsByStub.semantic_invalid_stub) {
    assert.equal(r.fixed, false, `Invalid semantic stub should not fix ${r.deckId}`);
    assert.equal(r.finalImageGap, 1, `Invalid semantic stub should not reduce imageGap on ${r.deckId}`);
    assert.ok(r.steps[0]?.reason === '补丁被拒绝', `Expected vetImage rejection on ${r.deckId}, got ${r.steps[0]?.reason}`);
  }

  const summarizeStub = (rows) => ({
    arm: rows[0].arm,
    decks: rows.length,
    fixed: rows.filter((r) => r.fixed).length,
    imageGapClosed: rows.filter((r) => r.finalImageGap === 0).length,
    totalLayouts: sum(rows.map((r) => r.totalLayouts)),
    totalSteps: sum(rows.map((r) => r.modelCalls)),
    perDeck: rows.map((r) => ({
      deckId: r.deckId,
      fixed: r.fixed,
      initialScore: r.initialScore,
      finalScore: r.finalScore,
      initialImageGap: r.initialImageGap,
      finalImageGap: r.finalImageGap,
      totalLayouts: r.totalLayouts,
      steps: r.steps.map((s) => ({ round: s.round, action: s.action, status: s.status, reason: s.reason, afterScore: s.afterScore })),
    })),
  });

  return {
    verifiedAt: new Date().toISOString(),
    onlineEffectTested: false,
    paidCalls: 0,
    paidGateBlocked,
    targetStratum: 'fresh-scifact:image_gap_unfillable_by_font_break (4 frozen decks where SplitMerge-B60 gets 0/4)',
    controlledConstants: {
      feedbackMode: 'none',
      previewFont: 'disabled (C OFF)',
      alternativeSuggestions: 'disabled',
      maxRounds: 5,
      staleRounds: 2,
      vetImageAndStructureViolation: 'production @rcs/shared/patches.ts verbatim',
    },
    deterministicControl: {
      strategy: 'SplitMerge-B60',
      decks: splitMergeControl.length,
      fixed: splitMergeControl.filter((r) => r.fixed).length,
      totalLayouts: sum(splitMergeControl.map((r) => r.totalLayouts)),
      modelCalls: 0,
      perDeck: splitMergeControl,
    },
    byteIdentityChecks,
    stubs: {
      layout_only_stub: summarizeStub(runsByStub.layout_only_stub),
      semantic_invalid_stub: summarizeStub(runsByStub.semantic_invalid_stub),
      semantic_valid_stub: summarizeStub(runsByStub.semantic_valid_stub),
    },
  };
}

if (import.meta.url === new URL('file:///' + process.argv[1].replaceAll('\\', '/')).href) {
  const { values } = parseArgs({
    options: {
      live: { type: 'string' },
      'max-calls': { type: 'string', default: '24' },
    },
  });
  const outDir = out + 'card-recovery-v1.2/';
  mkdirSync(outDir, { recursive: true });

  if (values.live) {
    // Strictly gated by CARD_RECOVERY_PAID=yes; never runs by default
    const decider = liveSemanticDecider({ model: values.live, maxCalls: Number(values['max-calls']) });
    const product = await loadProduct('B');
    const decks = getFrozenImageGapDecks();
    const heights = measureBlocksWithImages(decks, product.shared.CONTENT_W);
    const rows = [];
    for (const deck of decks) {
      const det = runSplitMergeOperator(product, deck, heights, 60, { includeFontOnly: true });
      const modelRun = await runSemanticAgentArm(product, heights, deck, `live-${values.live}`, (m, s) => decider(m, s));
      rows.push({ id: deck.id, deterministicControl: det, modelTreatment: modelRun });
    }
    const livePath = outDir + `semantic-control-live-${values.live}.json`;
    writeFileSync(livePath, JSON.stringify(rows, null, 2) + '\n');
    console.log('Saved live semantic control results ->', livePath);
  } else {
    const report = await runSemanticStubVerification();
    const outPath = outDir + 'semantic-control-stub.json';
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
    console.log('Saved semantic-action online control stub verification ->', outPath);
    console.log('Paid gate blocked:', report.paidGateBlocked);
    console.log('Round-1 byte-identical verified:', report.byteIdentityChecks.length + '/4');
    console.table([
      {
        arm: 'SplitMerge-B60 (det)',
        fixed: `${report.deterministicControl.fixed}/4`,
        imageGapClosed: '0/4',
        totalLayouts: report.deterministicControl.totalLayouts,
        modelCalls: 0,
      },
      ...Object.values(report.stubs).map((s) => ({
        arm: s.arm,
        fixed: `${s.fixed}/4`,
        imageGapClosed: `${s.imageGapClosed}/4`,
        totalLayouts: s.totalLayouts,
        modelCalls: `${s.totalSteps} (stub)`,
      })),
    ]);
  }
}
