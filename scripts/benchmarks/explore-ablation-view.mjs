// Offline, printable companion to ablation.json. No remote assets or script.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { exploreCases } from './explore-cases.mjs';
import { readingModes } from './explore-ablation.mjs';

const id = process.argv[2];
assert(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(id));
const dir = 'evals/benchmarks/exploration/' + id + '/';
const load = name => JSON.parse(readFileSync(dir + name + '.json', 'utf8'));
const run = load('runs'), { billing, detail, total } = load('ablation');
assert(run.finished && detail.length === 32 && run.rows.length === 32);
const esc = str => String(str).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const num = n => n.toLocaleString('en-US');
const names = { A:'完整策略', B:'关闭问题块注入', C:'取消提交轮预留', D:'恢复合计预算' };
const titles = { 'decimal-tail':'夜间重印', 'station-pages':'站点路由', 'overflow-window':'窗口聚合', 'clean-cache':'缓存边界' };
const badge = (ok, good, bad) => `<span class="${ok ? 'yes' : 'no'}">${ok ? good : bad}</span>`;
const labels = { read_source:'读原文', outline_source:'看目录', inspect_deck:'查稿', measure_layout:'测量',
  revise_blocks:'改正文', revise_cover:'改封面', adjust_settings:'调设置', split_code:'切代码', finish:'提交' };
const article = (c, arm, order) => {
  const records = detail.filter(d => d.id === c.id && d.arm === arm);
  const link = c.id + '-' + arm;
  const mode = arm === readingModes[0] ? '按需阅读' : '全文注入';
  const a = records.find(d => d.condition === 'A');
  const rows = Object.keys(names).map(key => {
    const d = records.find(x => x.condition === key), r = run.rows[detail.indexOf(d)];
    assert(r.id === c.id && r.arm === arm && r.condition === key);
    const turns = r.steps.map((s, i) => {
      const write = r.decisions.some(x => x.round === i + 1 && x.changed);
      const end = d.done && i === r.steps.length - 1;
      const tools = s.tools.map(t => labels[t.name] ?? esc(t.name)).join(' · ') || '无工具';
      const box = `<b class="step ${end ? 'finish' : write ? 'edit' : ''} ${s.reusedFrom ? 'reuse' : ''}" title="第 ${i+1} 轮 · ${tools}">${i+1}</b>`;
      const info = `<li><strong>${tools}</strong><span>${s.reusedFrom ? '复用 ' + s.reusedFrom : '独立请求'}${s.stepPhase === 'commit_only' ? ' · 提交轮' : ''}</span>
        <span>请求前余额 ${s.remaining === null ? '未显示' : num(s.remaining)}</span>
        <span>本轮 ${num(s.usage.promptTokens + s.usage.completionTokens)} Token</span></li>`;
      return { box, info };
    });
    const status = d.done ? '已提交' : d.exit === 'budget_exhausted' ?
      (r.note.includes('轮数') ? '轮数耗尽' : '用量中止') : '未提交';
    const snippet = d.code ? `<p>代码共 ${d.code.lines} 个非空行，原文 ${d.code.sourceLines} 行。
      ${d.code.full ? '逐字拼接与原文一致。' : d.code.nonblankMatch ? '逐行内容一致，存在空行或拼接差异。' : '未逐行覆盖原文。'}
      ${d.code.incompleteCSV ? '<strong class="no">CSV 仍在 TR-109 行中途截断。</strong>' : ''}</p>` : '';
    return `<details><summary><span><b class="key">${key}</b> ${names[key]}</span>
      <span class="steps">${turns.map(t => t.box).join('')}</span>
      <span class="badges">${badge(d.done,status,status)}${badge(d.layout,'版面达标','版面未达标')}${badge(d.fact,'事实命中','事实未命中')}</span>
      <span class="tokens">${num(d.tokens)}</span></summary>
      <div class="body"><p><strong>${esc(d.note)}</strong>　查稿 ${d.inspections} 次，实际修改 ${d.edits} 次。正文填充率 ${d.thin.length ? '（含偏空页）' : ''}
      ${d && r.final.fills.map(f => (100 * f).toFixed(1) + '%').join(' / ')}。</p>
      ${snippet}${r.summary ? '<p>模型提交摘要　' + esc(r.summary) + '</p>' : ''}
      <ol>${turns.map(t => t.info).join('')}</ol></div></details>`;
  }).join('');
  return `<article id="${link}" class="m${readingModes.indexOf(arm)}"><h2><small>0${order}</small> ${titles[c.id]} <em>${mode}</em></h2>
    <p>${esc(c.goal)}　${a.steps < 9 ? 'A 与 C 在开关生效前已结束。' : 'A 与 C 从第 9 轮起分别请求。'}</p>${rows}</article>`;
};
const cards = exploreCases.flatMap((c, i) => readingModes.map((mode,j) => article(c, mode, 2*i+j+1)));
const table = Object.entries(total).map(([key,t]) => `<tr><th>${key}　${names[key]}</th>
  <td>${t.done}/8</td><td>${t.layout}/8</td><td>${t.fact}/8</td><td>${t.combined}/8</td>
  <td>${t.first ?? '—'}</td><td>${t.inspections}</td><td>${num(t.tokens)}</td></tr>`).join('');
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>AI Card Studio · P0 逐稿对照</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f5f2;color:#182d38;font:15px/1.68 "Segoe UI","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1120px;margin:auto;padding:40px 24px 80px}header{border-top:4px solid #115c56;padding-top:18px}h1,h2,p{margin:0 0 12px}h1{font-size:clamp(26px,4vw,38px);letter-spacing:-1px}
small{color:#15645c;font-weight:700;letter-spacing:1.6px}h2{font-size:21px}h2 small{font-size:15px;margin-right:8px}p{color:#4c6269}
article,.scroll{background:white;border:1px solid #dbe2de;border-radius:10px;margin:16px 0;overflow:auto}article{padding:20px 24px;break-inside:avoid}table{width:100%;border-collapse:collapse;white-space:nowrap}
th,td{text-align:right;padding:13px;border-bottom:1px solid #e3ebe7}th:first-child{text-align:left}thead,tbody tr:first-child{background:#e5f0ec}thead{font-size:13px;color:#45615f}
nav{margin:36px 0 15px;border-top:1px solid #c3cec9;padding-top:22px}em,.yes,.no{display:inline-block;font-style:normal;font-size:13px;padding:1px 6px;border-radius:4px;background:#edf1f5;color:#345062}
em{vertical-align:middle;font-weight:500}.yes{background:#e2f3ed;color:#135c4a}.no{background:#ffedda;color:#8e3b0e}
summary{list-style:none;display:grid;grid-template-columns:190px minmax(260px,1fr) 275px 78px 14px;gap:9px;align-items:center;cursor:pointer;padding:13px 0;border-top:1px solid #e3ebe7}
summary::-webkit-details-marker{display:none}summary:after{content:'＋'}details[open] summary:after{content:'－'}summary:hover{background:#f6f9f8}.tokens{text-align:right;font-weight:bold}
.steps,.badges{display:flex;gap:4px;flex-wrap:wrap}.step,.key{display:inline-grid;place-items:center;width:23px;height:24px;font:600 13px/1 "Segoe UI",sans-serif;background:#ebeff2;color:#435865;border-radius:4px}
.key{background:#233e4c;color:white}.edit{background:#d8e6ff;color:#174e9b}.finish{background:#137663;color:white}.reuse{border-bottom:3px dotted currentColor}
.body{padding:14px 16px;background:#f6f9f8;font-size:14px}ol{padding-left:0;counter-reset:turn}li{display:grid;grid-template-columns:24px 1fr 150px 165px 145px;gap:6px;border-top:1px solid #dde5e1;padding:6px 0}
li:before{counter-increment:turn;content:counter(turn);color:#537275}li span{color:#4c6269}label{margin-right:16px;cursor:pointer}input{accent-color:#137663}
#on:checked~.m1,#alltext:checked~.m0{display:none}footer{margin-top:28px;font-size:14px;color:#56696e}
@media(max-width:1000px){summary{grid-template-columns:1fr auto}summary:after{display:none}.steps{grid-row:2;grid-column:1/-1}.badges{grid-row:3;grid-column:1/-1}li{grid-template-columns:20px 1fr}li span{grid-column:2}article{padding:14px}main{padding:22px 12px}.step{width:21px}}
@media print{main{padding:0}body{background:white}input,label{display:none}article{display:block!important}*{print-color-adjust:exact}}
</style><main><header><small>AI CARD STUDIO　/　P0　·　${esc(run.started.slice(0,10))}</small>
<h1>同一份初稿，关掉一个开关会怎样？</h1>
<p>4 篇合成文章 × 2 种阅读方式 × 4 组策略。兼容接口报告 ${esc(billing.providers.join(' / '))}，在真实浏览器里测量卡片。每组分母为 8，同一篇文章的两种读法相关。</p></header>
<div class="scroll"><table><thead><tr><th>策略</th><th>正常提交</th><th>版面达标</th><th>事实命中</th><th>三项通过</th><th>首次写入中位轮</th><th>查稿次数</th><th>修版 Token</th></tr></thead><tbody>${table}</tbody></table></div>
<p>事实命中按锁定的 v2 规则计算，可能漏判。每组按完整轨迹计量。${billing.reused} 轮共用回复只计费一次，实际发出 ${billing.requests} 次请求，接口报告 ${num(billing.prompt + billing.completion)} Token。${billing.abortedRequests > 0 ? `另有 ${billing.abortedRequests} 次中断后需重试的请求，接口报告输入与输出合计 ${num(billing.abortedPrompt + billing.abortedCompletion)} Token。` : ''}</p>
<nav><h2>逐轮核对</h2><p>展开任一行查看工具调用、每轮剩余额度与成稿摘要。行末数字为修版 Token。</p>
<p><b class="step">1</b> 未写入　<b class="step edit">2</b> 有效写入　<b class="step finish">3</b> 通过提交　<b class="step reuse">4</b> 点线表示共用另一组回复</p></nav>
<input type="radio" name="mode" id="both" checked><label for="both">全部</label>
<input type="radio" name="mode" id="on"><label for="on">按需阅读</label>
<input type="radio" name="mode" id="alltext"><label for="alltext">全文注入</label>
${cards.join('')}<footer>提交轮预留包含第 9 轮提醒与第 10 轮限制。合计预算将冻结初稿用量计入 80,000 Token 阈值。阈值在请求前检查，末次请求可超出。模型提交摘要仅供核对。代码相对原文的完整性单列。</footer></main></html>`;
writeFileSync(dir + '逐稿对照.html', html);
console.log('Generated', cards.length, 'matched cases');
