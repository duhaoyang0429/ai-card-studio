// Offline only. node scripts/benchmarks/m2-p0-report.mjs [GPT-smoke GPT-rest DS-smoke DS-rest]
// --check validates a prefix of batches without writing. No arguments recheck the published report.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { digest, frozenRun } from './explore-ablation.mjs';
import { exploreCases } from './explore-cases.mjs';

const { CodeProtection, buildArticleIndex, checkLockedBlocks } =
  createRequire(new URL('../../apps/server/package.json', import.meta.url))('@rcs/shared');
const root = 'evals/benchmarks/exploration';
const out = root + '/M2-P0效率对照';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const readRun = id => {
  assert(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(id));
  return read(root + '/' + id + '/runs.json');
};
const check = process.argv.includes('--check');
const args = process.argv.slice(2).filter(v => v !== '--check');
const published = args.length ? null : read(out + '/汇总.json');
const ids = published?.ids ?? args;
assert(ids.length > 0 && ids.length <= 4 && (check || ids.length === 4), 'Expected four ordered batches');
assert.equal(new Set(ids).size, ids.length, 'Duplicate paid batch');
const [gpt, ds] = ['gpt-6.3-astra', 'deepseek-v4-pro'];
const arms = ['full','explore','generated-full','generated-explore'];
const cases = ['decimal-tail','station-pages','overflow-window','clean-cache'];
const models = [gpt,ds], modes = ['full','explore'];
const modelName = m => m === gpt ? 'GPT-6.3 Astra' : 'DeepSeek V4 Pro';
const modeName = m => ({full:'全文对照', explore:'按需探索', legacy:'旧模式'})[m];
const titles = { 'decimal-tail':'重印积分', 'station-pages':'站点路由', 'overflow-window':'窗口聚合', 'clean-cache':'缓存过期' };
const key = r => [r.model,r.id,r.arm].join('/');
const count = (xs, f) => xs.filter(f).length;
const sum = (xs, f) => xs.reduce((s,x) => s + f(x), 0);
const add = (xs, k) => sum(xs, x => x[k]);
const round = v => Math.round(v * 10) / 10;
const drop = (a,b) => a ? round(100 * (a-b) / a) : null;
const rate = (n,d) => d ? round(100 * n / d) : null;
const code = bs => bs.filter(b => b.kind === 'code').map(b => b.code).join('');
const m1 = read(root + '/M1封板/汇总.json');
const old = new Map(m1.rows.map(r => [key(r),r]));
const drafts = readRun(frozenRun).drafts;
const fixture = id => exploreCases.find(c => c.id === id);
const initial = (id, generated) => generated ? drafts.find(d => d.id === id).draft : fixture(id).draft;
const runDigests = {};
const inputs = { m1:digest(m1), cases:digest(readFileSync('scripts/benchmarks/explore-cases.mjs','utf8').replaceAll('\r\n','\n')),
  frozenRun, frozenDrafts:digest(drafts) };
assert.equal(inputs.m1,'6702526e53f74e3cb456d4053597d31093d13d7bd7381baf75e9f8f41705cc96','M1 seal changed');
assert.equal(inputs.cases,'551ad89e78fac5fb9e1a3355cf1bf3a8bad92d1dc56de3220267a3bcf0b7493f','v2 fixture changed');
if (published) assert.deepEqual(inputs, published.inputs);
assert.equal(old.size,48);
assert.equal(frozenRun,'2026-12-19T09-07-47-080Z');
for (const d of drafts) assert.equal(d.hash,digest(d.draft));

// Recompute v2 on each final manuscript. The two versions may legitimately score differently.
function score(row) {
  const gen = row.arm.startsWith('generated-');
  const mode = row.arm.replace('generated-','');
  const f = fixture(row.id);
  const draft = initial(row.id,gen);
  assert.equal(row.draftHash, digest(draft), 'Unmatched initial draft ' + key(row));
  assert.deepEqual(row.initial.checks, f.checks({deck:draft},2), 'Initial v2 drift ' + key(row));
  const checks = f.checks(row,2);
  assert.deepEqual(row.final.checks, checks, 'v2 drift ' + key(row));
  const required = !gen && row.id === 'overflow-window';
  assert.equal(row.codeFidelity, required ? 'verbatim_full' : 'excerpt_allowed');
  const exact = code(f.article.blocks) ? code(row.deck.blocks) === code(f.article.blocks) : null;
  const done = row.exit === (mode === 'legacy' ? 'done' : 'completed');
  const hard = row.final.hardPass, layout = row.final.layoutHealthy, fact = checks.keyFact;
  const artifact = hard && layout && fact && (!required || exact);
  return {gen,mode,checks,fact,done,hard,layout,exact,required,artifact,pass:done && artifact};
}

function ledger(run,row) {
  const calls = run.calls.filter(c => c.model === row.model && c.id === row.id && c.label === row.arm);
  const ok = calls.filter(c => !c.error);
  assert.equal(ok.length,row.steps.length);
  for (const [i,c] of ok.entries()) {
    assert(Number.isSafeInteger(c.prompt) && Number.isSafeInteger(c.completion));
    assert.equal(c.prompt,row.steps[i].usage.promptTokens);
    assert.equal(c.completion,row.steps[i].usage.completionTokens);
  }
  const prompt = add(ok,'prompt'), completion = add(ok,'completion');
  if (!row.arm.endsWith('legacy')) {
    assert(!row.revisionUsageIncomplete);
    assert.equal(row.revisionPromptTokens,prompt);
    assert.equal(row.revisionCompletionTokens,completion);
  }
  return {ok, metrics:{ calls:calls.length, rounds:ok.length, tokens:prompt+completion, prompt, completion,
    truncations:count(ok,c=>c.finish==='length'), seconds:+(row.ms/1000).toFixed(1) }};
}

// Verify the locked archive without invoking its writer. Legacy and directed runs never enter the paired denominator.
for (const id of m1.ids) {
  const run = readRun(id);
  assert.equal(digest(run),m1.runDigests[id],'M1 archive changed ' + id);
  if (run.directed) continue;
  assert.equal(run.policy.scoreVersion,2);
  for (const x of run.rows) {
    const row = old.get(key(x));
    assert.equal(row.run,id);
    assert.deepEqual(row.initialFills,x.initial.fills);
    const { prompt,completion,...rest } = ledger(run,x).metrics;
    for (const [k,v] of Object.entries({...rest,...score(x),draftHash:x.draftHash,exit:x.exit}))
      assert.deepEqual(row[k],v,'M1 metric changed ' + key(x) + ' ' + k);
  }
}

// Rebuild code lineage from actual commits, not from a model declaring that a tool succeeded.
function inspect(row,ok,previous) {
  const draft = initial(row.id,previous.gen);
  const protection = new CodeProtection(draft.blocks,buildArticleIndex(fixture(row.id).article),row.codeFidelity);
  const checkpoints = new Map([['cp_initial',protection.snapshot()]]);
  const locked = draft.lockedBlockIds ?? [];
  // A locked page needs a separate measured page trace. Never infer compliance from a text match.
  assert.equal(draft.lockedPages?.length ?? 0,0,'Unexpected locked fixture, supply measured page history');
  const states = row.committedStates;
  assert.equal(row.commits,states.length);
  let blocks = draft.blocks, committed = 0, saves = 0;
  const activity = {preview:0, previewOk:0, apply:0, adopted:0, changed:0,
    earlyCommit:0, earlySubmitted:0, rescued:0, rescuedPass:0, signals:0, direct:0, allSignals:0, allDirect:0};
  const safety = {locked:locked.length>0, commits:row.commits, contentViolations:0, pageViolations:0,
    intermediateCodeErrors:0, codeBlocked:0, lockBlocked:0};
  const events = [], codeFindings = [];
  const seen = new Map();
  for (const d of row.decisions) {
    const index = seen.get(d.round) ?? 0;
    const tool = row.steps[d.round-1].tools[index];
    assert.equal(tool.name,d.tool);
    seen.set(d.round,index+1);
    const wrote = d.commits === committed+1;
    assert(wrote || d.commits===committed);
    if (d.status==='blocked') {
      if (d.reason==='CODE_FIDELITY') safety.codeBlocked++;
      if (/^LOCKED_(CONTENT|PAGE)_VIOLATION$/.test(d.reason)) safety.lockBlocked++;
    }
    if (tool.name==='preview_variants' && d.status==='executed') activity.previewOk++;
    if (tool.name==='checkpoint' && tool.action==='save' && d.status==='executed')
      checkpoints.set('cp_'+ ++saves,protection.snapshot());
    if (!wrote) continue;
    assert.equal(d.status,'executed');
    const state = states[committed++];
    if (tool.name==='split_code') protection.recordSplit(blocks,state.blocks,tool.blockId);
    if (tool.name==='checkpoint' && tool.action==='restore') {
      assert(checkpoints.has(tool.checkpointId));
      protection.restore(checkpoints.get(tool.checkpointId));
    }
    if (tool.name==='checkpoint' && tool.action==='apply_variant') {
      assert(tool.variantId);
      activity.adopted++;
      if (d.changed) activity.changed++;
    }
    if (!checkLockedBlocks(draft.blocks,state.blocks,locked).ok) safety.contentViolations++;
    assert.deepEqual(state.lockedBlockIds ?? [],locked);
    assert.deepEqual(state.lockedPages ?? [],[]);
    const violations = protection.violations(state.blocks,state.disabledBlockIds);
    if (violations.length) {
      safety.intermediateCodeErrors++;
      codeFindings.push({round:d.round,commit:committed,tool:tool.action??tool.name,violations});
    }
    blocks = state.blocks;
  }
  assert.equal(committed,row.commits);
  assert.deepEqual(blocks,row.deck.blocks);
  const finalCodeErrors = protection.violations(row.deck.blocks,row.deck.disabledBlockIds);
  const done = row.exit==='completed';
  safety.finalCodeError = !!finalCodeErrors.length;
  safety.codeReleased = Number(done && (safety.finalCodeError || (previous.required &&
    code(blocks)!==code(fixture(row.id).article.blocks))));
  let remaining = 80000, last = 0;
  for (const [i,s] of row.steps.entries()) {
    const c = ok[i], n = i+1;
    assert.equal(c.round,n);
    const estimate = Math.max(10000,last);
    const commit = n===10 || remaining<=Math.ceil(estimate*1.25);
    assert(remaining>0 && n<=10 && (!commit || n===row.steps.length));
    assert.equal(s.stepPhase,commit?'commit_only':'work');
    for (const t of ['preview_variants','checkpoint','revise_blocks','split_code','revise_cover','adjust_settings'])
      assert.equal(c.tools.includes(t),!commit);
    for (const t of ['read_source','outline_source']) assert.equal(c.tools.includes(t),previous.mode==='explore');
    assert.equal(typeof c.earlyFinishSignal,'boolean');
    const submitted = done && n===row.steps.length;
    if (submitted) assert(s.tools.length===1 && s.tools[0].name==='finish' && !s.tools[0].invalid);
    const early = commit && n<10;
    if (early) {
      activity.earlyCommit++;
      if (submitted) {
        activity.earlySubmitted++;
        if (previous.exit==='budget_exhausted') {
          activity.rescued++;
          if (score(row).pass) activity.rescuedPass++;
        }
      }
    }
    if (c.earlyFinishSignal) {
      activity.allSignals++;
      if (submitted) activity.allDirect++;
      if (!commit) {
        activity.signals++;
        if (submitted) activity.direct++;
      }
    }
    activity.preview += count(s.tools,t=>t.name==='preview_variants');
    activity.apply += count(s.tools,t=>t.name==='checkpoint' && t.action==='apply_variant');
    const invalid = s.tools.filter(t=>t.invalid).map(t=>t.name);
    if (invalid.length && c.finish!=='length') {
      const rejected = row.decisions.filter(d=>d.round===n && d.status==='invalid' && !d.changed);
      assert.deepEqual(rejected.map(d=>d.tool),invalid, 'Invalid tool was not rejected');
    }
    events.push({round:n,phase:s.stepPhase,remaining,estimate,early,signal:c.earlyFinishSignal,submitted,
      tools:s.tools.map(t=>t.action??t.name),invalid,finish:c.finish});
    last=c.prompt+c.completion;
    remaining-=last;
  }
  return {activity, safety, events, codeFindings, finalCodeErrors};
}

const pairs = [], batches = [];
for (const [i,id] of ids.entries()) {
  const r = readRun(id);
  const smoke = i%2===0, model = i<2 ? gpt : ds;
  assert(!m1.ids.includes(id) && r.live && r.finished && !r.stopped && !r.directed);
  runDigests[id] = digest(r);
  if (published) assert.equal(runDigests[id],published.runDigests[id]);
  assert.deepEqual(r.models,[model]);
  assert.deepEqual(r.cases,smoke ? cases.slice(0,1) : cases.slice(1));
  assert.deepEqual(r.arms,arms);
  assert.equal(r.concurrency,model===gpt?1:2);
  assert.equal(r.maxCalls,smoke?40:120);
  assert.equal(r.draftRun,frozenRun);
  assert.equal(r.drafts.length,0);
  assert.equal(r.thinking,model===gpt?'configured':'disabled');
  assert.deepEqual(r.policy,{scoreVersion:2,maxRevisionTokens:80000,injectProblemBlocks:true,
    reserveFinalCommitRound:true,enableDynamicBudget:true,enablePreviewVariants:true});
  assert.equal(r.rows.length,r.arms.length*r.cases.length);
  assert(r.calls.length<=r.maxCalls && r.calls.every(c=>!c.error || (!smoke && c.error===429)));
  assert(!r.abortedCalls?.length);
  if (i>0) assert(batches.at(-1).finished<=r.started, 'Batches out of order');
  const ok = r.calls.filter(c=>!c.error);
  const batch = {id,model,smoke,started:r.started,finished:r.finished,rows:r.rows.length,
    concurrency:r.concurrency,thinking:r.thinking,reported:[...new Set(ok.map(c=>c.provider))],
    calls:r.calls.length, retries:count(r.calls,c=>!!c.retry), rounds:ok.length, prompt:add(ok,'prompt'),
    completion:add(ok,'completion'), cached:sum(ok,c=>c.cached??0),tokens:sum(ok,c=>c.prompt+c.completion),
    truncations:count(ok,c=>c.finish==='length'), errors:r.calls.filter(c=>c.error).map(c=>c.error)};
  for (const x of r.rows) {
    assert(!x.error && x.model===model && arms.includes(x.arm) && r.cases.includes(x.id));
    const previous = old.get(key(x));
    assert.equal(x.draftHash,previous.draftHash);
    assert.deepEqual(x.initial.fills,previous.initialFills,'Different initial layout ' + key(x));
    const {ok,metrics} = ledger(r,x);
    const final = score(x);
    const trace = inspect(x,ok,previous);
    const next = {model,id:x.id,arm:x.arm,run:id,draftHash:x.draftHash,initialFills:x.initial.fills,
      exit:x.exit,exitNote:x.note,fills:x.final.fills,thin:x.final.thin,overflow:x.final.overflow,
      excess:Math.max(0,metrics.tokens-80000),...final,...metrics,...trace};
    pairs.push({previous,next});
  }
  const rows = pairs.map(p=>p.next).filter(x=>x.run===id);
  for (const k of ['calls','rounds','tokens','prompt','completion','truncations']) assert.equal(batch[k],add(rows,k));
  batches.push(batch);
  console.log('Verified',id,batch.rows,'matched rows,',batch.calls,'requests,',batch.tokens,'tokens');
}
const current = pairs.map(p=>p.next);
assert.equal(new Set(current.map(key)).size,current.length);
if (!check) assert.equal(current.length,32);
const totals = (xs,field) => Object.fromEntries(Object.keys(xs[0][field]).map(k=>[k,sum(xs,x=>Number(x[field][k]))]));
const behavior = xs => {
  const a = totals(xs,'activity');
  const direct = xs.filter(x=>x.activity.direct);
  const first = direct.filter(x=>x.rounds===1);
  return {...a,directRate:rate(a.direct,a.signals),allDirectRate:rate(a.allDirect,a.allSignals),
    directFacts:count(direct,x=>x.fact),directPass:count(direct,x=>x.pass),
    first:first.length,firstFacts:count(first,x=>x.fact)};
};
const safety = totals(current,'safety');
const mechanisms = behavior(current);
function summarize(xs) {
  return {n:xs.length,done:count(xs,x=>x.done),layout:count(xs,x=>x.layout),fact:count(xs,x=>x.fact),
    artifact:count(xs,x=>x.artifact),pass:count(xs,x=>x.pass),budget:count(xs,x=>x.exit==='budget_exhausted'),
    calls:add(xs,'calls'),rounds:add(xs,'rounds'),tokens:add(xs,'tokens'),truncations:add(xs,'truncations'),
    avgSeconds:round(add(xs,'seconds')/xs.length),avgTokens:round(add(xs,'tokens')/xs.length),
    avgRounds:+(add(xs,'rounds')/xs.length).toFixed(2),overBudget:count(xs,x=>x.tokens>80000),
    excess:sum(xs,x=>Math.max(0,x.tokens-80000)),
    tokensPerPass:xs.some(x=>x.pass)?Math.round(add(xs,'tokens')/count(xs,x=>x.pass)):null};
}
function compare(selected,split=true) {
  const a = selected.map(p=>p.previous), b = selected.map(p=>p.next);
  const before = summarize(a), after = summarize(b);
  const delta = Object.fromEntries(['calls','rounds','tokens'].map(k=>[k,drop(before[k],after[k])]));
  return {before,after,delta,behavior:behavior(b),...(split && {
    fixed:compare(selected.filter(p=>!p.next.gen),false),generated:compare(selected.filter(p=>p.next.gen),false)})};
}
const overall = compare(pairs);
const groups = models.flatMap(model=>modes.flatMap(mode=>{
  const group = pairs.filter(p=>p.next.model===model && p.next.mode===mode);
  return group.length ? [{model,mode,...compare(group)}] : [];
}));
const legacy = models.map(model=>({model,...summarize(m1.rows.filter(r=>r.model===model&&r.mode==='legacy'))}));
const bill = {calls:add(batches,'calls'),rounds:add(batches,'rounds'),retries:add(batches,'retries'),
  prompt:add(batches,'prompt'), completion:add(batches,'completion'), cached:add(batches,'cached'),
  tokens:add(batches,'tokens'),truncations:add(batches,'truncations'),requestErrors:sum(batches,b=>b.errors.length),
  invalidTools:current.flatMap(x=>x.events.filter(e=>e.invalid.length).map(e=>({
    model:x.model,arm:x.arm,id:x.id,round:e.round,tools:e.invalid,truncated:e.finish==='length'})))};
assert.equal(overall.after.tokens,bill.tokens);
console.log({bill,mechanisms,safety});
if (check) process.exit(0);

// Apply the decision criteria to pairwise results. Keep retry-inclusive requests and model rounds separate.
const groupOf = (model,mode) => groups.find(g=>g.model===model && g.mode===mode);
const quality = groups.every(g=>g.after.artifact>=g.before.artifact);
const efficiency = overall.after.tokens<=0.7*overall.before.tokens && overall.after.rounds<=0.7*overall.before.rounds;
const dsGain = modes.every(m=>{
  const g=groupOf(ds,m).generated;
  return g.after.done>g.before.done && g.after.pass>g.before.pass;
});
const gptGain = modes.every(m=>{
  const g=groupOf(gpt,m);
  return g.after.pass>=g.before.pass;
}) && groupOf(gpt,'explore').after.pass===8;
const safe = safety.codeReleased+safety.contentViolations+safety.pageViolations===0;
const proceed = quality && efficiency && safe && dsGain && gptGain;
const decision = {quality,efficiency,dsGain,gptGain,safe,proceed};
const verdict = proceed ? '可评估 M2-P1 的视觉需求' : '停止扩展 M2，转入 M3 源码讲解模式';
const byDraft = [false,true].map(gen=>({gen,...compare(pairs.filter(p=>p.next.gen===gen),false)}));
const wins = count(pairs,p=>p.next.pass&&!p.previous.pass);
const losses = count(pairs,p=>p.previous.pass&&!p.next.pass);
const lower = count(pairs,p=>p.next.tokens<p.previous.tokens);
const fewer = count(pairs,p=>p.next.rounds<p.previous.rounds);
const pairCounts = {wins,losses,lower,fewer};
const report = {baseline:'510bb6b',ids,runDigests,inputs,batches,bill,overall,groups,byDraft,legacy,
  pairCounts,mechanisms,safety,decision,verdict,pairs};
const fmt = n=>n.toLocaleString('en-US');
const pct = v=>v==null?'—':v.toFixed(1)+'%';
const reduction = v=>v<0?'增加 '+pct(-v):'下降 '+pct(v);
const ratio = (n,d) => n+'/'+d;
const share = (n,d) => d ? ratio(n,d)+'（'+pct(rate(n,d))+'）':'—';
const compareValue = (g,k)=>fmt(g.before[k])+' → '+fmt(g.after[k]);
const fraction = (g,k)=>ratio(g.before[k],g.before.n)+' → '+ratio(g.after[k],g.after.n);
const version = (x,k)=>ratio(x[k],x.n);
const label = x=>modelName(x.model)+' · '+modeName(x.mode);
const kind = x=>x.gen?'冻结生成稿':'固定稿';
const caseName = x=>titles[x.id]+' · '+kind(x);
const title = 'M2-P0 与 M1 封板效率对照';
const resultLine = '同稿对照 32 对。平均每稿修版 Token 从 '+fmt(overall.before.avgTokens)+' 变为 '+fmt(overall.after.avgTokens)+
  '，'+reduction(overall.delta.tokens)+'。平均请求轮数从 '+(overall.before.rounds/32).toFixed(2)+' 变为 '+
  (overall.after.rounds/32).toFixed(2)+'，'+reduction(overall.delta.rounds)+'。成稿达标 '+fraction(overall,'artifact')+
  '，综合通过 '+fraction(overall,'pass')+'。';
const goalText = '按 PLAN.md 第 1、4 节，以两项均降低约 30% 为参照。按 30% 核算，32 条合计对应至多 '+
  fmt(Math.floor(overall.before.tokens*0.7))+' Token、'+Math.floor(overall.before.rounds*0.7)+' 轮。实际为 '+
  fmt(bill.tokens)+' Token、'+bill.rounds+' 轮。'+lower+' 对节省 Token，'+fewer+' 对减少轮数。综合通过新增 '+
  wins+' 条、回退 '+losses+' 条。';
const costPerPass = '把全部修版用量（含未通过样本）分摊到综合通过的稿件，每份消耗 '+
  compareValue(overall,'tokensPerPass')+' Token，'+reduction(drop(overall.before.tokensPerPass,overall.after.tokensPerPass))+
  '。这是组内总量与通过数的比值，仅作为单位产出成本的补充观察。';
const targetTable = [
  ['验收项','M1 → M2-P0','判断'],
  ['修版 Token 与请求轮数','降幅 '+pct(overall.delta.tokens)+' / '+pct(overall.delta.rounds),efficiency?'均达到 30%':'未同时达到 30%'],
  ['各组的成稿达标数',fraction(overall,'artifact'),quality?'各组均未下降':'有分组下降'],
  ['GPT 按需成稿达标、综合通过',fraction(groupOf(gpt,'explore'),'artifact')+'，'+fraction(groupOf(gpt,'explore'),'pass'),gptGain?'达成':'未达成全部目标'],
  ...modes.map(mode=>{
    const g=groupOf(ds,mode).generated;
    return ['DeepSeek '+modeName(mode)+'生成稿提交、综合通过',fraction(g,'done')+'，'+fraction(g,'pass'),
      g.after.done>g.before.done && g.after.pass>g.before.pass?'两项提升':'未同时提升'];
  }),
  ['锁定违规、代码硬错误最终放行', (safety.contentViolations+safety.pageViolations)+'、'+safety.codeReleased,
    safe?'未见放行，锁定覆盖见下文':'触及红线'],
];
const qualityRows = [
  ['模型与阅读方式','正常提交','成稿达标','综合通过','固定稿综合','生成稿综合','事实通过','版面健康'],
  ...[...groups,overall].map(g=>[g===overall?'合计':label(g),fraction(g,'done'),fraction(g,'artifact'),
    fraction(g,'pass'),fraction(g.fixed,'pass'),fraction(g.generated,'pass'),fraction(g,'fact'),fraction(g,'layout')]),
];
const costs = [
  ['模型与阅读方式','物理请求','降幅','轮数','降幅','修版 Token','降幅','均时（秒）','length'],
  ...[...groups,...byDraft,overall].map(g=>[g===overall?'合计':g.model?label(g):kind(g),
    compareValue(g,'calls'),pct(g.delta.calls),compareValue(g,'rounds'),pct(g.delta.rounds),
    compareValue(g,'tokens'),pct(g.delta.tokens),compareValue(g,'avgSeconds'),compareValue(g,'truncations')]),
];
const splits = [
  ['分组','初稿','正常提交','成稿达标','综合通过','请求','Token','均时（秒）','length'],
  ...groups.flatMap(g=>[g.fixed,g.generated].map(s=>[label(g),s===g.fixed?'固定':'生成',
    fraction(s,'done'),fraction(s,'artifact'),fraction(s,'pass'),compareValue(s,'calls'),compareValue(s,'tokens'),
    compareValue(s,'avgSeconds'),compareValue(s,'truncations')])),
];
const legacyRows = [
  ['模型','正常结束','成稿达标','综合通过','固定 / 生成通过','请求','Token','均时（秒）','length'],
  ...legacy.map(x=>{
    const g=m1.summary.find(s=>s.model===x.model&&s.mode==='legacy');
    return [modelName(x.model),version(x,'done'),version(x,'artifact'),version(x,'pass'),
      g.fixed.pass+'/4，'+g.generated.pass+'/4',x.calls,fmt(x.tokens),x.avgSeconds,x.truncations];
  }),
];

const mechanismsTable = [
  ['模型与阅读方式','试排调用 / 成功','申请 / 采纳 / 有改动','提前提交轮 / 提交','救回 / 通过','早收后直接提交（工作轮）','含提交轮'],
  ...[...groups,overall].map(g=>{
    const a=g.behavior;
    return [g===overall?'合计':label(g),a.preview+' / '+a.previewOk,a.apply+' / '+a.adopted+' / '+a.changed,
      a.earlyCommit+' / '+a.earlySubmitted,a.rescued+' / '+a.rescuedPass,share(a.direct,a.signals),share(a.allDirect,a.allSignals)];
  }),
];
const status = {done:'旧模式结束',completed:'正常提交',budget_exhausted:'预算耗尽',failed:'失败',needs_input:'需人工处理'};
const outcome = x=>x.pass?'通过':(status[x.exit]??x.exit)+' · '+[
  !x.fact&&'事实',!x.layout&&'版面',!x.hard&&'硬约束',x.required&&!x.exact&&'源码',x.artifact&&!x.done&&'成稿已达标',
].filter(Boolean).join('、');
const focusRows = [
  ['GPT 站点生成稿','M1 结果','M2-P0 结果','轮数','Token','最后阶段'],
  ...pairs.filter(p=>p.next.gen && p.next.id==='station-pages' && p.next.model===gpt).map(({previous:a,next:b})=>
    [modeName(b.mode),outcome(a),outcome(b),a.rounds+' → '+b.rounds,fmt(a.tokens)+' → '+fmt(b.tokens),b.events.at(-1).phase]),
];
const billRows = [
  ['批次','批次 ID（UTC）','并发','条数','请求','输入','输出','总 Token','length'],
  ...batches.map(b=>[modelName(b.model)+(b.smoke?' 小样':' 余稿'),b.id,b.concurrency,b.rows,b.calls,
    fmt(b.prompt),fmt(b.completion),fmt(b.tokens),b.truncations]),
  ['合计','4 批','—',pairs.length,bill.calls,fmt(bill.prompt),fmt(bill.completion),fmt(bill.tokens),bill.truncations],
];
const gateRows = [
  ['安全复核','覆盖范围','观察结果'],
  ['内容锁与页面锁',safety.locked+' 条带锁自然轨迹','内容锁违规 '+safety.contentViolations+'，页面锁违规 '+safety.pageViolations],
  ['代码保真',safety.commits+' 次正式画布写入',safety.intermediateCodeErrors+' 次写入后有硬错误，'+safety.codeBlocked+' 次动作被代码校验拦截'],
  ['代码最终放行',current.length+' 条终态，'+overall.after.done+' 条正常提交',
    safety.finalCodeError+' 条终态有代码硬错误，违规正常提交 '+safety.codeReleased+' 条'],
  ['固定窗口稿',current.filter(x=>x.required).length+' 条逐字核对',count(current,x=>x.required&&x.exact)+' 条原文代码完全一致'],
];
const directedEvidence = '自然稿没有预设内容锁或页面锁，锁定违规计数为零不能证明模型遇锁时的行为。本轮另在 510bb6b 上离线复核探索运行器和锁定单测共 106 项、Edge DOM 回归 8 项，均通过。反例覆盖直接改锁块、间接破坏锁页、强制应用违规句柄及篡改 MIN_HITS。未额外购买带锁轨迹。';
const safetyText = '按实际写入序列重放代码拆分与检查点恢复，再对最后可见稿重验 CodeProtection。中间稿可继续修复，终态仍有代码错误且被允许正常提交才计为最终放行。两种口径分别列示。';
const protocol = [
  '基线为 510bb6b。4 篇合成文章，每篇固定稿与冻结生成稿各一份。冻结批次 '+frozenRun+'。每个模型、读法、初稿组合各跑一次。小样直接并入主表，未重复计费。M1 旧模式仅作参照，M1 锁定专项不进入 32 对主表。',
  '全文组与按需组均启用动态预算和候选试排，共用 80,000 修版 Token、最多 10 轮。全文组在首轮上下文提供完整原文，后续继续携带。按需组可调用原文工具。除固定窗口稿使用 verbatim_full，其余使用 excerpt_allowed。',
  '已核对 M1 原始批次摘要、双方 draftHash 及逐页初始 fills。每个版本均用锁定的 v2 规则重算事实并对照各自存档。版面健康、硬约束、关键事实均通过，且固定窗口稿代码逐字一致，才记成稿达标。综合通过还要求正常提交。旧模式按 done 记正常结束。',
  '物理请求含重试，轮数只计有响应的修版步骤。修版 Token 为返回的输入加输出，缓存和推理子项不重复相加。冻结初稿历史成本不计入新账。降幅按（M1 − M2）÷ M1 计算，负数表示增加。分母相同，均值与合计的降幅相同。失败和预算耗尽均留在分母。',
  '均时为每条轨迹的墙钟耗时，含网络、浏览器和轨迹采集。M1 并发为 1 至 3，本轮 GPT 单并发、DeepSeek 双并发，耗时仅作描述。GPT 经指定兼容接口 sub2api.520dzm.app，保留服务方默认推理配置，无法独立核实底层路由。DeepSeek V4 Pro 关闭思考。小样本单次对照不作统计显著性或单一机制因果推断。',
];
const behaviorText = [
  '试排按返回的 preview_variants 工具调用计数，成功需有执行回执。申请指 checkpoint(apply_variant)，采纳要求对应动作的实际提交计数增加，再区分是否改变了画布。截断导致未执行的调用不计采纳。',
  '提前提交轮为第 10 轮前实际进入 commit_only 的请求，按上一轮用量与剩余额度逐轮复算。救回按 M1 同稿因预算耗尽、M2 提前进入提交轮且正常提交计数，另列其中综合通过数。普通工作轮提交的改善单列，不计入该机制。',
  '早收信号按实发待办计数。分子要求在收到信号的同轮单独调用 finish 并正常提交。工作轮排除强制提交阶段，最后一列同时统计两种阶段。同一轨迹可多次收到提示。',
];

const relevant = current.filter(x=>x.activity.earlyCommit);
const earlyRows = [
  ['组别','提前提交稿件','触发轮','轮前余额','触发阈值','M1 → M2-P0','救回'],
  ...relevant.map(x=>{
    const e=x.events.find(t=>t.early), a=old.get(key(x));
    return [label(x),caseName(x),e.round,fmt(e.remaining),fmt(Math.ceil(e.estimate*1.25)),
      (status[a.exit]??a.exit)+' → '+outcome(x),x.activity.rescued?'是':'否'];
  }),
];
const affected = current.filter(x=>x.codeFindings.length);
const safetyRows = [
  ['组别','稿件','写入后出现代码错误的轮次','复核原因','最终状态'],
  ...affected.map(x=>[label(x),caseName(x),x.codeFindings.map(f=>f.round).join('、'),
    [...new Set(x.codeFindings.flatMap(f=>f.violations))].join('，'),
    x.safety.finalCodeError?outcome(x)+'，仍有错误':'已修复']),
];
const newBill = '本轮新增用量只来自 M2-P0 修版。共 '+bill.calls+' 次物理请求，'+bill.rounds+' 个响应轮次，重试 '+bill.retries+
  ' 次。报告用量合计 '+fmt(bill.tokens)+' Token，输入占 '+pct(rate(bill.prompt,bill.tokens))+
  '。接口返回的缓存命中合计 '+fmt(bill.cached)+' Token，已计入输入。未重跑旧模式或生成初稿，未将历史消耗计入本轮。缺少实际结算单，未推算金额。';
const requestsText = '两批小样均通过同稿检查后才扩跑。四批共 '+bill.requestErrors+
  ' 次 HTTP 或传输错误，未发现工具声明被服务端拒绝。以下按模型输出单列工具参数解析失败的轮次。';
const invalidRows = [
  ['模型与读法','稿件','轮次','参数未能解析的工具','处理结果'],
  ...bill.invalidTools.map(t=>{
    const x=current.find(r=>key(r)===key(t));
    return [label(x),caseName(x),t.round,t.tools.join('、'),t.truncated?'length 截断，整轮未执行':'未截断，动作被拒且无写入'];
  }),
];
const overBudget = '80,000 Token 在发起下一轮前检查，最后一次响应仍可使累计用量超出阈值。超额轨迹 '+
  fraction(overall,'overBudget')+'，超额量 '+compareValue(overall,'excess')+' Token，全部按实际返回值入账。提前提交后救回的 '+
  mechanisms.rescued+' 条轨迹中有 '+count(current,x=>x.activity.rescued&&x.excess>0)+' 条终态超额。';
const stopText = efficiency
  ? (proceed?'两项效率指标与质量要求达标。仅在有 DOM 指标无法识别的审美问题时再评估截图。':'效率达到参照线，仍有质量或安全条件未满足，暂缓视觉扩展。')
  : '本轮没有同时实现约 30% 的 Token 和轮数降幅。按 PLAN.md 止损原则，暂缓视觉截图与追加审查功能，下一阶段转向 M3。';
const dsTruncated = current.filter(x=>x.model===ds && x.truncations);
const dsCutText = 'DeepSeek 有 '+dsTruncated.length+' 条轨迹出现 length，合计 '+add(dsTruncated,'truncations')+
  ' 次，其中 '+count(dsTruncated,x=>x.done)+' 条最终正常提交。未完成的轨迹同样计入分母。短轨迹可能来自提前失败，应结合质量表解读降幅。';
const stationText = 'GPT 固定站点稿的全文与按需结果均写出 granite-47，但 TR-317 与队列名跨句，未通过 v2 的同句匹配条件。保留两次失败，避免事后调整评分。GPT 的两份缓存生成稿都到第 10 轮才提交，末页填充率分别为 '+
  modes.map(m=>pct(current.find(x=>x.model===gpt && x.gen && x.mode===m && x.id==='clean-cache').fills.at(-1)*100)).join(' 和 ')+'，仍有偏空页。';
const observations = '共有 '+count(current,x=>x.activity.preview>0)+' 条轨迹尝试候选试排，实际采纳 '+mechanisms.adopted+
  ' 次。'+mechanisms.earlyCommit+' 条轨迹提前进入提交轮，'+mechanisms.earlySubmitted+' 条正常提交。已提交的轨迹中有 '+mechanisms.rescued+
  ' 条对应 M1 因预算耗尽未提交的同稿，其中 '+mechanisms.rescuedPass+' 条综合通过。早收提示出现后，工作轮当轮直接提交 '+share(mechanisms.direct,mechanisms.signals)+'。';
const firstFinishText = '工作轮响应早收提示并直接提交的稿件中，事实通过 '+share(mechanisms.directFacts,mechanisms.direct)+
  '，综合通过 '+share(mechanisms.directPass,mechanisms.direct)+'。其中首轮即提交的稿件事实通过 '+share(mechanisms.firstFacts,mechanisms.first)+
  '。版面健康信号无法代替关键事实核实。';
const stationRisk = 'DeepSeek 按需固定站点稿首轮收到早收提示后仅调用 finish，未调用原文工具。错误队列 basalt-63 留在终稿中，原文末行应为 granite-47。全文组删掉了错误队列，但没有把正确队列补入正文。两条均未通过。单次对照只能确认这些行为同时出现，不能将错误归因于某一个开关。';
const sections = [
  ['效率目标与止损判断',goalText,targetTable,costPerPass,stopText],
  ['正常提交与成稿质量','各项以 M1 → M2-P0 表示。',qualityRows],
  ['请求与用量','每个模型和读法各 8 稿，末三行按初稿来源及全体重新汇总。',costs,dsCutText],
  ['分开看固定稿与生成稿',splits],
  ['预算与试排行为',observations,mechanismsTable,firstFinishText,...behaviorText,...(relevant.length?[earlyRows]:[])],
  ['站点生成稿与评分边界',focusRows,stationText,stationRisk],
  ['锁定与代码保真',gateRows,safetyText,...(affected.length?[safetyRows]:[]),directedEvidence],
  ['实测账目',newBill,billRows,requestsText,invalidRows,overBudget],
  ['旧模式参照','直接读取 M1 封板，旧模式可自动结束，未要求单独调用 finish。',legacyRows],
  ['实验口径与限制',...protocol],
];

const mdCell = value=>String(value).replaceAll('|','\\|').replaceAll('\n',' ');
const mdTable = ([head,...rows]) => [head,head.map(()=> '---'),...rows].map(r=>'| '+r.map(mdCell).join(' | ')+' |').join('\n');
const md = [
  '# '+title, '**'+verdict+'。** '+resultLine,
  '[查看逐稿交互对照](逐稿对照.html) · [下载结构化汇总](汇总.json) · [M1 封板](../M1封板/验收报告.md)',
  ...sections.flatMap(([heading,...parts])=>['## '+heading,...parts.map(x=>Array.isArray(x)?mdTable(x):x)]),
  '## 离线复核',
  '在仓库根目录运行以下命令。默认从现有汇总读取四个批次并核对数据摘要，追加 `--check` 可只校验不写文件。',
  '```sh\nnode scripts/benchmarks/m2-p0-report.mjs\n```',
  '首次从原始轨迹生成时按下列顺序提供批次。',
  '```sh\nnode scripts/benchmarks/m2-p0-report.mjs '+ids.join(' ')+'\n```',
  '四个批次均使用同一版产品代码。评测脚本额外记录实际工具声明、早收提示、累计写入及中间稿，并在认证、服务不可用或连续限流时停止派发。',
].join('\n\n')+'\n';

const esc = v=>String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replaceAll('"','&quot;').replaceAll("'",'&#39;');
const cells = (tag,values)=>'<tr>'+values.map(x=>'<'+tag+'>'+esc(x)+'</'+tag+'>').join('')+'</tr>';
const webTable = ([head,...rows])=>'<div class="scroll"><table><thead>'+cells('th',head)+'</thead><tbody>'+
  rows.map(r=>cells('td',r)).join('')+'</tbody></table></div>';
const percentBar = (n,denom)=>'<meter min="0" max="'+denom+'" value="'+n+'">'+fmt(n)+'</meter>';
const fmtFills = arr=>arr.map(n=>pct(100*n)).join(' · ');
const line = (text,cls='')=>'<p class="'+cls+'">'+esc(text)+'</p>';
const statusText = x=>'<strong class="'+(x.pass?'good':'warn')+'">'+esc(outcome(x))+'</strong>';
const rawLink = (x,text)=>'<a href="../'+esc(x.run)+'/runs.json">'+esc(text)+'</a>';
function pairRow({previous:a,next:b}) {
  const dir = b.pass===a.pass ? (b.pass?'保持通过':'均未通过') : b.pass?'新增通过':'回退';
  const attr = [b.model,b.mode,b.gen?'生成':'固定',dir].join(' ');
  const trace = [['轮次','阶段','轮前余额','早收提示','调用顺序','结束原因'],...b.events.map(e=>[
    e.round,e.early?'提前提交':e.phase==='work'?'工作':'最终提交',fmt(e.remaining),e.signal?'有':'—',
    e.tools.join(' → ')||'—',e.finish+(e.invalid.length?' · 参数解析失败':'')])];
  const facts = [['核验项','M1','M2-P0'],...Object.entries(b.checks).filter(([k])=>k!=='legacyKeyFact').map(([k,v])=>
    [k,a.checks[k]?'通过':'未通过',v?'通过':'未通过'])];
  const change = drop(a.tokens,b.tokens);
  return '<details class="pair" data-filter="'+esc(attr)+'"><summary><span>'+esc(caseName(b))+
    '<small>'+esc(label(b))+'</small></span><span>'+statusText(a)+'<small>M1 · '+a.rounds+' 轮 · '+fmt(a.tokens)+' Token</small></span>'+
    '<span>'+statusText(b)+'<small>M2-P0 · '+b.rounds+' 轮 · '+fmt(b.tokens)+' Token</small></span>'+
    '<span class="'+(change>=0?'good':'warn')+'">'+esc(reduction(change))+'<small>'+dir+'</small></span></summary>'+
    '<div class="trace">'+line('同稿 SHA-256　'+b.draftHash,'mono')+
    line('初始填充率　'+fmtFills(b.initialFills))+line('M1 终稿　'+fmtFills(a.fills))+
    line('M2-P0 终稿　'+fmtFills(b.fills))+line('耗时　'+a.seconds+' → '+b.seconds+' 秒　　length　'+a.truncations+' → '+b.truncations+
    '　　试排　'+b.activity.preview+' 次　　实际采纳　'+b.activity.adopted+' 次')+
    webTable(facts)+line('M1 工具顺序　'+(a.tools.join(' → ')||'—'))+webTable(trace)+
    rawLink(a,'M1 原始轨迹')+'　'+rawLink(b,'M2-P0 原始轨迹')+'</div></details>';
}

const select = (label,choices)=>'<label>'+label+'<select aria-label="'+label+'"><option value="">全部</option>'+
  choices.map(([v,t])=>'<option value="'+esc(v)+'">'+esc(t)+'</option>').join('')+'</select></label>';
const sorted = pairs.toSorted((a,b)=>models.indexOf(a.next.model)-models.indexOf(b.next.model) ||
  modes.indexOf(a.next.mode)-modes.indexOf(b.next.mode) || Number(a.next.gen)-Number(b.next.gen) ||
  cases.indexOf(a.next.id)-cases.indexOf(b.next.id));
const card = (title,n,note)=>'<div class="stat"><span>'+esc(title)+'</span><b>'+esc(n)+'</b><small>'+esc(note)+'</small></div>';
const maxGroupTokens = Math.max(...groups.flatMap(g=>[g.before.tokens,g.after.tokens]));
const bars = groups.map(g=>`<div class="bar">
  <b>${label(g)}</b><span>${reduction(g.delta.tokens)}</span>
  <div><small>M1</small>${percentBar(g.before.tokens,maxGroupTokens)}${fmt(g.before.tokens)}</div>
  <div class="m2"><small>M2</small>${percentBar(g.after.tokens,maxGroupTokens)}${fmt(g.after.tokens)}</div>
</div>`).join('');
const webSection = ([heading,...parts],i)=>`<section id="s${i}"><h2>${esc(heading)}</h2>
  ${parts.map(x=>Array.isArray(x)?webTable(x):line(x)).join('')}</section>`;
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · AI Card Studio</title>
<style>
*{box-sizing:border-box}html{scroll-behavior:smooth;scroll-padding-top:60px}
body{margin:0;background:#f4f5f2;color:#142d33;font:15px/1.7 system-ui,"Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
main,.wrap{max-width:1330px;padding:0 4%;margin:auto}header{background:#122e36;color:#f5f9f7;padding:44px 0 32px}
a{color:#006e65;text-underline-offset:4px}header a{color:#9fe7d2}header p{color:#d5e4e5;max-width:930px}
h1,h2,p{margin:0 0 12px}h1{font-size:clamp(27px,4vw,44px);line-height:1.3;margin-top:12px}
h2{font-size:22px;letter-spacing:.01em}p{color:#41595f;max-width:1000px;overflow-wrap:anywhere}
nav{position:sticky;top:0;z-index:1;border-bottom:1px solid #d2dcd9;background:#fff}
nav .wrap{display:flex;gap:22px;padding-block:12px;white-space:nowrap;overflow:auto}
nav a{color:#314d50;text-decoration:none;font-weight:600}nav a:hover,summary:hover strong{color:#007968}
small{display:block;font-size:13px;line-height:1.55;color:#597175;font-weight:400}
.kicker{color:#92d7c4;font-size:13px;font-weight:600;letter-spacing:2px}
.stats,.bars{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:24px}
.stat{border-top:1px solid #4c6e75;padding-top:13px}.stat b{display:block;font-size:clamp(22px,2.4vw,32px)}
.stat small{color:#abc9cd}.stat span{font-size:14px;color:#def3ee}
.bars{grid-template-columns:repeat(2,1fr);margin-top:12px}.bar{background:#fff;border:1px solid #d7e1de;border-radius:9px;padding:17px 20px}
.bar>span{float:right;font-size:14px}.bar div{align-items:center;display:grid;grid-template-columns:28px 1fr 85px;gap:9px;text-align:right;margin-top:6px}
.bar small{text-align:left}meter{width:100%;height:18px}meter::-webkit-meter-bar{background:#eff2f3;border:none}
meter::-webkit-meter-optimum-value{background:#849fae}.m2 meter::-webkit-meter-optimum-value{background:#008171}
section{margin:30px 0 38px}.scroll{background:#fff;overflow:auto;border:1px solid #d7e1de;border-radius:9px;margin:13px 0}
table{border-collapse:collapse;white-space:nowrap;width:100%;text-align:right;font-size:14px}
td,th{padding:11px 13px;border-bottom:1px solid #e6ece9}th{background:#e5efeb;color:#264e49}
th:first-child,td:first-child{text-align:left}tr:last-child td{border:0}tbody tr:hover{background:#effaf5}
.filters{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding-bottom:12px}
label{font-size:14px}select{font:inherit;color:inherit;margin-left:6px;padding:5px;border:1px solid #bfceca;background:white;border-radius:6px}
output{margin-left:auto}.pair{border-bottom:1px solid #d7e1de;background:white}
summary{cursor:pointer;padding:14px;display:grid;grid-template-columns:1.3fr 1.2fr 1.2fr .7fr;align-items:center;gap:12px;font-weight:600}
summary>span:first-child:before{content:'＋ ';color:#008171}details[open] summary>span:first-child:before{content:'－ '}
details[open] summary{background:#e9f3ee}.trace{padding:20px}.mono{font:13px/1.5 monospace}
.good{color:#00725d}.warn{color:#a04016}footer{padding-bottom:55px}
@media(max-width:850px){.bars{grid-template-columns:1fr}.stats,summary{grid-template-columns:1fr 1fr}.bar>span{float:none;display:block}.filters{gap:8px}summary{font-size:14px}header{padding-top:28px}}
@media print{nav,.filters{display:none}body{background:#fff;font-size:10pt}.scroll{overflow:visible}td,th{white-space:normal;font-size:8pt;padding:4px}section,.pair{break-inside:avoid}}
</style></head>
<body><header id="top"><div class="wrap"><div class="kicker">AI CARD STUDIO　 /　 510bb6b　 /　 32 对同稿</div>
<h1>${title}</h1><p><b>${verdict}。</b>${resultLine}</p>
<div class="stats">
${card('修版 Token 降幅',pct(overall.delta.tokens),compareValue(overall,'tokens'))}
${card('请求轮数降幅',pct(overall.delta.rounds),compareValue(overall,'rounds')+' 轮')}
${card('正常提交',fraction(overall,'done'),'M1 → M2-P0')}
${card('综合通过',fraction(overall,'pass'),'新增 '+wins+' 条，回退 '+losses+' 条')}
</div></div></header>
<nav><div class="wrap"><a href="#top">总览</a><a href="#s1">质量</a><a href="#s2">效率</a><a href="#detail">逐稿对照</a><a href="#s4">机制</a><a href="#s6">安全</a><a href="#s7">账目</a><a href="#s9">口径</a><a href="汇总.json">汇总 JSON</a></div></nav>
<main><section><h2>各组修版 Token 总量</h2><div class="bars">${bars}</div></section>
${sections.slice(0,4).map(webSection).join('')}
<section id="detail"><h2>逐稿对照</h2><p>展开任意一行，核对初始指纹、版面填充率、事实子项、预算信号和工具顺序。右侧显示 Token 变化。</p>
<div class="filters">${select('模型',models.map(m=>[m,modelName(m)]))}${select('阅读',modes.map(m=>[m,modeName(m)]))}
${select('初稿',[['固定','固定稿'],['生成','冻结生成稿']])}${select('综合结果',['保持通过','新增通过','回退','均未通过'].map(x=>[x,x]))}
<output aria-live="polite"></output></div>${sorted.map(pairRow).join('')}</section>
${sections.slice(4).map((s,i)=>webSection(s,i+4)).join('')}
<footer><a href="#top">返回开头</a>　<a href="验收报告.md">Markdown 报告</a>　<a href="../M1封板/逐稿对照.html">M1 封板</a></footer>
</main>
<script>
const filters=[...document.querySelectorAll('select')], pairs=[...document.querySelectorAll('.pair')];
function show(){
  let n=0;
  for(const row of pairs){
    const keys=row.dataset.filter.split(' ');
    row.hidden=filters.some((f,i)=>f.value && f.value!==keys[i]);
    if(!row.hidden)n++;
  }
  document.querySelector('output').textContent='显示 '+n+' / '+pairs.length+' 条';
}
filters.forEach(f=>f.addEventListener('change',show));show();
</script></body></html>`;

mkdirSync(out,{recursive:true});
for (const [file,content] of [['汇总.json',JSON.stringify(report,null,2)+'\n'],['验收报告.md',md],['逐稿对照.html',html]])
  writeFileSync(out+'/'+file,content);
console.log(resultLine,verdict);
