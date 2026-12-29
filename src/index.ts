#!/usr/bin/env node
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { cardMeta, registerInlineCard } from './inlineCard.js';
import { startLiveRun, readLiveRun } from './liveRuns.js';
import { makeRoom, waitProgress } from './interactive.js';
import { SharedRequest } from './sharedRequest.js';
import { spawn } from 'node:child_process';
import { askShape, followShape, startShape, type Input, turn, execute } from './runner.js';
import { isolated, home, state, executable, profileEnv, prepareProfile, command, defaultProfile, profilePaths, type Profile } from './profile.js';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const configFile = path.join(state, 'config.json');
const config = z.object({
  allow_profile_override: z.boolean().default(true),
  turbo: z.boolean().default(false),
  allow_turbo_override: z.boolean().default(true),
  ui_enabled: z.enum(['auto','true','false']).or(z.boolean()).default('auto'),
  idle_exit_sec: z.number().int().min(0).max(86400).default(0),
}).parse(JSON.parse(await fs.readFile(configFile, 'utf8').catch(e => {
  if (e.code === 'ENOENT') return '{}';
  throw e;
})));
const uiMode = config.ui_enabled === 'auto' ? 'auto' : String(config.ui_enabled) === 'true';
const idleExitSec = config.idle_exit_sec;
const profileHint = config.allow_profile_override
  ? ` Default profile is ${defaultProfile}. Only override profile when requested. Repeat the same profile on follow-ups.`
  : ` Profile is fixed to ${defaultProfile} by configuration.`;
const turboHint = ' Turbo auto-approves all AGY tool calls including commands and writes.' +
  (config.allow_turbo_override
    ? ` Default turbo=${config.turbo} on each turn. Only enable turbo when explicitly requested. Never retry a denial automatically with turbo.`
    : ` Turbo is fixed to ${config.turbo} by configuration.`);
function toolSchema<T extends z.ZodRawShape>(shape: T, promptTool = false) {
  // Reject disabled overrides instead of silently ignoring them.
  const base = z.object(shape).strict();
  const profiled = config.allow_profile_override
    ? base.extend({ profile: z.enum(['isolated','main']).optional().describe(profileHint.trim()) })
    : base;
  return promptTool && config.allow_turbo_override
    ? profiled.extend({ turbo: z.boolean().optional().describe(turboHint.trim()) })
    : profiled;
}
const shutdown = new AbortController();
const inflight = new Set<Promise<unknown>>();
const activeRuns = new Set<Promise<unknown>>();
let onRunFinished = () => {};
type Extra = { signal: AbortSignal; requestId?: string | number; _meta?: { progressToken?: string | number }; sendNotification(n: any): Promise<void> };
function result(out: Record<string, unknown>, input: Input) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }], structuredContent: out, isError: Boolean(out.error),
    _meta: { bridgeInput: input } };
}

async function invoke(input: Input, extra: Extra, live?: ReturnType<typeof startLiveRun>) {
  const turbo = input.turbo ?? config.turbo;
  live?.update({ turbo });
  const started = Date.now();
  const token = extra._meta?.progressToken;
  const output = await turn({ ...input, turbo }, AbortSignal.any([shutdown.signal, extra.signal]), live, message => {
    if (token !== undefined) void extra.sendNotification({ method: 'notifications/progress', params: {
      progressToken: token, progress: Math.max(1,Date.now()-started), message } }).catch(() => {});
  });
  return result({ ...output, turbo, ...(input.profile ? { profile_override: input.profile } : {}) }, input);
}

function createServer(uiEnabled: boolean) {
const server = new McpServer({ name: 'codex-antigravity-mcp', version }, {
  instructions: (uiEnabled ? 'In interactive MCP Apps sessions use agy_start then agy_wait for the answer. In CLI or non-interactive sessions use agy_ask and agy_followup.' : 'Use agy_ask and agy_followup.') +
    ' Save session_id for follow-ups. Use agy_list_models for model slugs. Antigravity can edit files and run commands. Do not delegate recursively.' + profileHint + turboHint,
});
function tracked(input: Input, extra: Extra) {
  const live = uiEnabled ? startLiveRun(extra.requestId, { prompt: input.prompt, cwd: input.cwd, session_id: input.session_id }) : undefined;
  const promise = invoke(input, extra, live).finally(() => { live?.close(); activeRuns.delete(promise); onRunFinished(); });
  activeRuns.add(promise);
  inflight.add(promise);
  void promise.finally(() => inflight.delete(promise));
  return promise;
}
const askDescription = `${uiEnabled ? 'Blocking ask for CLI, non-interactive, or clients without MCP Apps. For interactive MCP Apps sessions use agy_start and agy_wait instead.' : 'Start an independent Antigravity session in a project.'} Antigravity may edit files; no read-only sandbox is enforced. Returns session_id for follow-ups.`;
const followDescription = `${uiEnabled ? 'Blocking follow-up for CLI, non-interactive, or clients without MCP Apps. For interactive MCP Apps sessions use agy_start and agy_wait instead.' : 'Follow up on an existing Antigravity conversation.'} Continue a bridge session with its original directory and permission mode. Concurrent follow-ups on one session are serialized.`;
server.registerTool('agy_ask', {
  ...(uiEnabled ? { _meta: cardMeta } : {}),
  title: 'Ask Antigravity', description: askDescription,
  inputSchema: toolSchema(askShape, true),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
}, (input: Input, extra: Extra) => tracked(input, extra));
server.registerTool('agy_followup', {
  ...(uiEnabled ? { _meta: cardMeta } : {}),
  title: 'Follow up with Antigravity', description: followDescription,
  inputSchema: toolSchema(followShape, true),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
}, (input: Input, extra: Extra) => tracked(input, extra));

if (uiEnabled) registerInlineCard(server);

type InvokeResult = Awaited<ReturnType<typeof invoke>>;
type InteractiveRun = {
  input: Input; controller: AbortController; promise: Promise<InvokeResult>;
  live: NonNullable<ReturnType<typeof startLiveRun>>; result?: InvokeResult; expiry?: NodeJS.Timeout;
};
const interactiveRuns = new Map<string, InteractiveRun>();
const INTERACTIVE_RETENTION_MS = 30 * 60_000;
const MAX_INTERACTIVE_RUNS = 64;
const startDescription = `For interactive MCP Apps sessions only: start a new Antigravity ask (cwd) or follow-up (session_id) and show a live card. Immediately returns run_id, not the answer. Call agy_wait for the final answer. For CLI, non-interactive, or clients without MCP Apps use agy_ask or agy_followup directly. Antigravity may edit files; no read-only sandbox is enforced.`;
if (uiEnabled) server.registerTool('agy_start', {
  title: 'Start Antigravity with live card', description: startDescription,
  inputSchema: toolSchema(startShape, true),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  _meta: cardMeta,
}, async (input: Input) => {
  const bad = (error: string) => ({ isError: true, content: [{ type: 'text' as const, text: error }], structuredContent: { error } });
  if (Boolean(input.cwd) === Boolean(input.session_id)) return bad('Provide exactly one of cwd for a new session or session_id for a follow-up.');
  if (input.session_id && input.mode !== undefined) {
    return bad('Follow-ups retain the session execution mode; do not pass them again.');
  }
  if (!makeRoom(interactiveRuns, MAX_INTERACTIVE_RUNS)) return bad('Too many active interactive runs. Wait for one to finish.');
  const runId = randomUUID();
  const live = startLiveRun(runId, { prompt: input.prompt, cwd: input.cwd, session_id: input.session_id });
  if (!live) return bad('Could not allocate a live run.');
  const controller = new AbortController();
  const extra: Extra = { signal: controller.signal, sendNotification: async () => {} };
  const execution = invoke(input, extra, live);
  const run: InteractiveRun = { input, controller, live, promise: execution };
  interactiveRuns.set(runId, run);
  inflight.add(execution);
  activeRuns.add(execution);
  void execution.then(response => {
    live.finish();
    run.result = response;
    // Keep completed results ordered by finish time for eviction.
    interactiveRuns.delete(runId);
    interactiveRuns.set(runId, run);
    run.expiry = setTimeout(() => { if (interactiveRuns.get(runId) === run) { interactiveRuns.delete(runId); live.close(); } }, INTERACTIVE_RETENTION_MS);
    run.expiry.unref();
  }).finally(() => { inflight.delete(execution); activeRuns.delete(execution); onRunFinished(); });
  const data = { run_id: runId, status: 'working', profile: input.profile ?? defaultProfile, turbo: input.turbo ?? config.turbo,
    instruction: 'This is not the final answer. Call agy_wait with run_id.' };
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }], structuredContent: data,
    _meta: { bridgeInput: input } };
});
if (uiEnabled) {
server.registerTool('agy_wait', {
  title: 'Wait for Antigravity',
  description: `For an interactive run started by agy_start, wait for and return the final Antigravity answer and session_id. This call stays open until the run completes; it is not a short status poll. If an asynchronous tool wrapper yields a pending call, wait on that same call using the longest permitted wait interval instead of repeatedly calling agy_wait or polling frequently. The start response is not the answer. Cancelling this wait cancels the running Antigravity process. The host may impose its own tool timeout. CLI and non-interactive sessions should use agy_ask or agy_followup instead.`,
  inputSchema: { run_id: z.string().uuid() },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, async ({ run_id }, extra) => {
  const run = interactiveRuns.get(run_id);
  if (!run) return { isError: true, content: [{ type: 'text' as const, text: 'Unknown or expired run_id. Interactive runs belong to the same MCP server connection.' }] };
  const abort = () => { if (!run.result) run.controller.abort(); };
  const progress = run.result ? undefined : waitProgress(extra, run.live.phase);
  extra.signal.addEventListener('abort', abort, { once: true });
  if (extra.signal.aborted) abort();
  try { return await run.promise; }
  finally { clearInterval(progress); extra.signal.removeEventListener('abort', abort); }
});
server.registerTool('agy_cancel', {
  title: 'Cancel Antigravity run', description: 'Cancel an active interactive run created by agy_start. Use agy_wait to retrieve its final cancellation result.',
  inputSchema: { run_id: z.string().uuid() },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async ({ run_id }) => {
  const run = interactiveRuns.get(run_id);
  if (!run) return { isError: true, content: [{ type: 'text' as const, text: 'Unknown or expired run_id.' }] };
  if (!run.result) run.controller.abort();
  const data = { run_id, status: run.result ? 'finished' : 'cancelling' };
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
});
server.registerTool('agy_run_status', {
  title: 'Read interactive Antigravity output', description: 'Read incremental output and completion status for an interactive run. Used by the live card.',
  inputSchema: { run_id: z.string().uuid(), offset: z.number().int().min(0), stream_revision: z.number().int().min(0).optional() },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { ui: { visibility: ['app'] } },
}, async ({ run_id, offset, stream_revision }) => {
  const run = interactiveRuns.get(run_id);
  if (!run) return { content: [{ type: 'text' as const, text: JSON.stringify({ available: false }) }], structuredContent: { available: false } };
  const liveData = readLiveRun(run_id, { prompt: run.input.prompt, cwd: run.input.cwd, session_id: run.input.session_id }, offset, stream_revision);
  const data = { ...liveData,
    status: run.result ? (run.result.isError ? (run.result.structuredContent.cancelled ? 'cancelled' : 'failed') : 'completed') : run.controller.signal.aborted ? 'cancelling' : 'working',
    ...(run.result ? { result: run.result.structuredContent } : {}) };
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
});
}


for (const [name, args, title] of [
  ['agy_list_models', ['models'], 'List available Antigravity model slugs'],
  ['agy_get_quota', ['usage', '--json'], 'Get Antigravity model quota'],
] as const) {
  const cache = new Map<Profile, { until: number; text: string }>();
  const flights = new Map<Profile, SharedRequest<string>>();
  const load = async (profile: Profile, cancelled: AbortSignal) => {
    let output = '';
    const signal = AbortSignal.any([shutdown.signal, cancelled, AbortSignal.timeout(30000)]);
    const response = await execute(profile, ['--no-server', ...args], profilePaths(profile).home, signal, line => {
      if (output.length + line.length > 128000) throw new Error('agy output too large.');
      output += line + '\n';
    });
    if (response.code !== 0 || !output.trim()) throw new Error('Could not read agy ' + args[0] + '. Check --doctor and the selected profile.');
    const text = output.trim();
    cache.set(profile, { until: Date.now() + (name === 'agy_list_models' ? 3600000 : 60000), text });
    return text;
  };
  server.registerTool(name, { title, description: title + ' for the configured profile. Only runs on request.',
    inputSchema: toolSchema({ refresh: z.boolean().default(false) }), annotations: { readOnlyHint: true, destructiveHint: false } },
    async (input: { refresh: boolean; profile?: Profile }, extra: Extra) => {
      if (extra.signal.aborted) return { isError: true, content: [{type:'text' as const, text:'Cancelled.'}] };
      const profile = input.profile ?? defaultProfile;
      const cached = cache.get(profile);
      if (!input.refresh && cached && cached.until > Date.now()) return { content: [{type:'text' as const, text:cached.text}] };
      let flight = flights.get(profile);
      if (!flight || flight.aborted) {
        const request = new SharedRequest(signal => load(profile, signal));
        flight = request;
        flights.set(profile, request);
        const job = request.promise;
        inflight.add(job); activeRuns.add(job);
        const done = () => {
          if (flights.get(profile) === request) flights.delete(profile);
          inflight.delete(job); activeRuns.delete(job); onRunFinished();
        };
        void job.then(done, done);
      }
      try { return { content: [{type:'text' as const, text:await flight.join(extra.signal)}] }; }
      catch (e) { return { isError: true, content: [{type:'text' as const, text:e instanceof Error ? e.message : 'Query failed.'}] }; }
    });
}
return server;
}

async function main() {
  if (process.argv.includes('--login') || process.argv.includes('--doctor')) {
    await prepareProfile();
    const file = await executable();
    const login = process.argv.includes('--login');
    const child = spawn(...command(file, ['--no-server','login', ...(login ? [] : ['--status'])]), {
      env: profileEnv(), stdio: login ? 'inherit' : 'ignore', shell: false,
    });
    const code = await new Promise<number|null>((resolve,reject) => {
      child.once('error',reject); child.once('close',resolve);
    });
    if (!login) console.log(JSON.stringify({ file, home, isolated, configFile, loginStatusExitCode:code }, null, 2));
    process.exitCode = code ?? 1;
    return;
  }
  let server: McpServer | undefined;
  let stopping = false;
  let idleTimer: NodeJS.Timeout | undefined;
  let ready = false;
  let lastActivity = Date.now();
  const pendingRequests = new Set<string | number>();
  const scheduleIdle = () => {
    clearTimeout(idleTimer);
    if (!idleExitSec || !ready || stopping) return;
    const remaining = Math.max(0, idleExitSec * 1000 - (Date.now() - lastActivity));
    idleTimer = setTimeout(() => {
      if (stopping) return;
      if (pendingRequests.size || activeRuns.size) return;
      if (Date.now() - lastActivity < idleExitSec * 1000) { scheduleIdle(); return; }
      void stop();
    }, remaining);
    idleTimer.unref();
  };
  const activity = () => { lastActivity = Date.now(); scheduleIdle(); };
  onRunFinished = activity;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearTimeout(idleTimer);
    shutdown.abort();
    const timer = setTimeout(() => process.exit(1), 15000);
    timer.unref();
    await Promise.allSettled(inflight);
    if (server) await server.close(); else await transport.close();
    clearTimeout(timer);
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
  process.stdin.once('end', () => void stop());
  process.stdin.once('close', () => void stop());
  const transport = new StdioServerTransport();
  const pending: JSONRPCMessage[] = [];
  const bridge: Transport = {
    start: async () => {},
    send: async message => {
      try { await transport.send(message); }
      finally {
        if (!('method' in message) && 'id' in message && message.id != null && pendingRequests.delete(message.id)) activity();
      }
    },
    close: () => transport.close(),
  };
  let initializing = false;
  transport.onclose = () => { bridge.onclose?.(); void stop(); };
  transport.onerror = error => bridge.onerror?.(error);
  transport.onmessage = message => {
    if (stopping) return;
    if ((!server || initializing) && 'method' in message && message.method === 'ping' && 'id' in message) {
      void transport.send({ jsonrpc: '2.0', id: message.id, result: {} }).catch(() => void stop());
      return;
    }
    if ('method' in message && message.method === 'notifications/cancelled') {
      const params = message.params as { requestId?: string | number } | undefined;
      if (params?.requestId !== undefined && pendingRequests.delete(params.requestId)) activity();
    }
    if ('method' in message && message.method !== 'ping' && 'id' in message && message.id != null) {
      pendingRequests.add(message.id); activity();
    }
    if (server && !initializing) { bridge.onmessage?.(message); return; }
    pending.push(message);
    if (initializing || !('method' in message) || message.method !== 'initialize') return;
    initializing = true;
    const params = message.params as { capabilities?: { extensions?: Record<string, { mimeTypes?: unknown }> } } | undefined;
    const mimeTypes = params?.capabilities?.extensions?.['io.modelcontextprotocol/ui']?.mimeTypes;
    const supportsUi = Array.isArray(mimeTypes) && mimeTypes.includes('text/html;profile=mcp-app');
    server = createServer(uiMode === 'auto' ? supportsUi : uiMode);
    void server.connect(bridge).then(() => {
      if (stopping) return;
      initializing = false;
      for (const queued of pending.splice(0)) bridge.onmessage?.(queued);
      if (!stopping) { ready = true; activity(); }
    }).catch(error => { console.error((error as Error).message); void stop(); });
  };
  await transport.start();
}
main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
