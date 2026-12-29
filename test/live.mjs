import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import { executable, profileEnv, home, mainHome, isolated, prepareProfile } from '../dist/profile.js';

if (!isolated) throw new Error('Use an isolated test profile.');
await prepareProfile();
const file = await executable();
const run = (env,args) => spawnSync(file,['--no-server', ...args], {env, cwd:home, encoding:'utf8', windowsHide:true, timeout:15000});
if (run(profileEnv(),['login','--status']).status !== 0) throw new Error('Sign in before running the live test.');
const client = new Client({name:'agy-smoke',version:'1'});
const transport = new StdioClientTransport({command:process.execPath, args:[fileURLToPath(new URL('../dist/index.js',import.meta.url))],
  env:{...process.env, AGY_BRIDGE_HOME:home, AGY_BRIDGE_PATH:file},cwd:home,stderr:'pipe'});
try {
  await client.connect(transport);
  const call = async (name,args) => {
    const r=await client.callTool({name,arguments:{...args,timeout_sec:60}},undefined,{timeout:75000});
    if (r.isError) throw new Error(r.structuredContent?.error ?? 'MCP call failed');
    return r.structuredContent;
  };
  const ask=await call('agy_ask',{cwd:home,prompt:'--test-prompt\nReply with just the word cobalt. Do not use any tools.'});
  assert.equal(ask.answer.trim().toLowerCase(),'cobalt');
  assert.ok(ask.session_id);
  const follow=await call('agy_followup',{session_id:ask.session_id,prompt:'Repeat just the word you replied with previously. Do not use any tools.'});
  assert.equal(follow.session_id,ask.session_id);
  assert.equal(follow.answer.trim().toLowerCase(),'cobalt');
  if (process.platform === 'win32') {
    const db = dir => join(dir,'.gemini','antigravity-cli','conversations',ask.session_id+'.db');
    await fs.access(db(home));
    await assert.rejects(fs.access(db(mainHome)),{code:'ENOENT'});
  }
  console.log('Ask, follow-up and session checks passed.');
} finally { await client.close(); }
