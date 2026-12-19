// Offline only. Arguments are run folders, in the order shown in the experiment notes.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { exploreCases } from './explore-cases.mjs';

const dirs = process.argv.slice(2);
const names = ['先导测试', '关闭思考', '项目默认', '开启思考', '开启思考', '项目默认'];
assert(dirs.length === names.length);
const runs = dirs.map(dir => JSON.parse(readFileSync(join(dir, 'runs.json'), 'utf8')));
const output = 'evals/benchmarks/exploration/';
const cases = Object.fromEntries(exploreCases.map(c => [c.id, c]));
const sum = (xs, f) => xs.reduce((n, x) => n + (f(x) ?? 0), 0);
const billing = runs.map((run,i) => ({
  name:names[i], folder:dirs[i].split('/').at(-1), rows:run.rows.length,
  calls:run.calls.length, input:sum(run.calls,c => c.prompt), output:sum(run.calls,c => c.completion),
  truncated:run.calls.filter(c => c.finish === 'length').length, errors:run.calls.filter(c => c.error).length,
  unknown:run.calls.filter(c => c.prompt == null).length,
}));
const sameInput = new Map();
const drafts = new Map(runs.flatMap(r => r.drafts.map(d => [d.hash,d.draft])));
const text = blocks => blocks.map(b => [b.label,b.text,b.code,...(b.items??[]),
  ...(b.entries??[]).map(e => [e.title,e.label,e.value,e.text].filter(Boolean).join(' ')),
  ...(b.rows??[]).map(row => row.join(' | '))].filter(Boolean).join('\n')).join('\n\n');
const strip = code => code.replaceAll('\r','').split('\n').filter(s=>s.trim()).join('\n');
const records = runs.flatMap((run,i) => run.rows.map(row => {
  const c = cases[row.id];
  const generated = row.arm.startsWith('generated-');
  const label = row.arm.replace('generated-', '');
  const calls = run.calls.filter(a => a.model === row.model && a.id === row.id && a.label === row.arm);
  const draft = generated ? drafts.get(row.draftHash) : c.draft;
  if (row.deck && (!generated || run.draftRun)) {
    const k = (generated ? 'generated-' : '') + row.id;
    if (!sameInput.has(k)) sameInput.set(k, row.draftHash);
    assert.equal(row.draftHash,sameInput.get(k));
  }
  const factual = row.final?.checks.keyFact;
  const healthy = row.final?.layoutHealthy;
  const finished = row.exit === 'completed' || (row.exit === 'done' && calls.at(-1)?.finish !== 'length');
  const code = row.deck?.blocks.filter(b => b.kind === 'code').map(b => b.code).join('\n') ?? '';
  const codeSource = c.article.blocks.filter(b => b.kind === 'code').map(b => b.code).join('\n');
  const mustKeepCode = !generated && row.id === 'overflow-window';
  const sameCode = mustKeepCode ? !!code && strip(codeSource) === strip(code) : null;
  const eligible = !generated && finished && healthy && factual && sameCode !== false;
  const tools = row.steps.map((s,n) => (n+1) + '  ' + (s.tools.map(t => t.name + (t.page != null ? '(' + t.page + ')' : '')).join(' + ') || '未返回工具') +
    (s.finishReason === 'length' ? ' · 已截断' : ''));
  return {
    batch:names[i], run:i+1, generated, arm:label, model:row.model, id:row.id, title:c.title, goal:c.goal,
    exit:row.exit ?? 'error', error:row.error, note:row.note, summary:row.summary, tools,
    reads:row.observations.map(o => o.ok && o.unit ? o.unit + ' ['+o.offset+','+(o.offset+o.length)+')' : o.name+(o.ok?'':' 失败')),
    n:calls.length, tokens:sum(calls,a=>(a.prompt??0)+(a.completion??0)), ms:row.ms, clipped:calls.filter(a=>a.finish==='length').length,
    fact:factual, checks:row.final?.checks, healthy, hard:row.final?.hardPass, sameCode, eligible, finished,
    initial:row.initial?.fills, final:row.final?.fills, before:draft && text(draft.blocks), after:row.deck && text(row.deck.blocks),
  };
}));
const audit = { billing,records };
const html = readFileSync(new URL('./explore-report.html',import.meta.url),'utf8');
const data = JSON.stringify({ ...audit, sources:Object.fromEntries(exploreCases.map(c=>[c.id,c.article.markdown])) }).replaceAll('<','\\u003c');
writeFileSync(output + '探索修版实测.html', html.replace('/*BENCH_DATA*/null', () => data));
console.table(billing);
const groups = new Map();
for (const row of records) {
  const key = [row.batch, row.generated?'生成':'固定', row.arm, row.model.replace('deepseek-','')].join(' ');
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(row);
}
const stats = [...groups].map(([group, rows])=>({
  group, n:rows.length, completed:sum(rows,r=>+r.finished), hard:sum(rows,r=>Number(!!r.hard)),
  layout:sum(rows,r=>Number(!!r.healthy)), rule:sum(rows,r=>Number(!!r.fact)), strict:rows[0].generated?null:sum(rows,r=>Number(!!r.eligible)),
  calls:sum(rows,r=>r.n), tokens:sum(rows,r=>r.tokens), ms:sum(rows,r=>r.ms)
}));
console.table(stats);
writeFileSync(output + '分组统计.json',JSON.stringify({billing,stats},null,2)+'\n');
