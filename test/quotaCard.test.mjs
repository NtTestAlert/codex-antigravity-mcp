import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { makeRoom } from '../dist/interactive.js';
import { SharedRequest } from '../dist/sharedRequest.js';
import { cardHtml } from '../dist/inlineCard.js';

function harness(host = {}) {
  const sent = [], listeners = new Map(), timers = new Map();
  let timerId = 0, disconnected = false;
  const elements = Object.fromEntries(['card', 'prompt', 'prompt-toggle', 'output', 'details', 'json', 'status', 'quota', 'run-info', 'cancel'].map(id => {
    const handlers = new Map();
    return [id, { textContent: '', children: [], open: id === 'card', hidden: false, scrollHeight: 100, clientHeight: 100, scrollTop: 0,
      classList: { toggle() {} }, addEventListener: (name, fn) => handlers.set(name, fn),
      appendChild: node => { elements[id].children.push(node); elements[id].textContent += node.textContent; }, trigger: name => handlers.get(name)?.() }];
  }));
  const parent = { postMessage: message => sent.push(message) };
  const window = { parent, openai: host.openai, addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: name => listeners.delete(name) };
  const script = cardHtml.match(/<script>([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script, { window,
    document: { getElementById: id => elements[id], createTextNode: text => ({ textContent: text }), createElement: () => ({ textContent: '', className: '' }),
      body: { getBoundingClientRect: () => ({ height: 300 }) }, documentElement: { clientWidth: 400, style: {} } },
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => timers.delete(id),
    ResizeObserver: class { observe() {} disconnect() { disconnected = true; } },
  });
  const receive = (message, source = parent) => listeners.get('message')?.({ source, data: { jsonrpc: '2.0', ...message } });
  return { sent, elements, receive,
    initialize: () => receive({ id: sent[0].id, result: { protocolVersion: '2026-01-26',
      hostContext: host.context ?? {}, hostCapabilities: host.capabilities ?? {} } }),
    tick(ms) { const entry = [...timers].find(([, v]) => v.ms === ms); if (entry) { timers.delete(entry[0]); entry[1].fn(); } },
    disconnected: () => disconnected,
  };
}

test('run ID alone starts polling, retries a lost reply and an error, and ignores stale replies', () => {
  const h = harness({ capabilities: { serverTools: {} } });
  h.initialize();
  h.receive({ method: 'ui/notifications/tool-result', params: { structuredContent: { run_id:'r', status:'working' } } });
  const polls = () => h.sent.filter(m => m.params?.name === 'agy_run_status');
  h.tick(700);
  assert.equal(polls().length, 1);
  h.tick(5000); h.tick(700);
  assert.equal(polls().length, 2);
  h.receive({ id:polls()[0].id, result:{ structuredContent:{available:false} } });
  h.receive({ id:polls()[1].id, error:{code:-32603} });
  h.tick(1400);
  assert.equal(polls().length, 3);
  h.receive({ id:polls()[2].id, result:{ structuredContent:{available:true,status:'completed',result:{answer:'recovered',session_id:'s',profile_override:'main'}} } });
  assert.equal(quotaCalls(h)[0].params.arguments.profile,'main');
  assert.equal(h.elements.output.textContent,'recovered');
  assert.equal(h.elements.cancel.hidden,true);
});

test('expired runs stop polling and hide cancellation', () => {
  const h = harness({ capabilities: { serverTools: {} } });
  h.initialize();
  h.receive({ method:'ui/notifications/tool-result', params:{ structuredContent:{run_id:'r',status:'working'} } });
  h.tick(700);
  const poll = h.sent.find(m => m.params?.name === 'agy_run_status');
  h.receive({id:poll.id,result:{structuredContent:{available:false}}});
  assert.match(h.elements.status.textContent,/expired/);
  assert.equal(h.elements.cancel.hidden,true);
  h.tick(700);
  assert.equal(h.sent.filter(m=>m.params?.name==='agy_run_status').length,1);
});

test('failed turns retain partial output and blocking results display inherited settings', () => {
  const h = harness({ context:{toolInfo:{id:42}}, capabilities:{serverTools:{}} });
  h.initialize();
  h.receive({ method:'ui/notifications/tool-input', params:{arguments:{prompt:'test'}} });
  h.tick(700);
  const poll = h.sent.find(m => m.params?.name === 'agy_ui_status');
  h.receive({ id:poll.id, result:{ structuredContent:{available:true,revision:1,segments:[{type:'text',text:'partial'}]} } });
  h.receive({ method:'ui/notifications/tool-result', params:{structuredContent:{answer:'',error:'failure',model:'inherited',effort:'high'}} });
  assert.deepEqual(h.elements.output.children.map(n=>n.textContent),['partial','failure']);
  assert.match(h.elements['run-info'].textContent,/inherited.*high/);
});

test('retention only retires the oldest completed run', () => {
  const closed = [];
  const runs = new Map(['active','old','new'].map(id=>[id,{live:{close:()=>closed.push(id)}}]));
  assert.equal(makeRoom(runs,3),false);
  runs.get('old').result = {}; runs.get('new').result = {};
  assert.equal(makeRoom(runs,3),true);
  assert.deepEqual([...runs.keys()],['active','new']);
  assert.deepEqual(closed,['old']);
});

test('a shared query survives one cancelled waiter, and stops when the last one leaves', async () => {
  const a = new AbortController(), b = new AbortController();
  const job = new SharedRequest(signal=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve('stopped'))));
  const first = job.join(a.signal), second = job.join(b.signal);
  a.abort('client closed'); await assert.rejects(first,{name:'AbortError'});
  assert.equal(job.aborted,false);
  b.abort(); await assert.rejects(second,{name:'AbortError'});
  assert.equal(await job.promise,'stopped');
});

test('blocking cancellation is labelled and keeps streamed text', () => {
  const h = harness({ context:{toolInfo:{id:42}}, capabilities:{serverTools:{}} });
  h.initialize();
  h.receive({method:'ui/notifications/tool-input',params:{arguments:{prompt:'test'}}});
  h.tick(700);
  const poll = h.sent.find(m => m.params?.name === 'agy_ui_status');
  h.receive({id:poll.id,result:{structuredContent:{available:true, text:'partial', next_offset:7, turbo:true}}});
  assert.match(h.elements['run-info'].textContent,/Turbo/);
  h.receive({method:'ui/notifications/tool-result',params:{isError:true,structuredContent:{answer:'',error:'Stopped',cancelled:true}}});
  assert.equal(h.elements.status.textContent,'Cancelled');
  assert.equal(h.elements.output.textContent,'partial\nStopped');
});

const host = { capabilities: {serverTools:{}}, context:{locale:'en-GB', timeZone:'Europe/Warsaw'} };
const quotaCalls = h => h.sent.filter(m => m.params?.name === 'agy_get_quota');
const payload = { command:{data:{groups:[
  { name:'Gemini Models', buckets:[
    {window:'weekly',remaining_fraction:0.86278,reset_time:'2027-01-01T14:34:29Z'},
    {window:'5h',remaining_fraction:0.92533,reset_time:'2026-12-29T18:11:20Z'}]},
  { name:'Claude and GPT models', buckets:[{window:'5h',remaining_fraction:1},{window:'weekly',remaining_fraction:1}]}
]}}};

test('live card requests quota only after completion, with the supplied override and local reset times',()=>{
  const h=harness(host);
  h.initialize();
  h.receive({method:'ui/notifications/tool-result',params:{_meta:{bridgeInput:{prompt:'test',profile:'main'}},
    structuredContent:{run_id:'live',status:'working',turbo:true}}});
  assert.match(h.elements['run-info'].textContent,/Turbo/);
  assert.equal(quotaCalls(h).length,0);
  h.tick(700);
  const poll=h.sent.find(m=>m.params?.name==='agy_run_status');
  h.receive({id:poll.id,result:{structuredContent:{available:true,status:'completed',result:{session_id:'abc',answer:'done'}}}});
  const [query]=quotaCalls(h);
  assert.match(h.elements['run-info'].textContent,/Turbo/);
  assert.equal(query.params.arguments.profile,'main');
  h.receive({id:query.id,result:{content:[{type:'text',text:JSON.stringify(payload)}]}});
  const lines=h.elements.quota.textContent.split('\n');
  assert.match(lines[0],/Gemini remaining · 5h 92.5% .*19:11.*weekly 86.3% .*15:34/);
  assert.equal(lines[1],'Claude and GPT remaining · 5h 100% · weekly 100%');
  assert.equal(h.elements.status.textContent,'Complete');
  assert.equal(h.elements.output.textContent,'done');
  assert.equal(quotaCalls(h).length,1);
});

test('blocking results omit the profile argument by default and tolerate quota failure',()=>{
  const h=harness(host);
  h.initialize();
  h.receive({method:'ui/notifications/tool-result',params:{structuredContent:{session_id:'xyz',answer:'done'}}});
  const [query]=quotaCalls(h);
  assert.equal('profile' in query.params.arguments,false);
  assert.doesNotMatch(h.elements['run-info'].textContent,/Turbo/);
  h.receive({id:query.id,result:{isError:true,content:[{type:'text',text:'failed'}]}});
  assert.equal(h.elements.quota.textContent,'');
  assert.equal(h.elements.output.textContent,'done');
  assert.equal(h.elements.status.textContent,'Complete');
});
