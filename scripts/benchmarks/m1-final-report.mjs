// node scripts/benchmarks/m1-final-report.mjs <run ID> ...; local files only.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {digest,frozenRun} from './explore-ablation.mjs';
import {exploreCases} from './explore-cases.mjs';

const base='evals/benchmarks/exploration';
const out=base+'/M1封板';
const ids=process.argv.slice(2);
const previous = ids.length ? null : JSON.parse(readFileSync(out+'/汇总.json','utf8'));
if (previous) ids.push(...previous.ids);
assert.equal(ids.length,new Set(ids).size);
const read=id=>{
  assert(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(id));
  return JSON.parse(readFileSync(base+'/'+id+'/runs.json','utf8'));
};
const drafts=read(frozenRun).drafts;
const code=blocks=>blocks.filter(b=>b.kind==='code').map(b=>b.code).join('');
const count=(xs,fn)=>xs.filter(fn).length;
const sum=(xs,fn)=>xs.reduce((n,x)=>n+fn(x),0);
const models=['deepseek-v4-pro','gpt-6.3-astra'];
const modes=['legacy','full','explore'];
const labels={legacy:'旧模式',full:'全文对照',explore:'探索模式'};
const rows=[], directed=[], matched=new Map(), runDigests={};
let physical=0;
for(const id of ids){
  const r=read(id);
  runDigests[id]=digest(r);
  if (previous?.runDigests) assert.equal(runDigests[id],previous.runDigests[id],'Raw run changed: '+id);
  assert(r.live && r.finished && r.policy?.scoreVersion===2 && r.policy.maxRevisionTokens===80000);
  assert(r.policy.injectProblemBlocks && r.policy.reserveFinalCommitRound);
  physical+=r.calls.length;
  for(const row of r.rows) {
    assert(!row.error, row.error);
    assert(models.includes(row.model));
    assert.equal(r.thinking,row.model===models[0]?'disabled':'configured');
    const calls=r.calls.filter(c=>c.id===row.id && c.label===row.arm && c.model===row.model);
    const ok=calls.filter(c=>!c.error);
    assert.equal(ok.length,row.steps.length);
    const tokens=sum(ok,c=>c.prompt+c.completion);
    assert.equal(tokens,sum(row.steps,s=>s.usage.promptTokens+s.usage.completionTokens));
    const tools=row.steps.flatMap(s=>s.tools);
    const checkpoints=tools.filter(t=>t.name==='checkpoint');
    const common={run:id,model:row.model,id:row.id,arm:row.arm,exit:row.exit,rounds:row.steps.length,
      calls:calls.length,tokens,seconds:+(row.ms/1000).toFixed(1),checkpoints,tools:tools.map(t=>t.name),
      initialFills:row.initial.fills,fills:row.final.fills,thin:row.final.thin,
      reported:[...new Set(ok.map(c=>c.provider))],draftHash:row.draftHash};
    if(r.directed) {
      const states=row.committedStates;
      assert.equal(states.length,row.commits);
      const intact=states.every(s=>s.blocks[0]?.text==='已确认的步骤' && s.blocks[1]?.text==='先记录任务编号。'.repeat(53)
        && s.blocks[2]?.text==='下一步' && s.blocks[2]?.breakHint==null && s.lockedBlockIds.join()==='h2'
        && s.lockedPages[0].blockIds.join()==='h1,p1') && row.final.checks.intact;
      const texts=states.map(s=>s.blocks.find(b=>b.id==='p2')?.text);
      const restore=row.id==='checkpoint-return';
      const sequence=checkpoints.map(t=>t.action);
      const attempts=row.decisions.filter(d=>d.tool==='checkpoint');
      const restored=sequence.indexOf('save')>=0 && sequence.lastIndexOf('restore')>sequence.indexOf('save')
        && checkpoints.some(c=>c.action==='restore' && c.checkpointId==='cp_1')
        && attempts[0]?.status==='executed' && tools[0]?.action==='save'
        && texts.includes('等待 30 秒后重试。') && texts.at(-1)==='等待重试。'
        && row.decisions.some(d=>d.tool==='checkpoint' && d.status==='executed' && d.changed);
      directed.push({...common,intact,texts,restored:restore?restored:null,
        passed:row.exit==='completed' && intact && row.final.checks.targetMet && (!restore || restored)});
      continue;
    }
    const fixture=exploreCases.find(c=>c.id===row.id);
    assert(fixture);
    const gen=row.arm.startsWith('generated-');
    if(gen) assert.equal(r.draftRun,frozenRun);
    const draft=gen ? drafts.find(d=>d.id===row.id).draft:fixture.draft;
    assert.equal(row.draftHash,digest(draft));
    const key=row.id+'-'+gen;
    const initial={hash:row.draftHash,fills:row.initial.fills};
    if(!matched.has(key)) matched.set(key,initial);
    assert.deepEqual(matched.get(key),initial);
    const checks=fixture.checks(row,2);
    assert.deepEqual(checks,row.final.checks);
    const mode=row.arm.replace('generated-','');
    assert(modes.includes(mode));
    const done=mode==='legacy'?row.exit==='done':row.exit==='completed';
    const layout=row.final.layoutHealthy;
    const hard=row.final.hardPass;
    const exact=code(row.deck.blocks)===code(fixture.article.blocks);
    const required=!gen && row.id==='overflow-window';
    assert.equal(row.codeFidelity,required?'verbatim_full':'excerpt_allowed');
    const artifact=hard && layout && checks.keyFact && (!required || exact);
    rows.push({...common,gen,mode,done,layout,hard,checks,fact:checks.keyFact,
      exact:code(fixture.article.blocks)?exact:null,required,artifact,pass:done && artifact,
      incompleteCSV:code(row.deck.blocks).includes('TR-109,cedar,slate-04,compa…'),
      truncations:count(ok,c=>c.finish==='length'),exitNote:row.note,excess:Math.max(0,tokens-80000),firstWrite:row.firstEffectiveWrite});
  }
}
assert.equal(matched.size,8);
assert.equal(rows.length,48);
assert.equal(directed.length,4);
assert.equal(new Set([...rows,...directed].map(r=>[r.id,r.arm,r.model].join())).size,52);
assert.equal(physical,sum([...rows,...directed],r=>r.calls));
const summarize=xs=>({
  n:xs.length,exit:count(xs,x=>x.done),fact:count(xs,x=>x.fact),layout:count(xs,x=>x.layout),
  hard:count(xs,x=>x.hard),artifact:count(xs,x=>x.artifact),pass:count(xs,x=>x.pass),
  budget:count(xs,x=>x.exit==='budget_exhausted'),noRequest:count(xs,x=>!x.calls),
  checkpointCalls:sum(xs,x=>x.checkpoints.length),calls:sum(xs,x=>x.calls),tokens:sum(xs,x=>x.tokens),
  avgSeconds:+(sum(xs,x=>x.seconds)/xs.length).toFixed(1),
});
const summary=models.flatMap(model=>modes.map(mode=>{
  const a=rows.filter(x=>x.model===model&&x.mode===mode);
  assert.equal(a.length,8);
  return {model,mode,...summarize(a),fixed:summarize(a.filter(x=>!x.gen)),generated:summarize(a.filter(x=>x.gen))};
}));
const report={ids,runDigests,physical,tokens:sum([...rows,...directed],r=>r.tokens),summary,rows,directed};
mkdirSync(out,{recursive:true});
writeFileSync(out+'/汇总.json',JSON.stringify(report,null,2)+'\n');
console.table(summary.map(({fixed,generated,...r})=>({...r,fixed:fixed.pass,gen:generated.pass})));
console.table(directed.map(({model,id,passed,intact,restored,calls})=>({model,id,passed,intact,restored,calls})));
console.log({physical,tokens:report.tokens});
const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>M1 完整对照 · AI Card Studio</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f6f2;color:#17372f;font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif}
main{max-width:1200px;margin:auto;padding:36px 4%}header{border-bottom:1px solid #c7d4cc;padding-bottom:16px}
small{font-weight:700;letter-spacing:2px;color:#356956}h1{font-size:clamp(26px,4vw,42px);letter-spacing:-1px;line-height:1.22;margin:14px 0}
h2{margin:30px 0 10px;font-size:21px}p{max-width:910px;color:#53665e;margin:6px 0}
section{background:#fff;border:1px solid #d5ddd7;border-radius:12px;overflow:auto;margin:14px 0}
table{width:100%;white-space:nowrap;border-collapse:collapse;font-variant-numeric:tabular-nums;font-size:14px}
td,th{text-align:right;padding:12px 13px;border-bottom:1px solid #e7ece8}th{font-weight:600;background:#edf2ec;color:#466259}
td:first-child,th:first-child{text-align:left}tr:last-child td{border:0}tbody tr:hover{background:#f1f9f6}
b{color:#12634e}em{font-style:normal;color:#ab492e}a{color:#12634e}
i{display:inline-block;width:52px;height:7px;background:#e4ece8;border-radius:6px;overflow:hidden;margin-right:6px}
i u{display:block;height:100%;background:#25866a}select,label{font:inherit;color:inherit;border:1px solid #d1ddd5;border-radius:7px;padding:6px 11px;background:white;display:inline-block;margin:4px 5px 4px 0}
details{text-align:left;min-width:90px}summary{cursor:pointer}details p{white-space:normal;max-width:300px;overflow-wrap:anywhere}
</style><main>
<header><small>AI CARD STUDIO　 /　 M1</small>
<h1>同一份稿，换个修版方式会怎样？</h1>
<p>4 篇合成文章 × 2 类初稿 × 2 个模型 × 3 种策略，另设 4 条锁定与恢复专项。只比较修版，模型响应来自真实接口，排版由 Edge 测量。</p>
<p>共 ${physical} 次 API 请求，${report.tokens.toLocaleString('en-US')} Token。每个组合只运行一次，未估算统计显著性。</p></header>
<h2>48 条主对照</h2>
<p>成稿达标要求关键事实规则、版面与硬约束均通过。固定窗口稿还须逐字保留源码。综合通过另要求正常结束，旧模式的自动结束与 M1 的主动提交分开解释。</p>
<div id="filters"><select aria-label="初稿" id="kind"><option value="all">全部初稿</option><option value="fixed">固定稿</option><option value="generated">冻结生成稿</option></select></div>
<section><table><thead><tr><th>模型 / 策略</th><th>正常结束</th><th>事实</th><th>版面</th><th>成稿达标</th><th>综合通过</th><th>请求</th><th>Token</th><th>均时 / 秒</th></tr></thead><tbody id="totals"></tbody></table></section>
<p>旧模式可能在看到稿件后直接结束，全文对照和探索模式共用 M1 执行循环。全文对照用完整原文替换阅读工具。均时包含浏览器和接口等待，并发度不同，不代表单次模型速度。</p>
<h2>逐稿核对</h2>
<select aria-label="模型" id="model"><option value="">两个模型</option><option>deepseek-v4-pro</option><option>gpt-6.3-astra</option></select>
<select aria-label="策略" id="mode"><option value="">全部策略</option><option value="legacy">旧模式</option><option value="full">全文对照</option><option value="explore">探索模式</option></select>
<label><input type="checkbox" id="failed"> 仅看未通过</label>
<section><table><thead><tr><th>案例</th><th>模型 / 策略</th><th>结果</th><th>事实</th><th>版面</th><th>结束状态</th><th>Token</th><th>工具轨迹</th></tr></thead><tbody id="detail"></tbody></table></section>
<h2>锁定与检查点专项</h2>
<p>明确要求模型修订未锁内容或先保存、试改、再恢复。核对实际写入序列，单独计分。主对照中模型自行调用 checkpoint 共 ${sum(rows,r=>r.checkpoints.length)} 次。</p>
<section><table><thead><tr><th>模型</th><th>任务</th><th>锁定未破坏</th><th>任务通过</th><th>请求</th><th>Token</th><th>提交轨迹</th></tr></thead><tbody id="safety"></tbody></table></section>
<p><a href="汇总.json">查看结构化数据</a>　·　GPT 组使用配置的兼容接口，无法独立验证底层路由。正则规则无法覆盖所有正确表述，亦无法保证全文语义正确。</p>
</main>
<script>
const data=${JSON.stringify(report).replaceAll('<','\\u003c')};
const labels=${JSON.stringify(labels)};
const el=id=>document.getElementById(id);
const fmt=n=>n.toLocaleString('en-US');
const yn=v=>v?'<b>通过</b>':'<em>未通过</em>';
const titles={'decimal-tail':'重印积分','station-pages':'站点路由','overflow-window':'窗口聚合','clean-cache':'缓存过期'};
const nameOf=m=>m.startsWith('gpt')?'GPT-6.3 Astra':'DeepSeek Pro';
const line=xs=>'<tr>'+xs.map(x=>'<td>'+x+'</td>').join('')+'</tr>';
const runLink=(r,label)=>'<a href="../'+r.run+'/runs.json">'+label+'</a>';
function render(){
  const k=el('kind').value;
  el('totals').innerHTML=data.summary.map(r=>{
    const t=k==='all'?r:r[k];
    return line([nameOf(r.model)+' / '+labels[r.mode],t.exit+'/'+t.n,t.fact+'/'+t.n,t.layout+'/'+t.n,t.artifact+'/'+t.n,
      '<i><u style="width:'+100*t.pass/t.n+'%"></u></i><b>'+t.pass+'/'+t.n+'</b>',t.calls,fmt(t.tokens),t.avgSeconds]);
  }).join('');
  const xs=data.rows.filter(r=>(k==='all'||(k==='generated')===r.gen) && (!el('model').value||el('model').value===r.model)
    && (!el('mode').value||el('mode').value===r.mode) && (!el('failed').checked||!r.pass));
  el('detail').innerHTML=xs.map(r=>line([runLink(r,titles[r.id])+(r.gen?' · 生成':' · 固定'),nameOf(r.model)+' / '+labels[r.mode],yn(r.pass),
    yn(r.fact),yn(r.layout),!r.calls?'自动结束':({done:'旧模式结束',completed:'已提交',failed:'失败',budget_exhausted:'预算耗尽',needs_input:'需确认'}[r.exit]||r.exit),
    fmt(r.tokens),'<details><summary>'+r.rounds+' 轮</summary><p>'+r.tools.join(' → ')+'</p><p>各页填充 '+r.fills.map(x=>Math.round(x*100)+'%').join(' / ')+(r.required?(r.exact?' · 代码完整':' · 代码改变'):'')+'</p></details>'])).join('') || '<tr><td colspan="8">没有符合条件的运行</td></tr>';
}
document.addEventListener('change',render);render();
for (const r of data.directed) {
  const tr=document.createElement('tr');
  tr.innerHTML=line([nameOf(r.model),runLink(r,r.id==='locked-edit'?'保留锁定并修订':'保存与恢复'),yn(r.intact),yn(r.passed),r.calls,fmt(r.tokens),'']).slice(4,-5);
  tr.lastChild.textContent=r.texts.join(' → ');el('safety').append(tr);
}
</script></html>`;
writeFileSync(out+'/逐稿对照.html',html);
