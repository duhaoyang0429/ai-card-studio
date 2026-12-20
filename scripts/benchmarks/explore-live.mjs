// From the repository root after building shared + server. Offline unless --live is explicit.
// node scripts/benchmarks/explore-live.mjs --live --max-calls 256
// To compare GPT-6.3, set LLM_BASE_URL, LLM_MODEL, LLM_API_KEY in apps/server/.env.gpt63.local
// and pass --gpt63-host <hostname[:port]> --draft-run <frozen-run-id> --concurrency 1.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs, parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { withExploreBrowser } from './explore-browser.mjs';
import { exploreCases } from './explore-cases.mjs';
import { ablationQueue, auditPayload, checkRehearsal, conditions, createPairedRequester,
  digest, frozenRun, planAblationResume, readingModes, scriptedTurn } from './explore-ablation.mjs';

const { values: flags } = parseArgs({ options: {
  live: { type: 'boolean' }, 'max-calls': { type: 'string' },
  safety: { type: 'boolean' }, ablation: { type: 'boolean' }, resume: { type: 'string' },
  'gpt63-host': { type: 'string' },
  models: { type: 'string', default: 'deepseek-flash,deepseek-v4-pro' },
  thinking: { type: 'string', default: 'configured' },
  'draft-run': { type: 'string' },
  'max-total-tokens': { type: 'string' }, 'max-revision-tokens': { type: 'string' },
  'no-problem-blocks': { type: 'boolean' }, 'no-commit-round': { type: 'boolean' },
  'no-dynamic-budget': { type: 'boolean' }, 'no-preview-variants': { type: 'boolean' },
  'code-fidelity': { type: 'string' },
  cases: { type: 'string' }, concurrency: { type: 'string', default: '4' },
  arms: { type: 'string', default: 'legacy,full,explore,generated-legacy,generated-explore' },
} });
const live = !!flags.live;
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
const arms = flags.arms.split(',');
for (const arm of arms) assert(['legacy','full','explore','generated-legacy','generated-full','generated-explore'].includes(arm));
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
const cases = flags.safety ? safetyCases() : flags.cases ? flags.cases.split(',').map(id => exploreCases.find(c => c.id === id)) : exploreCases;
assert(cases.length && cases.every(Boolean));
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
const { isLayoutHealthy, isRevisionDone } = req('@rcs/shared');
const { AgentService } = req('./dist/llm/agent.service');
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

function makeService(c, model, label, signal, row) {
  const serviceConfig = config ?? { LLM_BASE_URL:'http://127.0.0.1:1', LLM_API_KEY:'offline' };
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
// Use one frozen synthetic draft for every model and policy. No extra draft request or charge.
const frozen = new Map();
if (flags['draft-run']) {
  const run = flags['draft-run'];
  assert(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(run));
  const prior = JSON.parse(readFileSync('evals/benchmarks/exploration/' + run + '/runs.json', 'utf8'));
  for (const row of prior.drafts) {
    assert(digest(row.draft) === row.hash && !frozen.has(row.id), 'Expected one unmodified draft per case');
    frozen.set(row.id, row.draft);
  }
  assert(cases.every(c => frozen.has(c.id)));
  result.draftRun = run;
}
async function sharedDraft(c, model) {
  if (frozen.has(c.id)) return frozen.get(c.id);
  const key = model + '/' + c.id;
  if (!generated.has(key)) {
    const promise = makeService(c, model, 'draft').draft(c.id, 'synthetic', model).then(draft => {
      result.drafts.push({ model, id:c.id, draft, hash:digest(draft) });
      save();
      return draft;
    });
    generated.set(key, promise);
  }
  return generated.get(key);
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

async function runCase(runOne, { c, model, arm, condition }) {
  const policy = ablation ? conditions[condition] : defaultPolicy;
  const mode = arm.endsWith('legacy') ? 'legacy' : 'explore';
  const codeFidelity = flags['code-fidelity'] ?? (c.id === 'overflow-window' && !arm.startsWith('generated-')
    ? 'verbatim_full' : 'excerpt_allowed');
  const row = { model, arm, id:c.id, codeFidelity, steps:[], observations:[] };
  if (ablation) row.condition = condition;
  try {
    const draft = (live || frozen.has(c.id)) && arm.startsWith('generated-') ? await sharedDraft(c, model) : c.draft;
    row.draftHash = digest(draft);
    if (ablation) {
      row.sourceHash = digest(c.article);
      row.draftTokens = draft.metrics.usage.promptTokens + draft.metrics.usage.completionTokens;
    }
    const start = Date.now();
    let service, draftTokens = 0;
    const api = {
      draft: async (_id, _model, signal) => {
        draftTokens = tokens(draft.metrics?.usage); // Locked decks skip this call.
        service = makeService(c, model, arm, signal, row);
        return draft;
      },
      observe: async (id, name, args, signal) => {
        service ??= makeService(c, model, arm, signal, row);
        const r = await service.observe(id, 'synthetic', name, args);
        row.observations.push({ name, ok:r.ok, unit:r.data?.unitId, offset:r.data?.offset,
          length:r.data?.text.length, next:r.data?.nextOffset });
        return r;
      },
      step: async (id, messages, _model, _signal, actualMode, stepPhase, enablePreviewVariants) => {
        service ??= makeService(c, model, arm, _signal, row);
        assert.equal(actualMode ?? 'legacy', mode);
        if (mode === 'explore') {
          assert.equal(messages.at(-1).role, 'user');
          assertStepPhase(stepPhase, policy, row.steps, draftTokens);
          assert.equal(enablePreviewVariants, policy.enablePreviewVariants);
        }
        const res = live || ablation ? await service.step(id, 'synthetic', messages, model, mode, stepPhase, enablePreviewVariants) : {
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
    const trackCommits = flags.safety || (live && !ablation && mode === 'explore');
    const { state, deck, snapshot, initialSnapshot, decisions, commits, committedStates } = await runOne({
      ...(flags.safety && {initialDeck:draft}), trackCommits,
      id:c.id, article:c.article, mode, api, timeoutMs:600000, codeFidelity, ...policy,
      enableDynamicBudget:policy.enableDynamicBudget, enablePreviewVariants:policy.enablePreviewVariants,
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
      changed:digest(draft.blocks) !== digest(deck.blocks), rolledBack:state.telemetry?.rolledBackToBest,
      summary:state.telemetry?.finishSummary });
  } catch(e) {
    row.error = cleanError(e);
  }
  result.rows.push(row);
  save();
  console.log(result.rows.length, condition ?? model, arm, c.id, row.error ?? row.exit, 'fact', row.final?.checks.keyFact,
    'fit', row.final?.hardPass, 'tools', row.steps.flatMap(s => s.tools.map(t => t.name)).join(','), result.calls.length);
}

await withExploreBrowser(async runOne => {
  let queue = ablation ? ablationQueue(cases, models[0]) :
    arms.flatMap(arm => cases.flatMap(c => models.map(model => ({ c, model, arm }))));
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
if (result.rows.some(r => r.error) || result.rows.length !== arms.length * cases.length * models.length * (ablation ? 4 : 1)) process.exitCode = 1;
else if (ablation && !live) checkRehearsal(result.rows);
