// Smoke-test the actual standalone skill artifact over stdio with a loopback test API.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';

const req = createRequire(new URL('../../../apps/mcp/package.json', import.meta.url));
const { Client } = req('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = req('@modelcontextprotocol/sdk/client/stdio.js');
const posts = [];
const server = createServer(async (request,response) => {
  const buffers = [];
  for await (const chunk of request) buffers.push(chunk);
  const send = (data,status=200) => {
    response.writeHead(status,{'content-type':'application/json'});
    response.end(JSON.stringify({code:status===200?0:status,data,message:''}));
  };
  if (request.url === '/auth/login') return send({token:'offline'});
  if (request.url === '/decks/d') return send({version:15,settings:{},blocks:[],disabledBlockIds:[]});
  if (request.method === 'POST') {
    posts.push([request.url, JSON.parse(Buffer.concat(buffers).toString()).expectedVersion]);
    return send({code:'DECK_VERSION_CONFLICT',expectedVersion:15,currentVersion:16},409);
  }
  send(null,404);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const client = new Client({name:'offline-test',version:'1'});
try {
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:[resolve('.cursor/skills/rednote-studio/scripts/rednote-studio-mcp.mjs')],
    env:{RCS_API_URL:'http://127.0.0.1:'+server.address().port,RCS_USERNAME:'test',RCS_PASSWORD:'test'}}));
  const {tools} = await client.listTools();
  const get = await client.callTool({name:'get_deck',arguments:{deckId:'d'}});
  const expectedVersion = JSON.parse(get.content[0].text).deckVersion;
  assert.equal(expectedVersion,15);
  const blocks = [{kind:'p',text:'example'}];
  for(const [name,args] of [
    ['submit_draft',{draft:{blocks}}],['supplement_chapters',{blocks}],
    ['revise_blocks',{patches:[{op:'remove',blockId:'p'}]}],
  ]){
    const tool = tools.find(t=>t.name===name);
    assert(tool.inputSchema.required.includes('expectedVersion'));
    const result=await client.callTool({name,arguments:{deckId:'d',expectedVersion,...args}});
    assert.equal(result.isError,true);
    assert.match(result.content[0].text,/409.*15.*16.*get_deck/);
  }
  assert.deepEqual(posts,['import','supplement','revise'].map(p=>['/agent/decks/d/'+p,15]));
  console.log('PASS MCP bundle stdio, read v15, three expectedVersion writes, 409 retry guidance without replay');
} finally {
  await client.close();
  server.close();
  server.closeAllConnections();
}
