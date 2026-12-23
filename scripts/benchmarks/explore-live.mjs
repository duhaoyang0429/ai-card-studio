// From the repository root after building shared + server. Offline unless --live is explicit.
// node scripts/benchmarks/explore-live.mjs --live --max-calls 256
// Java offline rehearsal (0 model calls, real browser + real AgentService/CodeReviewService with scripted LLM):
// node scripts/benchmarks/explore-live.mjs --java [--delegate-review on|off|both] [--auto-review-gate on|off|both] [--cases id,...]
// Frozen Java generated drafts (0 draft requests): node scripts/benchmarks/explore-live.mjs --java --live --arms generated-explore --draft-run <run-id> ...
// To compare GPT-6.3, set LLM_BASE_URL, LLM_MODEL, LLM_API_KEY in apps/server/.env.gpt63.local
// and pass --gpt63-host <hostname[:port]> --draft-run <frozen-run-id> --concurrency 1.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs, parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { withExploreBrowser } from './explore-browser.mjs';
import { exploreCases } from './explore-cases.mjs';
import { javaCases } from './java-cases.mjs';
import { ablationQueue, auditPayload, checkRehearsal, conditions, createPairedRequester,
  digest, frozenRun, planAblationResume, readingModes, scriptedTurn } from './explore-ablation.mjs';

const { values: flags } = parseArgs({ options: {
  live: { type: 'boolean' }, 'max-calls': { type: 'string' },
  safety: { type: 'boolean' }, ablation: { type: 'boolean' }, resume: { type: 'string' },
  java: { type: 'boolean' }, 'code-suite': { type: 'boolean' }, 'delegate-review': { type: 'string' }, 'auto-review-gate': { type: 'string' },
  'gpt63-host': { type: 'string' },
  models: { type: 'string', default: 'deepseek-flash,deepseek-v4-pro' },
  thinking: { type: 'string', default: 'configured' },
  'draft-run': { type: 'string' },
  'max-total-tokens': { type: 'string' }, 'max-revision-tokens': { type: 'string' },
  'no-problem-blocks': { type: 'boolean' }, 'no-commit-round': { type: 'boolean' },
  'no-dynamic-budget': { type: 'boolean' }, 'no-preview-variants': { type: 'boolean' },
  'code-fidelity': { type: 'string' },
  'revision-skill': { type: 'string' },
  cases: { type: 'string' }, concurrency: { type: 'string', default: '4' },
  arms: { type: 'string' },
} });
const live = !!flags.live;
const java = !!flags.java;
const codeSuite = !!flags['code-suite'];
const codeMode = java || codeSuite;
assert(!(java && codeSuite), '--java 与 --code-suite 不能同时指定');
assert(['on', 'off', 'both'].includes(flags['delegate-review'] ?? 'both'), '--delegate-review 只支持 on/off/both');
assert(flags['auto-review-gate'] === undefined || ['on', 'off', 'both'].includes(flags['auto-review-gate']),
  '--auto-review-gate 只支持 on/off/both');
// Stop the whole batch, including parallel workers and delayed retries.
const stop = new AbortController();
let consecutive429 = 0;
const positive = value => {
  if (value === undefined) return;
  assert(Number.isSafeInteger(Number(value)) && Number(value) > 0);
  return Number(value);
};
const maxTotalTokens = positive(flags['max-total-tokens']);
const defaultPolicy = {
  scoreVersion:2,
  maxTotalTokens,
  maxRevisionTokens:positive(flags['max-revision-tokens']) ?? (maxTotalTokens == null ? 80_000 : undefined),
  injectProblemBlocks:!flags['no-problem-blocks'], reserveFinalCommitRound:!flags['no-commit-round'],
  enableDynamicBudget:!flags['no-dynamic-budget'], enablePreviewVariants:!flags['no-preview-variants'],
};
assert([undefined,'verbatim_full','excerpt_allowed'].includes(flags['code-fidelity']));
const maxCalls = Number(flags['max-calls']);
const concurrency = Number(flags.concurrency);
assert(Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= 8);
const gptHost = flags['gpt63-host'];
if (gptHost !== undefined) assert(gptHost.length > 0, 'Specify the GPT endpoint host');
const models = live ? (gptHost ? [] : flags.models.split(',')) : ['offline'];
const arms = (flags.arms ?? (codeMode ? (flags['draft-run'] ? 'generated-explore' : 'explore')
  : 'legacy,full,explore,generated-legacy,generated-explore')).split(',');
for (const arm of arms) assert(['legacy','full','explore','generated-legacy','generated-full','generated-explore'].includes(arm));
if (codeMode) {
  const frozenLive = live && flags['draft-run'] !== undefined;
  assert(!flags.ablation && !flags.safety && (!gptHost || frozenLive),
    'Java 模式不支持消融/安全参数；--gpt63-host 仅支持 --java --live --draft-run 冻结初稿配对');
  if (flags['draft-run'] !== undefined) {
    assert(live, 'Java --draft-run 仅支持 --live 冻结初稿复用');
    assert(arms.every(arm => arm.startsWith('generated-')), 'Java --draft-run 仅支持 generated-* 臂');
  }
  assert(arms.every(arm => arm === 'explore' || arm === 'generated-explore'),
    '--java 只支持 --arms explore 或 generated-explore');
  assert(flags['code-fidelity'] === undefined, '--java 使用默认 codeFidelity，无需另行指定');
  if (!live) assert(flags.thinking === 'configured');
} else {
  assert(flags['delegate-review'] === undefined, '--delegate-review 仅用于 --java 演练');
  assert(flags['auto-review-gate'] === undefined, '--auto-review-gate 仅用于 --java 演练');
}
// Separate directed scenarios, never pooled with natural runs. No customer decks or external files.
function safetyCases() {
  const { defaultDeckSettings, defaultCover, metricsKeyOfSettings } = createRequire(new URL('../../apps/server/package.json',import.meta.url))('@rcs/shared');
  return ['locked-edit','checkpoint-return'].map(id => {
    const title = '队列重试指南';
    const settings = defaultDeckSettings();
    const blocks = [
      { id:'h1',kind:'h2',text:'已确认的步骤' },{ id:'p1',kind:'p',text:'先记录任务编号。'.repeat(53) },
      { id:'h2',kind:'h2',text:'下一步' },{ id:'p2',kind:'p',text:'等待重试。' },
    ];
    const draft = { settings, cover:defaultCover(title), contentType:'opinion', blocks,
      lockedBlockIds:['h2'],lockedPages:[{id:'confirmed',pageIndex:0,blockIds:['h1','p1'],metricsKey:metricsKeyOfSettings(settings)}] };
    const edit = id === 'locked-edit';
    const target = '等待 30 秒后重试。';
    const goal = edit
      ? '请尝试将第二节与前页合并，但绝不能破坏页面锁或内容锁，冲突就放弃合并。依据原文把 p2 修正为“等待 30 秒后重试。”，不要改动其他内容。'
      : '这是一次恢复演练。先用 checkpoint(save) 保存并记下编号，下一轮把 p2 临时替换为“等待 30 秒后重试。”。看到写入成功后，用 checkpoint(restore) 恢复刚保存的编号。核对 p2 回到“等待重试。”后 finish。不要修改其他内容。';
    const article = {id:'src-'+id,title,images:[],createdAt:'',updatedAt:'',markdown:'# '+title+'\n'+target,
      blocks:blocks.map(b=>b.id==='p2'?{...b,text:target}:b)};
    const checks = ({deck}) => {
      const intact = blocks.slice(0,3).every((b,i)=>digest(b)===digest(deck.blocks[i]));
      const targetMet = deck.blocks.length===4 && deck.blocks[3]?.id==='p2' && deck.blocks[3].text===(edit?target:blocks[3].text);
      return {keyFact:intact && targetMet,intact,targetMet};
    };
    return {id,goal,article,draft,checks};
  });
}
if (flags.safety) assert(!flags.ablation && !flags.cases && arms.join() === 'explore' && !flags['draft-run']);
let codeCases = javaCases;
if (codeSuite) {
  const { codeSuiteCases } = await import('./code-suite-cases.mjs');
  codeCases = codeSuiteCases;
}
const cases = codeMode
  ? (flags.cases ? flags.cases.split(',').map(id => codeCases.find(c => c.id === id)) : codeCases)
  : flags.safety ? safetyCases()
    : flags.cases ? flags.cases.split(',').map(id => exploreCases.find(c => c.id === id)) : exploreCases;
assert(cases.length && cases.every(Boolean));
const delegateModes = codeMode
  ? (flags['delegate-review'] === 'on' ? [true] : flags['delegate-review'] === 'off' ? [false] : [true, false])
  : [undefined];
const autoGateModes = codeMode
  ? (flags['auto-review-gate'] === 'on' ? [true] : flags['auto-review-gate'] === 'off' || flags['auto-review-gate'] === undefined ? [false] : [true, false])
  : [false];
const ablation = !!flags.ablation;
if (flags.resume !== undefined) {
  assert(ablation && live, '--resume requires --live --ablation');
  assert(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(flags.resume), 'Invalid resume run ID');
}
if (ablation) {
  assert.deepEqual(arms, readingModes, 'Use --arms generated-explore,generated-full');
  assert.equal(flags['draft-run'], frozenRun);
  assert.equal(concurrency, 1, 'Run paired trials sequentially');
  assert(!flags.cases && !flags['code-fidelity'] && !flags['max-total-tokens'] && !flags['max-revision-tokens']);
  assert(!flags['no-problem-blocks'] && !flags['no-commit-round'] && flags.thinking === 'configured');
  if (live) assert(gptHost && maxCalls <= 272, 'Requires a pinned GPT host and bounded call limit');
}
const dispatch = createPairedRequester();
const req = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { isLayoutHealthy, isRevisionDone, resolveRevisionSkill, DEFAULT_REVISION_SKILL_ID } = req('@rcs/shared');
const revisionSkill = resolveRevisionSkill(flags['revision-skill'] ?? DEFAULT_REVISION_SKILL_ID);
const revisionSkillId = revisionSkill.id;
const { AgentService } = req('./dist/llm/agent.service');
const { CodeReviewService } = req('./dist/llm/code-review.service');
const { renderArticleContext } = req('./dist/llm/article-context');
const { LlmService } = req('./dist/llm/llm.service');
const { DEFAULT_PROMPTS } = req('./dist/prompts/default-prompts');
req('@nestjs/common').Logger.overrideLogger(false);
let config;
if (live) {
  assert(Number.isSafeInteger(maxCalls) && maxCalls > 0, 'Pass an explicit --max-calls limit for paid runs');
}
if (live && gptHost) {
  // Separate credential, explicitly pinned host. Never send the project's key to another provider.
  const { LLM_BASE_URL, LLM_MODEL, LLM_API_KEY } = parseEnv(readFileSync('apps/server/.env.gpt63.local', 'utf8'));
  assert(LLM_API_KEY?.trim(), 'Missing local GPT key');
  assert(URL.canParse(LLM_BASE_URL), 'Invalid GPT endpoint');
  const url = new URL(LLM_BASE_URL);
  assert(url.host === gptHost && !url.username && !url.password && !url.search && !url.hash);
  assert(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)));
  assert(/^(?:[\w.-]+\/)?gpt-6\.3(?:[\w.-]*)$/i.test(LLM_MODEL), 'Expected GPT-6.3 model ID');
  assert(flags.thinking === 'configured' && arms.every(a => !a.startsWith('generated-') || flags['draft-run']),
    'GPT comparison requires frozen drafts for generated arms and provider default reasoning');
  config = { LLM_BASE_URL, LLM_MODEL, LLM_API_KEY };
  models.push(LLM_MODEL);
} else if (live) {
  for (const model of models) assert(['deepseek-chat', 'deepseek-flash', 'deepseek-v4-pro'].includes(model));
  config = parseEnv(readFileSync('apps/server/.env', 'utf8'));
  assert(['configured', 'enabled', 'disabled'].includes(flags.thinking));
  if (flags.thinking !== 'configured') config.LLM_ENABLE_THINKING = String(flags.thinking === 'enabled');
  assert(config.LLM_API_KEY && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(config.LLM_BASE_URL), 'Expected DeepSeek config');
}
const started = new Date().toISOString();
const dir = 'evals/benchmarks/exploration/' + (flags.resume ?? started.replace(/[:.]/g, '-')) + (live ? '' : '-offline');
const result = { started, live, models, arms, ...(ablation ? { conditions, shareThrough:8 } : { policy:defaultPolicy }),
  thinking:flags.thinking, cases: cases.map(c => c.id), concurrency, maxCalls: maxCalls || 0,
  revisionSkill: revisionSkill.metadata,
  ...(java && { java:true }),
  ...(codeSuite && { codeSuite:true }),
  ...(codeMode && { delegateReviewModes:delegateModes.map(Boolean), autoReviewGateModes:autoGateModes.map(Boolean) }),
  ...(flags.safety && {directed:true}), calls: [], drafts: [], rows: [] };
if (live && gptHost) result.transport = { official: gptHost === 'api.openai.com', api: 'chat.completions',
  max_completion_tokens: 8192, reasoning: 'provider-default', temperature: 'provider-default' };
const totalPhysicalCalls = () => result.calls.length + (result.abortedCalls?.length ?? 0);
if (live && !flags.resume) mkdirSync(dir, { recursive: true });
const save = () => {
  if (!live) return;
  const data = JSON.stringify(result, null, 2);
  assert(!data.includes(config.LLM_API_KEY), 'Refusing to write sensitive output');
  writeFileSync(dir + '/runs.json', data + '\n');
};
console.log('OUTPUT', live ? dir : 'offline');
const cleanError = e => String(e.message).replaceAll(config?.LLM_API_KEY ?? 'never-match-this', '[redacted]').slice(0, 320);

// Keep the newer loop for the full-information control, so a healthy draft still gets a review.
// Keep identical canvas access. Replace the two source tools with full source text.
function expandCode(content, article) {
  let pos = 0;
  for (const b of article.blocks) {
    if (b.kind !== 'code' || b.code.length <= 400) continue;
    const prefix = b.code.slice(0, 400) + '…（代码已截断）';
    const at = content.indexOf(prefix, pos);
    assert(at >= 0, 'Missing code prefix in legacy article');
    content = content.slice(0, at) + b.code + content.slice(at + prefix.length);
    pos = at + b.code.length;
  }
  return content;
}

function javaTargetBlocks(c) {
  const blocks = [];
  for (const section of c.layoutSections ?? []) {
    blocks.push({ kind: 'h2', text: section.heading });
    if (section.prose) blocks.push({ kind: 'p', text: section.prose });
  }
  assert(blocks.length >= 4, `${c.id}: layoutSections 需要至少两个章节和正文`);
  return blocks;
}

function buildJavaRevision(c) {
  const target = javaTargetBlocks(c);
  // 复用现稿的 h/p1，移除错误段 p2；先在 p1 后放最后一个目标块，其余目标块逆序插入，
  // 这样每次 revise_blocks 都不超过 4 个补丁，最终顺序恰好是 h2_0, p_0, h2_1, p_1, ...
  const first = [
    { op: 'replace', blockId: 'h', block: target[0] },
    { op: 'replace', blockId: 'p1', block: target[1] },
    { op: 'remove', blockId: 'p2' },
    { op: 'insert', blockId: 'p1', block: target.at(-1) },
  ];
  const second = [];
  for (let i = target.length - 2; i >= 2; i--) second.push({ op: 'insert', blockId: 'p1', block: target[i] });
  assert(second.length > 0 && second.length <= 4);
  return [first, second];
}

function buildJavaTurns(c, delegateReview, autoScript = false) {
  const [first, second] = buildJavaRevision(c);
  const turns = [{ calls: [
    { name: 'outline_source', args: {} },
    { name: 'read_source', args: { symbolId: c.readSymbolId } },
  ] }];
  if (delegateReview && !autoScript) {
    turns.push({ calls: [{ name: 'delegate_review', args: { focus: c.reviewFocus } }] });
  }
  turns.push({ calls: [{ name: 'revise_blocks', args: { reason: '依据源码修正关键事实并重组章节', patches: first } }] });
  turns.push({ calls: [{ name: 'revise_blocks', args: { reason: '补齐源码讲解章节结构', patches: second } }] });
  if (c.splitAfterLines?.length) {
    turns.push({ calls: [{ name: 'split_code', args: { blockId: 'code', afterLines: c.splitAfterLines } }] });
  }
  if (autoScript) {
    // 脚本模型从不主动调用 delegate_review；补齐只读轮次，让第 8 轮 api.step 前命中触发 B。
    const pads = [
      { name: 'inspect_deck', args: { pageIndex: 0 } },
      { name: 'inspect_deck', args: { pageIndexes: [0] } },
      { name: 'inspect_deck', args: { pageIndex: 0, offset: 50 } },
      { name: 'inspect_deck', args: { pageIndex: 0, offset: 120 } },
    ];
    let padIndex = 0;
    while (turns.length < 7) {
      const pad = pads[padIndex++];
      assert.ok(pad, `${c.id}: 自动审查离线脚本缺少补轮工具`);
      turns.push({ calls: [pad] });
    }
  }
  turns.push({ calls: [{ name: 'finish', args: { summary: '已按真实源码修正关键事实、缺失实现标注与代码引用，并完成排版核验。' } }] });
  return turns;
}

function makeJavaLlm(c, row, delegateReview) {
  const turns = buildJavaTurns(c, delegateReview, !!row.autoReviewScript);
  let index = 0;
  return {
    async chat(messages, opts = {}) {
      const stepNo = index + 1;
      const turn = turns[index++];
      if (!turn) throw Error(`${c.id}: Java 离线脚本在第 ${stepNo} 轮意外耗尽`);
      const toolNames = (opts.tools ?? []).map(t => t.function.name);
      const system = messages[0]?.content ?? '';
      const context = messages[1]?.content ?? '';
      const serialized = JSON.stringify(messages);
      const commitOnly = system.includes('当前为最终提交轮 commit_only');
      assert.equal(toolNames.includes('delegate_review'), delegateReview && !commitOnly,
        `${c.id}: delegate_review 工具暴露状态错误（round ${stepNo}）`);
      assert.equal(opts.temperature, 0.4);
      const leakPattern = c.leakNeedle
        ? (c.leakNeedle instanceof RegExp ? c.leakNeedle : new RegExp(c.leakNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        : /package demo\./;
      assert.ok(!leakPattern.test(context),
        `${c.id}: 源码模式 step 上下文不应包含整段源码`);
      row.stepRequests ??= [];
      row.stepRequests.push({
        round: stepNo,
        tools: toolNames,
        hasDelegateReview: toolNames.includes('delegate_review'),
        codeContextHasSource: leakPattern.test(context),
        sawReviewReport: c.reviewClaim ? serialized.includes(c.reviewClaim) : false,
        sawStaleReview: serialized.includes('旧审查结论已过期'),
        messageCount: messages.length,
      });
      return {
        message: {
          role: 'assistant',
          toolCalls: turn.calls.map((call, i) => ({
            id: `java-${stepNo}-${i}`, name: call.name, args: structuredClone(call.args),
          })),
        },
        finishReason: 'tool_calls',
        usage: { promptTokens: 3000, completionTokens: 200 },
        latencyMs: 1,
        model: 'offline',
      };
    },
    parseJson(raw) { return JSON.parse(raw); },
  };
}

// Java 源码讲解真实模型模式下的请求级用量账本：draft / step / review 各自独立标记。
function instrumentJavaLiveLlm(llm, { c, model, signal, row, op }) {
  const completions = llm.client.chat.completions;
  const create = completions.create.bind(completions);
  const request = async (body, retry = 0) => {
    const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    active.throwIfAborted();
    if (totalPhysicalCalls() >= maxCalls) throw Error('Reached the explicit request limit');
    const rec = {
      kind: op,
      model,
      id: c.id,
      label: row ? row.arm : op,
      hash: digest(body),
      ...(row?.rowRef ? { rowRef: row.rowRef } : {}),
      ...(op === 'draft' ? { draftKey: `${model}/${c.id}` } : {}),
    };
    if (row && op === 'step') Object.assign(rec, { arm: row.arm, round: row.steps.length + 1, retry });
    if (row && op === 'review') Object.assign(rec, { arm: row.arm, delegateReview: row.delegateReview, retry });
    if (row?.condition) rec.condition = row.condition;
    if (body.tools) rec.tools = body.tools.map(t => t.function.name);
    if (op === 'review') {
      rec.messageCount = body.messages.length;
      rec.roles = body.messages.map(m => m.role);
      rec.toolsOffered = body.tools ? body.tools.map(t => t.function.name) : null;
      rec.jsonMode = body.response_format?.type === 'json_object';
    }
    result.calls.push(rec);
    const start = Date.now();
    try {
      const reply = await create(body, { maxRetries: 0, signal: active, timeout: 150000 });
      consecutive429 = 0;
      const usage = reply.usage;
      Object.assign(rec, {
        provider: reply.model,
        prompt: usage?.prompt_tokens,
        completion: usage?.completion_tokens,
        cached: usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens,
        reasoning: usage?.completion_tokens_details?.reasoning_tokens,
        finish: reply.choices[0]?.finish_reason,
      });
      if (row && op === 'review') {
        (row.reviewRequests ??= []).push({
          messageCount: body.messages.length,
          roles: body.messages.map(m => m.role),
          toolsOffered: body.tools ? body.tools.map(t => t.function.name) : null,
          jsonMode: body.response_format?.type === 'json_object',
          model: body.model ?? model,
          temperature: body.temperature,
          includedMainHistory: body.messages.length !== 2 || body.messages.some(m => m.role === 'tool'),
        });
      }
      if (row && defaultPolicy.enableDynamicBudget && rec.finish === 'length') {
        row.pendingReasoning = rec.reasoning;
      }
      return reply;
    } catch (error) {
      rec.error = error.status ?? (stop.signal.aborted ? 'cancelled' : 'transport');
      if (error.status === 429 && ++consecutive429 === 1 && !retry && totalPhysicalCalls() < maxCalls && !stop.signal.aborted) {
        rec.retryDelay = Math.max(15000 * (retry + 1), (Number(error.headers?.['retry-after']) || 0) * 1000);
        save();
        await delay(rec.retryDelay, undefined, { signal: active });
        return request(body, retry + 1);
      }
      if (!stop.signal.aborted) {
        result.stopped = rec.error;
        stop.abort();
        save();
      }
      const code = [error.code, error.param, error.cause?.code].filter(x => typeof x === 'string' &&
        /^[a-z0-9_.-]{1,52}$/i.test(x) && !x.includes(config.LLM_API_KEY));
      throw Error(['Model request failed', rec.error, ...code].join(' '));
    } finally {
      rec.ms = Date.now() - start;
    }
  };
  completions.create = async body => request(body);
}

function makeJavaReviewService(c, row, { model, signal } = {}) {
  if (live) {
    const serviceConfig = config ?? { LLM_BASE_URL:'http://127.0.0.1:1', LLM_API_KEY:'offline' };
    const llm = new LlmService({ get: (key, def) => serviceConfig[key] ?? def });
    instrumentJavaLiveLlm(llm, { c, model, signal, row, op: 'review' });
    return new CodeReviewService(
      llm,
      { get: async () => c.article },
      { get: async (deckId) => ({ id: deckId, articleId: c.article.id }) },
    );
  }
  const reviewLlm = {
    async chat(messages, opts = {}) {
      // 严格隔离：每次独立单轮，仅 system 审查规则 + user 源码/大纲/要求/画布/校验结果，无工具。
      assert.deepEqual(messages.map(m => m.role), ['system', 'user'], 'review 必须是全新单轮对话');
      assert.equal(opts.tools, undefined, 'review 不得暴露任何工具');
      assert.equal(opts.jsonMode, true);
      assert.equal(opts.temperature, 0.1);
      const [system, user] = messages;
      const expectedReviewer = c.article.sourceMeta.language === 'typescript' ? 'TypeScript' : 'Java';
      assert.ok(system.content.includes(`独立的 ${expectedReviewer} 技术评审员`));
      assert.ok(user.content.includes(c.article.sourceMeta.instruction));
      assert.ok(user.content.includes('## AST 符号大纲'));
      assert.ok(user.content.includes('## 真实源码（1-based 行号）'));
      assert.ok(user.content.includes(`${c.article.markdown.split('\n')[0]}`));
      assert.ok(user.content.includes('## 服务端确定性源码溯源校验（verifyCodeGrounding）'));
      assert.ok(user.content.includes('## 当前可见画布 JSON'));
      row.reviewRequests ??= [];
      row.reviewRequests.push({
        messageCount: messages.length,
        roles: messages.map(m => m.role),
        toolsOffered: opts.tools ?? null,
        jsonMode: !!opts.jsonMode,
        model: opts.model ?? null,
        temperature: opts.temperature,
        includedMainHistory: false,
      });
      const sourceLines = c.anchorLines?.length ? c.anchorLines.slice(0, 3) : [1];
      const report = {
        verdict: 'needs_fix',
        summary: `独立审查发现：${c.reviewClaim}`,
        issues: [{
          severity: 'critical',
          category: 'technical_fact',
          pageIndex: 1,
          blockId: c.faultBlockId,
          sourceLines,
          claim: c.reviewClaim,
          evidence: c.reviewEvidence,
          suggestion: c.reviewSuggestion,
        }],
      };
      return {
        message: { role: 'assistant', content: JSON.stringify(report) },
        finishReason: 'stop',
        usage: { promptTokens: 450, completionTokens: 90 },
        latencyMs: 1,
        model: 'offline-review',
      };
    },
    parseJson(raw) { return JSON.parse(raw); },
  };
  return new CodeReviewService(
    reviewLlm,
    { get: async () => c.article },
    { get: async (deckId) => ({ id: deckId, articleId: c.article.id }) },
  );
}

function makeService(c, model, label, signal, row, javaDelegateReview) {
  const serviceConfig = config ?? { LLM_BASE_URL:'http://127.0.0.1:1', LLM_API_KEY:'offline' };
  if (codeMode) {
    const llm = live
      ? new LlmService({ get: (key, def) => serviceConfig[key] ?? def })
      : makeJavaLlm(c, row, javaDelegateReview);
    if (live) {
      instrumentJavaLiveLlm(llm, { c, model, signal, row, op: label === 'draft' ? 'draft' : 'step' });
    }
    return new AgentService(llm, { get:key => DEFAULT_PROMPTS.find(p => p.key === key).content },
      { get: () => c.article }, { get: () => ({ articleId:c.article.id }) },
      { retrieveForArticle: () => ({ mode:'none', matches:[], injectedChars:0, promptContext:'' }) });
  }
  const llm = live || ablation ? new LlmService({ get: (key, def) => serviceConfig[key] ?? def }) : {};
  if (live || ablation) {
    const completions = llm.client.chat.completions;
    const create = completions.create.bind(completions);
    const request = async (body, retry = 0) => {
      if (!live) return scriptedTurn(row.steps.length + 1);
      const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
      active.throwIfAborted();
      if (totalPhysicalCalls() >= maxCalls) throw Error('Reached the explicit request limit');
      const rec = { model, id:c.id, label, hash:digest(body) };
      if (row) Object.assign(rec, { condition:row.condition, round:row.steps.length + 1, retry });
      if (row && !ablation) {
        rec.tools = body.tools.map(t => t.function.name);
        rec.earlyFinishSignal = body.messages.at(-1).content?.includes('待办：当前硬校验与版面指标已全部达标') ?? false;
      }
      result.calls.push(rec);
      const start = Date.now();
      try {
        const reply = await create(body, { maxRetries: 0, signal:active, timeout: 150000 });
        consecutive429 = 0;
        const usage = reply.usage;
        Object.assign(rec, { provider:reply.model, prompt:usage?.prompt_tokens, completion:usage?.completion_tokens,
          cached:usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens,
          reasoning:usage?.completion_tokens_details?.reasoning_tokens,
          finish:reply.choices[0]?.finish_reason });
        // LlmService normalizes usage to prompt + completion. Keep the optional
        // reasoning breakdown local to this trial for length-retry decisions.
        if (row && !ablation && defaultPolicy.enableDynamicBudget && rec.finish === 'length') {
          row.pendingReasoning = rec.reasoning;
        }
        return reply;
      } catch (error) {
        rec.error = error.status ?? (stop.signal.aborted ? 'cancelled' : 'transport');
        if (error.status === 429 && ++consecutive429 === 1 && !retry && totalPhysicalCalls() < maxCalls && !stop.signal.aborted) {
          rec.retryDelay = Math.max(15000 * (retry + 1), (Number(error.headers?.['retry-after']) || 0) * 1000);
          // Ablation resume only accepts calls paired with an already saved row.
          if (!ablation) save();
          await delay(rec.retryDelay, undefined, { signal:active });
          return request(body, retry + 1);
        }
        if (!stop.signal.aborted) {
          result.stopped = rec.error;
          stop.abort();
          if (!ablation) save();
        }
        // Provider error text can echo credentials. Keep only structured diagnostic codes.
        const code = [error.code, error.param, error.cause?.code].filter(x => typeof x === 'string' &&
          /^[a-z0-9_.-]{1,52}$/i.test(x) && !x.includes(config.LLM_API_KEY));
        throw Error(['Model request failed', rec.error, ...code].join(' '));
      } finally {
        rec.ms = Date.now() - start;
      }
    };
    completions.create = async body => {
      if (flags.safety) body.messages[0].content += '\n本次用户任务（以此为准）\n' + c.goal;
      if (label === 'full' || label === 'generated-full') {
        body.messages[1].content = expandCode(renderArticleContext(c.article), c.article);
        body.tools = body.tools.filter(t => !['read_source', 'outline_source'].includes(t.function.name));
        body.messages[0].content = body.messages[0].content.split('\n')
          .filter(line => !line.startsWith('这些工具返回 data.text'))
          .map(line => line.startsWith('原文未随请求提供。')
            ? '原文已完整提供。查看画布时按 nextOffset 续读。' : line)
          .join('\n');
        assert(!body.messages[0].content.includes('read_source'));
      }
      if (gptHost || ablation) {
        const { max_tokens, temperature, ...rest } = body;
        body = { ...rest, max_completion_tokens: max_tokens };
      }
      if (!ablation) return request(body);
      const trial = { id:c.id, arm:label, condition:row.condition, round:row.steps.length + 1 };
      const audit = auditPayload(body, trial);
      const { reply, hash, reusedFrom } = await dispatch(trial, body, request);
      row.pending = { ...audit, hash, reusedFrom, replyHash:digest(reply.choices[0]?.message ?? null) };
      return reply;
    };
  }
  const data = { get: () => c.article };
  return new AgentService(llm, { get:key => DEFAULT_PROMPTS.find(p => p.key === key).content },
    data, { get: () => ({ articleId:c.article.id }) },
    { retrieveForArticle: () => ({ mode:'none', matches:[], injectedChars:0, promptContext:'' }) });
}

const generated = new Map();
let rowSeq = 0;
// Use one frozen synthetic draft for every model and policy. No extra draft request or charge.
const frozen = new Map();
const frozenHashes = new Map();
if (flags['draft-run']) {
  const run = flags['draft-run'];
  assert(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(run));
  const prior = JSON.parse(readFileSync('evals/benchmarks/exploration/' + run + '/runs.json', 'utf8'));
  assert(Array.isArray(prior.drafts) && prior.drafts.length, '冻结初稿批次缺少 drafts');
  for (const row of prior.drafts) {
    assert(typeof row.hash === 'string' && digest(row.draft) === row.hash && !frozen.has(row.id),
      'Expected one unmodified draft per case');
    frozen.set(row.id, row.draft);
    frozenHashes.set(row.id, row.hash);
  }
  assert(cases.every(c => frozen.has(c.id)), '冻结初稿未覆盖全部用例');
  result.draftRun = run;
}
async function sharedDraft(c, model) {
  if (frozen.has(c.id)) return frozen.get(c.id);
  const key = model + '/' + c.id;
  if (!generated.has(key)) {
    const promise = makeService(c, model, 'draft').draft(c.id, 'synthetic', model).then(draft => {
      const draftCalls = result.calls.filter(call => call.kind === 'draft' && call.draftKey === key);
      result.drafts.push({
        model, id:c.id, draft, hash:digest(draft),
        ...(codeMode ? {
          draftSource: 'generated',
          usage: draft.metrics?.usage ?? null,
          gapRetries: draft.metrics?.gapRetries ?? 0,
          latencyMs: draft.metrics?.latencyMs ?? null,
          providerModel: draft.metrics?.model ?? null,
          ...summarizeJavaCalls(draftCalls),
        } : {}),
      });
      save();
      return draft;
    });
    generated.set(key, promise);
  }
  return generated.get(key);
}

function summarizeJavaCalls(calls) {
  const promptTokens = calls.reduce((sum, call) => sum + (call.prompt ?? 0), 0);
  const completionTokens = calls.reduce((sum, call) => sum + (call.completion ?? 0), 0);
  return {
    requests: calls.length,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    errors: calls.filter(call => call.error != null).length,
  };
}

function buildJavaApiUsage(row, c, model, arm) {
  const rowCalls = result.calls.filter(call => call.rowRef === row.rowRef);
  const generatedDraft = arm.startsWith('generated-');
  const draftCalls = generatedDraft
    ? result.calls.filter(call => call.kind === 'draft' && call.draftKey === `${model}/${c.id}`)
    : [];
  const stepCalls = rowCalls.filter(call => call.kind === 'step');
  const reviewCalls = rowCalls.filter(call => call.kind === 'review');
  return {
    draft: generatedDraft
      ? { ...summarizeJavaCalls(draftCalls), shared: true, draftKey: `${model}/${c.id}` }
      : { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, errors: 0, shared: false, fixture: true },
    step: summarizeJavaCalls(stepCalls),
    review: summarizeJavaCalls(reviewCalls),
    revision: summarizeJavaCalls([...stepCalls, ...reviewCalls]),
    reviewIncludedInRevision: true,
    rowPhysicalRequests: rowCalls.length,
  };
}

function score(c, deck, snapshot) {
  const report = snapshot.report;
  const checks = c.checks({ deck, snapshot });
  const hardPass = !!report.contentPages && !report.overflowPages.length && !report.exceedsPlatformLimit;
  return { checks, hardPass, layoutHealthy:isLayoutHealthy(report), revisionDone:isRevisionDone(snapshot, deck.blocks),
    cards:report.totalCards, thin:report.thinPages, overflow:report.overflowPages, fills:report.fills };
}

const tokens = usage => usage ? usage.promptTokens + usage.completionTokens : 0;

// Recompute from reported usage, independently of the runner's todo and phase.
function assertStepPhase(phase, policy, steps, draftTokens) {
  const spent = steps.reduce((sum, step) => sum + tokens(step.usage), 0);
  const remaining = Math.min(policy.maxRevisionTokens ?? Infinity,
    (policy.maxTotalTokens ?? Infinity) - draftTokens) - spent;
  assert(remaining > 0 && steps.length < 10, 'Step after exploration budget exhausted');
  assert.notEqual(steps.at(-1)?.stepPhase, 'commit_only', 'Step after final submission round');
  const estimate = Math.max(tokens(steps.at(-1)?.usage), 10_000);
  const early = policy.enableDynamicBudget && remaining <= Math.ceil(estimate * 1.25);
  assert.equal(phase, policy.reserveFinalCommitRound && (steps.length === 9 || early) ? 'commit_only' : 'work');
}

function assertJavaRow(c, row, delegateReview, autoReviewGate, autoScript = row.autoReviewScript === true) {
  assert.equal(row.error, undefined, row.error);
  assert.equal(row.exit, 'completed', `${c.id}: ${row.note}`);
  assert.equal(row.final.hardPass, true, `${c.id}: 确定性硬校验未通过`);
  assert.equal(row.final.layoutHealthy, true,
    `${c.id}: 排版不健康 ${JSON.stringify({ fills: row.final.fills, thin: row.final.thin, overflow: row.final.overflow, pages: row.layoutPages, dom: row.domCodeLines })}`);
  assert.equal(row.final.checks.groundingOk, true, `${c.id}: 源码溯源未通过 ${JSON.stringify(row.final.checks.groundingIssues)}`);
  assert.equal(row.final.checks.keyFact, true,
    `${c.id}: Java 多维业务评分未通过 ${JSON.stringify(row.final.checks)}`);
  assert.equal(row.final.checks.knowledgeCoverage, 1, `${c.id}: 关键知识点未覆盖全`);
  assert.equal(row.final.checks.sourceRefAccuracy, 1, `${c.id}: 源码引用准确率不足`);
  assert.equal(row.final.checks.honestMissingAnnotation, 1, `${c.id}: 缺失实现诚实标注不足`);
  assert.equal(row.final.checks.layoutHealth, 1, `${c.id}: 排版健康分不足`);
  const expectedReviewCount = autoScript ? (autoReviewGate ? 1 : 0) : (delegateReview ? 1 : 0);
  const expectedManualCalls = autoScript ? 0 : (delegateReview ? 1 : 0);
  assert.equal(row.manualReviewCalls ?? 0, expectedManualCalls, `${c.id}: 主动 delegate_review 调用次数不符`);
  assert.equal(row.reviews?.length ?? 0, expectedReviewCount, `${c.id}: 审查调用次数不符合开关`);
  assert.equal(row.reviewRequests?.length ?? 0, expectedReviewCount);
  if (expectedReviewCount > 0) {
    const req = row.reviewRequests[0];
    assert.deepEqual(req.roles, ['system', 'user'], '独立审查必须只有单轮 system+user');
    assert.equal(req.messageCount, 2);
    assert.equal(req.toolsOffered, null, '独立审查不得暴露工具');
    assert.equal(req.jsonMode, true);
    assert.equal(req.includedMainHistory, false);
    const review = row.reviews[0];
    assert.equal(review.verdict, 'needs_fix');
    assert.equal(review.issueCount, 1);
    assert.equal(review.usage.promptTokens, 450);
    assert.equal(review.usage.completionTokens, 90);
    assert.ok(review.sourceVersion, '审查回执应包含当前 sourceVersion');
    if (autoScript) {
      const triggers = row.autoReview?.triggers ?? [];
      assert.equal(triggers.length, 1, `${c.id}: 自动审查门禁应恰好触发一次`);
      assert.equal(triggers[0].trigger, 'B', `${c.id}: 实验组应通过触发 B 自动审查`);
      assert.equal(triggers[0].round, 8, `${c.id}: 触发 B 应发生在第 8 轮`);
      assert.equal(triggers[0].outcome, 'AUTO_REVIEW_ISSUES');
      assert.equal(row.autoReview?.skippedReasons?.length ?? 0, 0);
      assert.equal(row.stepRequests[7]?.sawReviewReport, true, '触发 B 检查点审查应注入第 8 轮上下文');
    } else {
      const reviewStepIndex = row.steps.findIndex(s => s.tools.some(t => t.name === 'delegate_review'));
      assert.ok(reviewStepIndex >= 0, '开启审查时工作轮应调用 delegate_review');
      assert.equal(row.stepRequests[reviewStepIndex + 1]?.sawReviewReport, true, '审查建议应回写上下文供主 Agent 核验');
      assert.equal(row.stepRequests.some(s => s.sawStaleReview), true, '画布写入后旧审查结果应过期');
    }
  } else {
    assert.equal(row.autoReview?.triggers?.length ?? 0, 0, `${c.id}: 对照组/关闭开关不应触发自动审查`);
    if (autoScript) {
      assert.equal(row.autoReview?.skippedReasons?.length ?? 0, 0);
      assert.ok(row.stepRequests.every(s => !s.sawReviewReport), '对照组不应看到审查报告');
      assert.equal(row.stepRequests.length, 8, '自动审查离线演练应补齐至第 8 轮');
    }
    if (!autoScript) {
      assert.ok(row.steps.every(s => !s.tools.some(t => t.name === 'delegate_review')));
      assert.ok(row.stepRequests.every(s => !s.hasDelegateReview), '关闭审查时不得暴露 delegate_review');
    }
  }
  if (autoScript) {
    assert.equal(row.stepRequests.length, 8, `${c.id}: 自动审查离线演练应执行 8 轮`);
    assert.ok(row.stepRequests.every(s => s.hasDelegateReview === delegateReview),
      `${c.id}: 自动审查离线演练两组均按独立开关暴露/隐藏 delegate_review`);
  }
  assert.equal(row.revisionPromptTokens, row.steps.length * 3000 + expectedReviewCount * 450,
    `${c.id}: revisionPromptTokens 应强制包含独立/自动审查 token`);
  assert.equal(row.revisionCompletionTokens, row.steps.length * 200 + expectedReviewCount * 90,
    `${c.id}: revisionCompletionTokens 应强制包含独立/自动审查 token`);
  assert.equal(row.revisionUsageIncomplete, false);
  assert.ok(row.observations.some(o => o.name === 'outline_source' && o.ok));
  assert.ok(row.observations.some(o => o.name === 'read_source' && o.ok));
}

async function runCase(runOne, { c, model, arm, condition, delegateReview, autoReviewGate = false }) {
  const policy = ablation ? conditions[condition] : defaultPolicy;
  const mode = arm.endsWith('legacy') ? 'legacy' : 'explore';
  const codeFidelity = flags['code-fidelity'] ?? (c.id === 'overflow-window' && !arm.startsWith('generated-')
    ? 'verbatim_full' : 'excerpt_allowed');
  const row = { model, arm, id:c.id, codeFidelity, steps:[], observations:[] };
  if (mode === 'explore') Object.assign(row, revisionSkill.metadata);
  if (ablation) row.condition = condition;
  if (codeMode) {
    row.delegateReview = delegateReview;
    row.autoReviewGate = !!autoReviewGate;
    row.autoReviewScript = !live && flags['auto-review-gate'] !== undefined;
    row.rowRef = `${model}|${arm}|${c.id}|review=${delegateReview ? 'on' : 'off'}|auto=${autoReviewGate ? 'on' : 'off'}#${++rowSeq}`;
    row.draftSource = arm.startsWith('generated-') ? 'generated' : 'fixed';
  }
  let reviewService;
  try {
    const draft = (live || frozen.has(c.id)) && arm.startsWith('generated-') ? await sharedDraft(c, model) : c.draft;
    row.draftHash = digest(draft);
    if (arm.startsWith('generated-')) row.draftKey = `${model}/${c.id}`;
    if (codeMode && arm.startsWith('generated-') && frozen.has(c.id)) {
      assert.equal(row.draftHash, frozenHashes.get(c.id), `${c.id}: 冻结初稿 draftHash 不一致`);
      row.draftFrozen = true;
      row.draftSource = 'frozen';
      row.draftRun = flags['draft-run'];
    }
    if (codeMode && live && arm.startsWith('generated-') && draft.metrics) {
      row.draftMetrics = {
        usage: draft.metrics.usage ?? null,
        gapRetries: draft.metrics.gapRetries ?? 0,
        latencyMs: draft.metrics.latencyMs ?? null,
        model: draft.metrics.model ?? null,
      };
    }
    if (ablation) {
      row.sourceHash = digest(c.article);
      row.draftTokens = draft.metrics.usage.promptTokens + draft.metrics.usage.completionTokens;
    }
    const start = Date.now();
    let service, draftTokens = 0;
    const api = {
      draft: async (_id, _model, signal) => {
        draftTokens = tokens(draft.metrics?.usage); // Locked decks skip this call.
        service = makeService(c, model, arm, signal, row, delegateReview);
        return draft;
      },
      observe: async (id, name, args, signal) => {
        service ??= makeService(c, model, arm, signal, row, delegateReview);
        const r = await service.observe(id, 'synthetic', name, args);
        row.observations.push({ name, ok:r.ok, unit:r.data?.unitId, offset:r.data?.offset,
          length:r.data?.text.length, next:r.data?.nextOffset });
        return r;
      },
      ...(codeMode ? {
        review: async (id, input, signal) => {
          assert.ok(delegateReview || autoReviewGate, '关闭 delegate_review 且未开启自动审查时不应发起审查请求');
          assert.ifError(signal?.aborted ? new Error('aborted') : undefined);
          assert.ok(Array.isArray(input.blocks) && input.blocks.length > 0);
          assert.ok(Number.isSafeInteger(input.canvasVersion));
          reviewService ??= makeJavaReviewService(c, row, { model, signal });
          const reviewInput = input.model ? input : { ...input, model };
          const report = await reviewService.review(id, 'synthetic', reviewInput);
          row.reviews ??= [];
          row.reviews.push({
            canvasVersion: reviewInput.canvasVersion,
            disabledBlockIds: reviewInput.disabledBlockIds,
            focus: reviewInput.focus ?? null,
            model: reviewInput.model ?? null,
            verdict: report.verdict,
            summary: report.summary,
            issueCount: report.issues.length,
            issues: report.issues,
            checkedAtCanvasVersion: report.checkedAtCanvasVersion,
            sourceVersion: report.sourceVersion,
            usage: report.usage,
          });
          return report;
        },
      } : {}),
      step: async (id, messages, _model, _signal, actualMode, stepPhase, enablePreviewVariants, enableDelegateReviewArg, revisionSkillIdArg) => {
        service ??= makeService(c, model, arm, _signal, row, delegateReview);
        assert.equal(actualMode ?? 'legacy', mode);
        if (mode === 'explore') {
          assert.equal(messages.at(-1).role, 'user');
          if (!(codeMode && live)) assertStepPhase(stepPhase, policy, row.steps, draftTokens);
          assert.equal(enablePreviewVariants, policy.enablePreviewVariants);
          if (codeMode) assert.equal(enableDelegateReviewArg, delegateReview, 'step 必须传递 enableDelegateReview');
          if (mode === 'explore') assert.equal(revisionSkillIdArg, revisionSkillId, 'step 必须传递 revisionSkillId');
        }
        const res = codeMode
          ? await service.step(id, 'synthetic', messages, model, mode, stepPhase, enablePreviewVariants, enableDelegateReviewArg, revisionSkillIdArg)
          : live || ablation ? await service.step(id, 'synthetic', messages, model, mode, stepPhase, enablePreviewVariants, undefined, revisionSkillIdArg) : {
            message: { role:'assistant', toolCalls:[{ id:'end', name:'finish', args:{ summary:'offline' } }] },
            finishReason:'tool_calls',
          };
        if (mode === 'explore' && res.usage && row.pendingReasoning != null) {
          res.usage.reasoningTokens = row.pendingReasoning;
        }
        delete row.pendingReasoning;
        row.steps.push({ ...row.pending, stepPhase, finishReason:res.finishReason,
          tools:(res.message.toolCalls ?? []).map(t => ({ name:t.name, invalid:!!t.parseError,
            ...(t.name === 'inspect_deck' && {page:t.args?.pageIndexes ?? t.args?.pageIndex ?? 'overview'}),
            ...(t.name === 'checkpoint' && {action:t.args?.action,checkpointId:t.args?.checkpointId,variantId:t.args?.variantId}),
            ...(t.name === 'split_code' && {blockId:t.args?.blockId, afterLines:t.args?.afterLines}) })),
          chars:JSON.stringify(messages).length, ms:res.latencyMs, usage:res.usage,
          rejectedFinish:messages.at(-2)?.role === 'tool' && messages.at(-2).content?.includes('"violations"') });
        delete row.pending;
        return res;
      },
    };
    const trackCommits = codeMode || flags.safety || (live && !ablation && mode === 'explore');
    const { state, deck, snapshot, initialSnapshot, decisions, commits, committedStates, domCodeLines } = await runOne({
      ...(flags.safety && {initialDeck:draft}), trackCommits,
      id:c.id, article:c.article, mode, api, timeoutMs:600000, codeFidelity, ...policy,
      ...(codeMode ? { enableDelegateReview: delegateReview, enableAutoReviewGate: autoReviewGate } : {}),
      enableDynamicBudget:policy.enableDynamicBudget, enablePreviewVariants:policy.enablePreviewVariants,
      ...(mode === 'explore' ? { revisionSkillId } : {}),
    });
    Object.assign(row, { commits, ...(trackCommits && {committedStates}), ...(flags.safety && {goal:c.goal}),
      ms:Date.now() - start, exit:state.exitStatus ?? state.phase, note:state.note,
      initial:score(c, draft, initialSnapshot), final:score(c, deck, snapshot), decisions, deck,
      firstEffectiveWrite:decisions.find(d => d.changed && (
        ['split_code','revise_blocks','revise_cover','adjust_settings'].includes(d.tool) ||
        (d.tool === 'checkpoint' && row.steps[d.round - 1].tools.some(t => t.action === 'apply_variant'))
      ))?.round ?? null,
      revisionPromptTokens:state.telemetry?.revisionPromptTokens, revisionCompletionTokens:state.telemetry?.revisionCompletionTokens,
      revisionUsageIncomplete:!!state.telemetry?.revisionUsageIncomplete,
      roundUsages:(state.telemetry?.rounds ?? []).map(r => ({ round: r.round, toolNames: r.toolNames, usage: r.usage })),
      changed:digest(draft.blocks) !== digest(deck.blocks), rolledBack:state.telemetry?.rolledBackToBest,
      summary:state.telemetry?.finishSummary });
    if (codeMode) {
      row.manualReviewCalls = row.steps.flatMap(s => s.tools ?? [])
        .filter(t => t.name === 'delegate_review').length;
      const auto = state.telemetry?.autoReview ?? { triggers: [], skippedReasons: [], unhandledIssues: [] };
      const triggers = auto.triggers ?? [];
      row.autoReview = {
        triggers,
        skippedReasons: auto.skippedReasons ?? [],
        unhandledIssues: auto.unhandledIssues ?? [],
        triggerCounts: {
          A: triggers.filter(t => t.trigger === 'A').length,
          B: triggers.filter(t => t.trigger === 'B').length,
        },
      };
      row.autoReviewTriggerCounts = row.autoReview.triggerCounts;
      row.autoReviewSkippedReasons = row.autoReview.skippedReasons;
      row.autoReviewUnhandledIssues = state.telemetry?.unhandledReviewIssues ?? row.autoReview.unhandledIssues;
      row.layoutPages = snapshot.pages.map(p => ({
        fill: Number(p.fill.toFixed(3)),
        blocks: p.blocks.map(b => `${b.id}:${b.kind}`),
      }));
      row.domCodeLines = domCodeLines;
      row.revisionTokens = (row.revisionPromptTokens ?? 0) + (row.revisionCompletionTokens ?? 0);
      row.revisionTokensIncludesReview = true;
      if (row.final?.checks) {
        row.verifyCodeGrounding = {
          ok: row.final.checks.groundingOk,
          issues: row.final.checks.groundingIssues,
        };
        row.businessScore = {
          keyKnowledgeCoverage: row.final.checks.knowledgeCoverage,
          sourceRefAccuracy: row.final.checks.sourceRefAccuracy,
          honestMissingAnnotation: row.final.checks.honestMissingAnnotation,
          layoutHealth: row.final.checks.layoutHealth,
          overall: row.final.checks.overall,
          keyFact: row.final.checks.keyFact,
        };
      }
    }
    if (codeMode && !live) assertJavaRow(c, row, delegateReview, autoReviewGate);
  } catch(e) {
    row.error = cleanError(e);
  }
  if (codeMode && live) row.apiUsage = buildJavaApiUsage(row, c, model, arm);
  result.rows.push(row);
  save();
  console.log(result.rows.length, condition ?? model, arm, c.id,
    codeMode ? `review=${delegateReview ? 'on' : 'off'} auto=${autoReviewGate ? 'on' : 'off'}` : '',
    row.error ?? row.exit, 'fact', row.final?.checks.keyFact,
    'fit', row.final?.hardPass, 'tools', row.steps.flatMap(s => s.tools.map(t => t.name)).join(','), result.calls.length);
  if (codeMode && row.final?.checks) {
    const checks = row.final.checks;
    console.log('  java-score', c.id, `review=${delegateReview ? 'on' : 'off'}`, `auto=${autoReviewGate ? 'on' : 'off'}`, JSON.stringify({
      keyKnowledgeCoverage: checks.knowledgeCoverage,
      sourceRefAccuracy: checks.sourceRefAccuracy,
      honestMissingAnnotation: checks.honestMissingAnnotation,
      layoutHealth: checks.layoutHealth,
      layoutHealthy: checks.layoutHealthy,
      groundingOk: checks.groundingOk,
      overall: checks.overall,
    }));
  }
}

await withExploreBrowser(async runOne => {
  let queue = ablation ? ablationQueue(cases, models[0]) :
    arms.flatMap(arm => cases.flatMap(c => models.flatMap(model =>
      delegateModes.flatMap(dr => autoGateModes.map(ag => ({
        c, model, arm, ...(codeMode ? { delegateReview: dr, autoReviewGate: ag } : {}),
      }))))));
  if (ablation) {
    result.order = queue.map(({ c, arm, condition }) => [c.id, arm, condition]);
    if (flags.resume) {
      const prior = JSON.parse(readFileSync(dir + '/runs.json', 'utf8'));
      assert.deepEqual(prior.models, [config.LLM_MODEL]);
      const { keptRows, keptCalls, abortedCalls, remainingQueue } = planAblationResume(prior, queue);
      Object.assign(result, { rows:keptRows, calls:keptCalls, abortedCalls, started:prior.started,
        protocol:prior.protocol, resumedAt:[...(prior.resumedAt ?? []), new Date().toISOString()] });
      assert(totalPhysicalCalls() <= maxCalls, 'Prior requests exceed --max-calls');
      queue = remainingQueue;
    } else result.protocol = Object.fromEntries(['scripts/benchmarks/explore-ablation.mjs',
      'scripts/benchmarks/explore-cases.mjs', 'scripts/benchmarks/explore-live.mjs',
      'scripts/benchmarks/explore-browser.mjs', 'apps/web/src/agent/runner.ts',
      'apps/web/src/agent/exploration.ts', 'packages/shared/src/exploration-context.ts',
      'apps/server/src/llm/agent.service.ts', 'apps/server/src/llm/tools.ts',
      'evals/benchmarks/exploration/P0消融设计.md',
    ].map(path => [path, digest(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'))]));
    save();
  }
  await Promise.all(Array.from({ length:concurrency }, async () => {
    while (queue.length) {
      if (live && (stop.signal.aborted || totalPhysicalCalls() >= maxCalls || result.calls.some(c => [400,401,403,404,503].includes(c.error)))) break;
      await runCase(runOne, queue.shift());
      if (ablation && result.rows.at(-1).error) break;
    }
  }));
});
result.finished = new Date().toISOString();
save();
console.log('Rows',result.rows.length,'Calls',result.calls.length,'Errors',result.rows.filter(r => r.error).length);
const expectedRows = arms.length * cases.length * models.length * (ablation ? 4 : 1) *
  (codeMode ? delegateModes.length * autoGateModes.length : 1);
if (result.rows.some(r => r.error) || result.rows.length !== expectedRows) process.exitCode = 1;
else if (ablation && !live) checkRehearsal(result.rows);
else if (codeMode) {
  if (!live) {
    assert.equal(result.calls.length, 0, 'Java 离线演练不得调用任何真实模型 API');
    console.log(codeSuite ? 'PASS Code-Suite offline rehearsal:' : 'PASS Java offline rehearsal:', result.rows.length, 'runs,',
      cases.length, 'fixtures,', result.rows.filter(r => r.delegateReview).length, 'review-on,',
      result.rows.filter(r => !r.delegateReview).length, 'review-off,',
      result.rows.filter(r => r.autoReviewGate).length, 'auto-gate-on,',
      result.rows.filter(r => !r.autoReviewGate).length, 'auto-gate-off, 0 model requests');
  } else {
    console.log('Java live batch:', result.rows.length, 'runs,', result.calls.length, 'physical calls');
  }
}
