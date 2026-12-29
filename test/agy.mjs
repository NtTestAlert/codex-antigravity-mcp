import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2);
const emit = value => console.log(JSON.stringify(value));
appendFileSync(process.env.TEST_LOG, JSON.stringify({ args, cwd: process.cwd(), home: process.env.HOME, user: process.env.USERPROFILE }) + '\n');
if (!args.includes('--no-server')) process.exit(2);
if (args.includes('models')) console.log('test-slug    Test Model');
else if (args.includes('usage')) emit({remaining: 0.7});
else if (args.includes('login')) process.exit(0);
else {
  const prompt = args.find(arg=>arg.startsWith('--print='))?.slice('--print='.length);
  if(prompt==='fallback') console.error('Auto mode is unavailable. Falling back to default mode.');
  if (prompt === 'signed-out') {
    console.error('private login URL. Waiting for \x1b[31mauthentication\x1b[0m (timeout 60s)...');
    await new Promise(resolve=>setTimeout(resolve,30000));
  }
  if (!prompt || !args.includes('stream-json') || args.includes('--continue')) process.exit(3);
  const conversation_id = prompt === 'mismatch' ? randomUUID() : args.find(a=>a.startsWith('--conversation='))?.split('=')[1] ?? randomUUID();
  emit({event:'init', conversation_id, init:{}});
  const step = data => emit({event:'step_update', step_update:{conversation_id,...data}});
  step({step_type:'agent_response',step_index:1,state:'ACTIVE',text_delta:'Hello '});
  step({step_type:'agent_response',step_index:1,state:'DONE',text_delta:'world'});
  step({step_type:'tool',step_index:2,tool_name:'view_file',state:'DONE',tool_info:{output:'private tool output'}});
  if(prompt==='hang') await new Promise(resolve=>setTimeout(resolve,30000));
  if(prompt==='error') {
    console.error('private stderr');
    emit({event:'result',result:{conversation_id,status:'ERROR',error:'invalid model'}});
    process.exitCode = 1;
  } else {
    step({step_type:'agent_response',step_index:3,state:'DONE',text_delta:prompt});
    emit({event:'result',result:{conversation_id,status:'SUCCESS',response:prompt,usage:{input_tokens:4,output_tokens:2}}});
  }
}
