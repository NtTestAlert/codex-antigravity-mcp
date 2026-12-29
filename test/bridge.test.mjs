import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../',import.meta.url));
async function setup(t) {
  const temp = await fs.mkdtemp(path.join(tmpdir(),'agy-test-'));
  const log = path.join(temp,'calls');
  const main = path.join(temp,'main');
  const home = path.join(temp,'reviews');
  await fs.mkdir(main);
  const clients = new Set();
  t.after(async()=>{
    for (const client of clients) await client.close();
    await fs.rm(temp,{recursive:true,force:true,maxRetries:4});
  });
  async function connect(profile='isolated',ui=false) {
    const client = new Client({name:'test',version:'1'}, {capabilities:ui ? {
      extensions:{'io.modelcontextprotocol/ui':{mimeTypes:['text/html;profile=mcp-app']}}
    } : {}});
    clients.add(client);
    await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist','index.js')],cwd:temp,
      env:{ HOME:main, USERPROFILE:main, AGY_BRIDGE_PROFILE:profile, TEST_LOG:log,
        AGY_BRIDGE_HOME:home, AGY_BRIDGE_PATH:path.join(root,'test','agy.mjs') },stderr:'pipe'}));
    return { client, call:(name,args={})=>client.callTool({name,arguments:args}) };
  }
  return {temp,log,main,home,connect, calls:async()=> (await fs.readFile(log,'utf8')).trim().split('\n').map(s=>JSON.parse(s))};
}

const profileTools = ['agy_ask','agy_start','agy_followup','agy_get_quota','agy_list_models'];
test('CLI exit bounds inherited pipe lifetime and drains late output', {timeout:8000}, async t=>{
  const f=await setup(t);
  const previous = process.env.AGY_BRIDGE_PATH;
  const spawn = childProcess.spawn;
  t.after(()=>{
    if(previous===undefined) delete process.env.AGY_BRIDGE_PATH;
    else process.env.AGY_BRIDGE_PATH=previous;
    childProcess.spawn=spawn;
    syncBuiltinESMExports();
  });
  process.env.AGY_BRIDGE_PATH=path.join(root,'test','agy.mjs');
  const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough()});
  childProcess.spawn=()=>{
    queueMicrotask(()=>{
      child.emit('exit',0);
      child.stdout.write('late result\n');
      // Simulate an inherited descriptor. No close event follows exit.
    });
    return child;
  };
  syncBuiltinESMExports();
  const {execute}=await import('../dist/runner.js');
  const lines=[];
  const result=await execute('main',[],f.temp,new AbortController().signal,line=>lines.push(line));
  assert.equal(result.code,0);
  assert.deepEqual(lines,['late result']);
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
});
test('turbo is per turn, off by default, and independent of execution mode', async t=>{
  const f=await setup(t);
  const {client,call}=await f.connect('isolated',true);
  for(const tool of (await client.listTools()).tools) {
    const promptTool=['agy_ask','agy_followup','agy_start'].includes(tool.name);
    assert.equal(tool.inputSchema.properties?.turbo?.type,promptTool ? 'boolean' : undefined);
  }
  const ask=await call('agy_ask',{cwd:f.temp,prompt:'fallback',mode:'auto'});
  assert.equal(ask.structuredContent.turbo,false);
  assert.match(ask.structuredContent.warnings.join(' '),/auto mode unavailable/);
  const {session_id}=ask.structuredContent;
  const run=await call('agy_start',{session_id,prompt:'turbo',turbo:true});
  assert.equal(run.structuredContent.turbo,true);
  assert.equal((await call('agy_run_status',{run_id:run.structuredContent.run_id,offset:0})).structuredContent.turbo,true);
  assert.equal((await call('agy_wait',{run_id:run.structuredContent.run_id})).structuredContent.turbo,true);
  assert.equal((await call('agy_followup',{session_id,prompt:'normal'})).structuredContent.turbo,false);
  assert.equal((await call('agy_followup',{session_id,prompt:'bad',turbo:'false'})).isError,true);
  const calls=await f.calls();
  assert.deepEqual(calls.map(c=>c.args.includes('--dangerously-skip-permissions')),[false,true,false]);
  assert.ok(calls.every(c=>c.args.includes('--mode=auto')));
});

test('turbo default can be overridden in both directions or locked at startup', async t=>{
  const f=await setup(t);
  const dir=path.join(f.home,'.codex-antigravity-mcp');
  await fs.mkdir(dir,{recursive:true});
  const configure=opts=>fs.writeFile(path.join(dir,'config.json'),JSON.stringify(opts));
  await configure({turbo:true});
  const {call}=await f.connect('isolated',true);
  const ask=await call('agy_ask',{cwd:f.temp,prompt:'default'});
  const {session_id}=ask.structuredContent;
  assert.equal(ask.structuredContent.turbo,true);
  assert.equal((await call('agy_followup',{session_id,prompt:'override',turbo:false})).structuredContent.turbo,false);
  await call('agy_get_quota');
  await call('agy_list_models');
  await configure({allow_turbo_override:false});
  const locked=await f.connect('isolated',true);
  assert.match(locked.client.getInstructions(),/Turbo is fixed to false/);
  for(const tool of (await locked.client.listTools()).tools) {
    assert.equal(tool.inputSchema.properties?.turbo,undefined);
  }
  for(const name of ['agy_ask','agy_followup','agy_start']) {
    const args=name==='agy_ask' ? {cwd:f.temp} : {session_id};
    assert.equal((await locked.call(name,{...args,prompt:'reject',turbo:true})).isError,true);
  }
  assert.equal((await locked.call('agy_followup',{session_id,prompt:'locked'})).structuredContent.turbo,false);
  assert.deepEqual((await f.calls()).map(c=>c.args.includes('--dangerously-skip-permissions')),[true,false,false,false,false]);
});

test('per-call overrides are independent, including interactive follow-ups and profile caches', async t=>{
  const f=await setup(t);
  const {client,call}=await f.connect('isolated',true);
  const tools=(await client.listTools()).tools;
  for(const name of profileTools) {
    const schema=tools.find(tool=>tool.name===name).inputSchema;
    assert.deepEqual(schema.properties.profile.enum,['isolated','main']);
    assert.ok(!schema.required?.includes('profile'));
  }
  const [a,b]=await Promise.all([
    call('agy_ask',{cwd:f.temp,prompt:'main',profile:'main'}),
    call('agy_ask',{cwd:f.temp,prompt:'default'}),
  ]);
  assert.equal(a.structuredContent.profile,'main');
  assert.equal(b.structuredContent.profile,'isolated');
  const {session_id}=a.structuredContent;
  assert.equal((await call('agy_followup',{session_id,prompt:'wrong'})).isError,true);
  const start=await call('agy_start',{session_id,prompt:'follow',profile:'main'});
  const answer=await call('agy_wait',{run_id:start.structuredContent.run_id});
  assert.equal(answer.structuredContent.profile,'main');
  assert.equal(answer.structuredContent.profile_override,'main');
  assert.equal(answer.structuredContent.session_id,session_id);
  assert.equal(answer.isError,false);
  for(const name of ['agy_list_models','agy_get_quota']) {
    const requests=await Promise.all([call(name),call(name,{profile:'main'}),call(name,{profile:'main'})]);
    for (const response of requests) assert.ok(!response.isError);
  }
  const other=await f.connect('main');
  const follow=await other.call('agy_followup',{session_id:b.structuredContent.session_id,prompt:'reverse',profile:'isolated'});
  assert.equal(follow.isError,false);
  const calls=await f.calls();
  for(const [prompt,dir] of [['main',f.main],['default',f.home],['follow',f.main],['reverse',f.home]]) {
    assert.equal(calls.find(c=>c.args.at(-1)==='--print='+prompt).home,dir);
  }
  for(const arg of ['models','usage']) {
    assert.deepEqual(calls.filter(c=>c.args.includes(arg)).map(c=>c.home).sort(),[f.home,f.main].sort());
  }
  assert.equal(calls.length,8);
});

test('locked profile hides the switch and rejects explicit overrides before spawning agy', async t=>{
  const f=await setup(t);
  const dir=path.join(f.home,'.codex-antigravity-mcp');
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,'config.json'),JSON.stringify({allow_profile_override:false}));
  const {client,call}=await f.connect('isolated',true);
  assert.match(client.getInstructions(),/fixed to isolated/);
  const tools=(await client.listTools()).tools;
  for(const name of profileTools) {
    assert.equal(tools.find(tool=>tool.name===name).inputSchema.properties.profile,undefined);
    const args = name==='agy_followup' ? {prompt:'reject',session_id:'f2015d02-651a-4015-854c-c42598832382'}
      : name==='agy_start'||name==='agy_ask' ? {cwd:f.temp,prompt:'reject'} : {};
    const response=await call(name,{...args,profile:'main'});
    assert.equal(response.isError,true,name);
    assert.match(response.content[0].text,/profile/);
  }
  await assert.rejects(fs.stat(f.log),{code:'ENOENT'});
  assert.equal((await call('agy_ask',{cwd:f.temp,prompt:'allowed'})).structuredContent.profile,'isolated');
  assert.equal((await f.calls())[0].home,f.home);
});

test('no startup CLI, isolated home, exact resume after restart, main profile separation', async t=>{
  const f=await setup(t);
  const a=await f.connect();
  assert.ok(!(await a.client.listTools()).tools.some(tool=>tool.name==='agy_start'));
  await assert.rejects(fs.stat(f.log),{code:'ENOENT'});
  const prompt='-c "text"\nΩ & | $';
  const ask=await a.call('agy_ask',{cwd:f.temp,prompt,model:'test-slug',effort:'high',mode:'plan'});
  assert.equal(ask.isError,false,JSON.stringify(ask.content));
  assert.equal(ask.structuredContent.answer,prompt);
  assert.equal(ask.structuredContent.usage.input_tokens,4);
  const {session_id}=ask.structuredContent;
  await a.client.close();
  const b=await f.connect();
  const follow=await b.call('agy_followup',{session_id,prompt:'go'});
  assert.equal(follow.structuredContent.session_id,session_id);
  assert.equal(follow.isError,false);
  const c=await f.connect('main');
  assert.equal((await c.call('agy_followup',{session_id,prompt:'reject'})).isError,true);
  assert.equal((await c.call('agy_ask',{cwd:f.temp,prompt:'new'})).isError,false);
  const calls=await f.calls();
  assert.equal(calls.length,3);
  assert.equal(calls[0].args.at(-1),'--print='+prompt);
  assert.equal(calls[0].home,f.home);
  assert.equal(calls[0].user,f.home);
  assert.equal(calls[2].home,f.main);
  assert.equal(calls[1].cwd,f.temp);
  for(const flag of ['--conversation='+session_id,'--model=test-slug','--effort=high','--mode=plan']) assert.ok(calls[1].args.includes(flag));
  assert.equal((await b.call('agy_followup',{session_id,prompt:'mismatch'})).isError,true);
  const error=await b.call('agy_ask',{cwd:f.temp,prompt:'error'});
  assert.equal(error.isError,true);
  assert.match(error.structuredContent.error,/invalid model/);
  assert.doesNotMatch(JSON.stringify(error),/private stderr/);
  const auth=await b.call('agy_ask',{cwd:f.temp,prompt:'signed-out',timeout_sec:5});
  assert.match(auth.structuredContent.error,/--login/);
  assert.doesNotMatch(JSON.stringify(auth),/private login URL/);
});
test('interactive stream, card resource, final result, cancellation and timeout',async t=>{
  const f=await setup(t);
  const {client,call}=await f.connect('isolated',true);
  const uri=(await client.listResources()).resources[0].uri;
  const tools=(await client.listTools()).tools;
  for (const name of ['agy_ask','agy_start','agy_followup']) {
    const meta=tools.find(t=>t.name===name)._meta;
    assert.equal(meta.ui.resourceUri,uri);
    assert.equal(meta['openai/ui'].preferredModelDisplayMode,'inline');
  }
  const html=(await client.readResource({uri})).contents[0].text;
  new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
  assert.match(html,/agy_run_status/);
  assert.doesNotMatch(html,/claude/i);
  const start=await call('agy_start',{prompt:'one',cwd:f.temp});
  const {run_id}=start.structuredContent;
  const answer=await call('agy_wait',{run_id});
  assert.equal(answer.structuredContent.answer,'one');
  const result=(await call('agy_run_status',{run_id,offset:0})).structuredContent;
  assert.equal(result.status,'completed');
  assert.equal(result.segments[1].actions[0].kind,'read');
  assert.equal(result.text,'Hello world\none');
  assert.doesNotMatch(JSON.stringify(result),/private tool output/);
  const hang=(await call('agy_start',{session_id:answer.structuredContent.session_id,prompt:'hang'})).structuredContent;
  let live;
  for(let i=0;i<100;i++){
    live=(await call('agy_run_status',{run_id:hang.run_id,offset:0})).structuredContent;
    if(live.text) break;
    await delay(50);
  }
  assert.equal(live.text,'Hello world');
  const progress=[];
  const wait=client.callTool({name:'agy_wait',arguments:{run_id:hang.run_id}},undefined,{onprogress:p=>progress.push(p)});
  for(let i=0;i<60&&!progress.length;i++) await delay(50);
  await call('agy_cancel',{run_id:hang.run_id});
  assert.match((await wait).structuredContent.error,/cancelled/i);
  assert.ok(progress[0]?.progress>0);
  assert.equal((await call('agy_run_status',{run_id:hang.run_id,offset:0})).structuredContent.status,'cancelled');
  const failed=(await call('agy_start',{cwd:f.temp,prompt:'error'})).structuredContent;
  assert.equal((await call('agy_wait',{run_id:failed.run_id})).isError,true);
  await call('agy_cancel',{run_id:failed.run_id});
  assert.equal((await call('agy_run_status',{run_id:failed.run_id,offset:0})).structuredContent.status,'failed');
  assert.match((await call('agy_ask',{cwd:f.temp,prompt:'hang',timeout_sec:1})).structuredContent.error,/timed out/i);
});
test('model and quota queries are on demand and cached',async t=>{
  const f=await setup(t);
  const {call}=await f.connect();
  for(const name of ['agy_list_models','agy_get_quota']){
    const first=await call(name);
    assert.ok(!first.isError);
    assert.deepEqual((await call(name)).content,first.content);
  }
  assert.equal((await f.calls()).length,2);
  assert.ok((await f.calls()).every(c=>c.cwd===f.home));
});
