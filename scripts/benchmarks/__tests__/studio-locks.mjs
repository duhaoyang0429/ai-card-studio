// Run after pnpm build. Real production UI and Edge, isolated in-memory HTTP fixtures.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const shared = createRequire(new URL('../../../apps/server/package.json', import.meta.url))('@rcs/shared');
const browser = process.env.BENCH_CHROME ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
assert(existsSync(browser));
const dist = resolve('apps/web/dist');
const html = readFileSync(join(dist,'index.html'),'utf8');
const blocks = [
  {id:'h1',kind:'h2',text:'第一节'}, {id:'p1',kind:'p',text:'一段说明文字。'.repeat(53)},
  {id:'h2',kind:'h2',text:'第二节'}, {id:'p2',kind:'p',text:'下一步。'},
];
let deck = {id:'d',articleId:'a',version:1,settings:shared.defaultDeckSettings(),cover:shared.defaultCover('锁定验收'),
  contentType:'opinion',blocks,disabledBlockIds:[],lockedPages:[],lockedBlockIds:[],overlays:[],status:'ready'};
const article = {id:'a',title:'锁定验收',blocks,images:[],markdown:'下一步。'};
const saves = [];
const calls = [];
const bad = [];
const actions = [
  ['revise_blocks',{patches:[{op:'setBreak',blockId:'h2',hint:'join'}]}],
  ['revise_blocks',{patches:[{op:'replace',blockId:'p2',block:{text:'禁止修改'}}]}],
  ['checkpoint',{action:'save'}],
  ['revise_blocks',{patches:[{op:'replace',blockId:'h2',block:{text:'试改标题'}}]}],
  ['checkpoint',{action:'restore',checkpointId:'cp_1'}],
  ['finish',{summary:'已恢复初始内容'}],
];
async function exercise() {
  const wait = async (test,label) => {
    for(let i=0;i<240;i++) {
      const el = test();
      if(el && !el.disabled) return el;
      await new Promise(r=>setTimeout(r,50));
    }
    throw Error(label+' / '+document.body.innerText.slice(0,350));
  };
  const find = name => [...document.querySelectorAll('button')].find(b=>b.textContent.trim()===name);
  const click = async name => (await wait(()=>find(name),name)).click();
  const get = selector => document.querySelector(selector);
  const saved = () => wait(()=>get('.save-status')?.textContent.includes('已保存'),'save');
  try {
    (await wait(()=>get('#rail-1'),'first page')).click();
    if(!sessionStorage.getItem('reload')) {
      await click('锁定本页');
      await wait(()=>find('解锁本页'),'lock page');
      get('[title^="撤销"]').click();
      await wait(()=>find('锁定本页'),'undo');
      get('[title^="重做"]').click();
      await wait(()=>find('解锁本页'),'redo');
      (await wait(()=>get('#rail-2'),'page 2')).click();
      (await wait(()=>get('.blk-list li:last-child button')?.textContent.includes('下一步') && get('.blk-list li:last-child button'),'select p2')).click();
      await click('锁定此块');
      await wait(()=>find('解锁此块'),'lock block');
      await saved();
      sessionStorage.setItem('reload','1');
      location.reload();
      return;
    }
    await wait(()=>find('解锁本页'),'persisted page');
    if(!get('.ai-locks').textContent.includes('1 页 · 1 块')) throw Error('missing persisted locks');
    await click('保护修版');
    await click('开始修版');
    await wait(()=>get('.st-status.is-done'),'finish protected run');
    await saved();
    await click('解锁本页');
    await wait(()=>find('锁定本页'),'page unlocked');
    get('#rail-2').click();
    (await wait(()=>get('.blk-list li:last-child button')?.textContent.includes('下一步') && get('.blk-list li:last-child button'),'select locked p2')).click();
    await click('解锁此块');
    await wait(()=>find('重新生成'),'return to default');
    await saved();
    if(get('input[aria-label="探索修版"]').checked) throw Error('mode preference changed');
    await fetch('/result',{method:'POST',body:JSON.stringify({ok:true})});
  } catch(e) {
    await fetch('/result',{method:'POST',body:JSON.stringify({error:String(e)})});
  }
}

const {promise,resolve:finish,reject:fail} = Promise.withResolvers();
const server = createServer(async (req,res)=>{
  const url=req.url;
  const reply=(value,mime='application/json')=>{
    res.writeHead(200,{'content-type':mime,'Cache-Control':'no-store'});
    res.end(mime==='application/json'?JSON.stringify({code:0,data:value}):value);
  };
  try {
    if(url==='/decks/d') return reply(html.replace('<head>', '<head><script>localStorage.setItem("rcs.token","offline");localStorage.setItem("rcs.agentMode","legacy")</script>')
      .replace('</body>','<script>('+exercise.toString()+')()</script></body>'),'text/html; charset=utf-8');
    if(/^\/assets\/[\w.-]+$/.test(url)) return reply(readFileSync(join(dist,'assets',basename(url))),
      url.endsWith('.js')?'text/javascript':url.endsWith('.css')?'text/css':'application/octet-stream');
    const parts=[];
    for await(const bytes of req) parts.push(bytes);
    const body=parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {};
    if(url==='/result'){reply({});finish(body);return;}
    if(url==='/api/auth/me') return reply({id:'u',username:'local',role:'user'});
    if(url==='/api/articles/a') return reply(article);
    if(url==='/api/decks/d/sync') return reply({externalRevision:null,deckVersion:deck.version});
    if(url==='/api/decks/d/layout') return reply({ok:true});
    if(url==='/api/decks/d'){
      if(req.method==='PATCH'){
        assert.equal(body.expectedVersion,deck.version);
        saves.push(body);
        deck={...deck,...body,version:deck.version+1};
      }
      return reply(deck);
    }
    if(url==='/api/agent/decks/d/step'){
      assert.equal(body.mode,'explore');
      const i=calls.length;
      const [name,args]=actions[i];
      const result=body.messages.at(-2);
      calls.push(i ? JSON.parse(result.content) : null);
      return reply({message:{role:'assistant',toolCalls:[{id:'tool'+i,name,args}]},finishReason:'tool_calls'});
    }
    if(url.startsWith('/api/')) bad.push(url);
    res.writeHead(404).end();
  } catch(error) {res.writeHead(500).end();fail(error);}
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const profile=mkdtempSync(join(tmpdir(),'studio-locks-'));
const child=spawn(browser,['--headless=new','--window-size=1440,980','--disable-gpu','--disable-background-networking',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--no-first-run','--disable-extensions','--disable-sync',
  '--user-data-dir='+profile,'http://127.0.0.1:'+server.address().port+'/decks/d'],{windowsHide:true,stdio:'ignore'});
const timer=setTimeout(()=>fail(Error('Timeout, calls '+calls.length+' '+bad.join())),45000);
try {
  const result=await promise;
  assert(result.ok,result.error);
  assert.deepEqual(bad,[]);
  assert.deepEqual(saves[0].lockedBlockIds,['p2']);
  assert.deepEqual(saves[0].lockedPages[0].blockIds,['h1','p1']);
  assert.equal(saves[0].lockedPages[0].metricsKey,shared.metricsKeyOfSettings(deck.settings));
  console.log('PASS Edge UI page/block locks, undo/redo, autosave and reload');
  assert.equal(calls[1].code,'LOCKED_PAGE_VIOLATION');
  assert.equal(calls[2].code,'LOCKED_CONTENT_VIOLATION');
  assert.equal(calls[3].checkpointId,'cp_1');
  assert.equal(calls[4].applied,1);
  assert.equal(calls[5].action,'restore');
  assert.equal(calls[5].canvasVersion,2);
  assert.deepEqual(deck.blocks,blocks);
  console.log('PASS Edge UI protected exploration, blocked join and overwrite, checkpoint rollback, finish');
  assert.deepEqual(deck.lockedPages,[]);
  assert.deepEqual(deck.lockedBlockIds,[]);
  console.log('PASS Edge UI unlock, versioned saves and original preference preserved');
} finally {
  clearTimeout(timer);
  child.kill();
  server.close();
  server.closeAllConnections();
  if(dirname(resolve(profile))===resolve(tmpdir()) && basename(profile).startsWith('studio-locks-'))
    rmSync(profile,{recursive:true,force:true,maxRetries:5,retryDelay:250});
}
