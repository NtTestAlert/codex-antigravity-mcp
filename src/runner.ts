import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { killTree } from './killTree.js';
import { withThreadLock } from './lock.js';
import { capText, stripAnsi, writeFileAtomic } from './util.js';
import { defaultProfile, executable, prepareProfile, profileEnv, profilePaths, command, type Profile } from './profile.js';
import type { startLiveRun } from './liveRuns.js';

export const MAX_ANSWER_CHARS = 50_000;
type Live = ReturnType<typeof startLiveRun>;
const idSchema = z.string().uuid();
const model = z.string().min(1).max(200).regex(/^[^\0\r\n]+$/).optional();
const effort = z.enum(['none','low','medium','high','xhigh','max']).optional();
const mode = z.enum(['plan','accept-edits','auto']).optional().describe('Execution mode. Auto requires the AGY terminal sandbox and falls back to default on Windows 10.');
const directory = z.string().min(1).refine(p => path.isAbsolute(p) && !p.includes('\0'), 'Use an absolute directory.');
const common = {
  prompt: z.string().min(1).refine(p => p.trim() !== '' && !p.includes('\0'), 'A nonempty prompt without NUL is required.'),
  model: model.describe('Exact agy model slug. Use agy_list_models for available values.'),
  effort, timeout_sec: z.number().int().min(1).max(3600).default(900),
};
export const askShape = { ...common, cwd: directory, mode };
export const followShape = { ...common, session_id: idSchema };
export const startShape = { ...common, cwd: directory.optional(), session_id: idSchema.optional(), mode };
const schema = z.object(startShape);
export type Input = z.output<typeof schema> & { profile?: Profile; turbo?: boolean };
const metadata = z.object({ session_id: idSchema, cwd: directory, model, effort, mode, profile: z.enum(['isolated','main']) });

export async function execute(profile: Profile, args: string[], cwd: string, signal: AbortSignal, line: (s: string) => void) {
  await prepareProfile(profile);
  const file = await executable();
  signal.throwIfAborted();
  const child = spawn(...command(file, args), { cwd, env: profileEnv(profile), windowsHide: true, shell: false,
    detached: process.platform !== 'win32', stdio: ['ignore','pipe','pipe'] });
  let buffer = '', stderr = '', failure: Error | undefined, stopping: Promise<void> | undefined;
  const closePipes = () => { child.stdout.destroy(); child.stderr.destroy(); };
  const stop = () => { stopping ??= killTree(child).catch(() => {}).finally(closePipes); };
  const consume = (s: string) => {
    if (!failure && s.trim()) {
      try { line(s.trimEnd()); } catch (e) { failure = e as Error; stop(); }
    }
  };
  const authError = () => new Error('Authentication required. Set AGY_BRIDGE_PROFILE=' + profile + ' and run node dist/index.js --login.');
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr = (stderr + chunk).slice(-16000);
    if (!failure && /waiting for authentication|paste the authorization code/i.test(stripAnsi(stderr))) {
      failure = authError();
      stop();
    }
  });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    if (failure) return;
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      consume(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
    if (!failure && buffer.length > 16_000_000) { failure = new Error('agy output line exceeds 16 MB.'); stop(); }
  });
  signal.addEventListener('abort', stop, { once: true });
  let drainTimer: NodeJS.Timeout | undefined;
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    // A descendant can inherit the pipes and outlive the CLI. Bound the drain.
    child.once('exit', code => {
      drainTimer = setTimeout(() => { closePipes(); resolve(code); }, 3000);
    });
    child.once('close', resolve);
  }).finally(() => { clearTimeout(drainTimer); signal.removeEventListener('abort', stop); });
  await stopping;
  signal.throwIfAborted();
  consume(buffer);
  if (failure) throw failure;
  const diagnostic = stripAnsi(stderr);
  if (code !== 0 && /authentication required|not (?:logged|signed) in|please (?:log|sign) in|agy(?:\.exe)? login/i.test(diagnostic)) throw authError();
  return { code, denied: /permission denied|permission check failed|denied permission|blocked by|requires approval|not allowed|denied by|soft.denied/i.test(diagnostic),
    autoFallback: /auto(?: mode)?[^\n]*(?:unavailable|not (?:available|supported)|fall(?:ing|s)? back|default mode)/i.test(diagnostic) };
}

export async function turn(input: Input, signal: AbortSignal, live?: Live, progress?: (s: string) => void) {
  const profile = input.profile ?? defaultProfile;
  const { home, state } = profilePaths(profile);
  const started = Date.now();
  const timeout = AbortSignal.timeout(input.timeout_sec * 1000);
  const combined = AbortSignal.any([signal, timeout]);
  const duration = () => (Date.now() - started) / 1000;
  try {
    await prepareProfile(profile);
    const sessionFile = (id: string) => path.join(state, 'sessions', idSchema.parse(id).toLowerCase() + '.json');
    const run = async () => {
      combined.throwIfAborted();
      const last = input.session_id ? await fs.readFile(sessionFile(input.session_id),'utf8')
        .then(s => metadata.parse(JSON.parse(s))).catch(() => undefined) : undefined;
      if (input.session_id && (!last || last.profile !== profile || last.session_id !== input.session_id)) {
        throw new Error('Unknown session for the ' + profile + ' profile. Use the same profile and session_id as the original call.');
      }
      const cwd = last?.cwd ?? input.cwd!;
      if (!(await fs.stat(cwd)).isDirectory()) throw new Error('Working directory is unavailable.');
      const model = input.model ?? last?.model, effort = input.effort ?? last?.effort, mode = last?.mode ?? input.mode;
      const args = ['--no-server', '--disable-slash-commands', '--output-format', 'stream-json', '--print-timeout', input.timeout_sec + 's'];
      if (input.turbo) args.push('--dangerously-skip-permissions');
      if (model) args.push('--model=' + model);
      if (effort) args.push('--effort=' + effort);
      if (mode) args.push('--mode=' + mode);
      if (last) args.push('--conversation=' + last.session_id);
      args.push('--print=' + input.prompt);
      live?.update({ phase: 'Starting Antigravity', model, effort });
      let id: string | undefined, final: any, lastText: number | undefined, lastProgress = 0;
      const actions = new Set<number>();
      const warnings = new Set<string>();
      const observeId = (value: unknown) => {
        if (!value) return;
        const parsed = idSchema.safeParse(value);
        if (!parsed.success || (id && id !== value) || (last && last.session_id !== value)) throw new Error('Unexpected Antigravity conversation ID.');
        id = parsed.data;
      };
      const { code, denied, autoFallback } = await execute(profile, args, cwd, combined, line => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.event === 'init') {
          observeId(event.conversation_id);
          live?.update({ phase: 'Working', model: event.init?.model || model });
        } else if (event?.event === 'result') {
          final = event.result;
          observeId(final?.conversation_id);
        } else if (event?.event === 'step_update' && event.step_update) {
          const step = event.step_update;
          observeId(step.conversation_id);
          if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
            live?.append(step.text_delta, lastText !== step.step_index);
            lastText = step.step_index;
            live?.update({ phase: 'Responding' });
          } else if (step.step_type === 'tool' && Number.isInteger(step.step_index)) {
            const name = String(step.tool_name ?? step.tool_info?.name ?? 'tool');
            const kind = /command|shell/.test(name) ? 'command' : /read|view|list|search|grep|find/.test(name) ? 'read'
              : /write|replace|edit/.test(name) ? 'edit' : /agent/.test(name) ? 'agent' : 'tool';
            const key = String(step.step_index);
            if (!actions.has(step.step_index)) { actions.add(step.step_index); live?.actionStart(key,kind); }
            const failed = Boolean(step.tool_info?.error) || step.state === 'ERROR';
            if (failed) warnings.add('One or more tool calls failed or were denied.');
            if (step.state === 'DONE' || failed) live?.actionEnd(key, failed);
            live?.update({ phase: step.state === 'ACTIVE' ? 'Using ' + name.slice(0,80) : 'Working' });
          }
          if (Date.now() - lastProgress > 5000) { lastProgress = Date.now(); progress?.('Antigravity running'); }
        }
      });
      if (denied) warnings.add('Antigravity reported a blocked action. Check the profile permissions.');
      if (mode === 'auto' && autoFallback) warnings.add('Antigravity reported auto mode unavailable. The CLI falls back to default mode.');
      if (code !== 0 || final?.status !== 'SUCCESS' || typeof final.response !== 'string' || !id) {
        const error = typeof final?.error === 'string' ? final.error.slice(0,2000) : '';
        throw new Error(error || 'agy exited without a successful conversation result (exit ' + code + '). Run --doctor to check CLI support and login.');
      }
      await writeFileAtomic(sessionFile(id), JSON.stringify({ session_id: id, profile, cwd, model, effort, mode }));
      const answer = capText(final.response, MAX_ANSWER_CHARS);
      let answer_file;
      if (answer.truncated) {
        const dir = await fs.mkdtemp(path.join(state,'answer-'));
        answer_file = path.join(dir,'response.txt');
        await fs.writeFile(answer_file,final.response,{mode:0o600});
      }
      const usage = Object.fromEntries(Object.entries(final.usage ?? {}).filter(([k,v]) => /^[a-z_]+_tokens$/.test(k) && Number.isSafeInteger(v)));
      return { profile, session_id: id, answer: answer.text, answer_file, usage, model, effort, mode, duration_sec: duration(),
        tool_calls: actions.size, warnings: [...warnings] };
    };
    return await (input.session_id ? withThreadLock(home, input.session_id.toLowerCase(), input.timeout_sec*1000, run, combined) : run());
  } catch (e) {
    const aborted = combined.aborted && (e === combined.reason || (e instanceof Error && e.name === 'AbortError'));
    const cancelled = aborted && signal.aborted && combined.reason === signal.reason;
    return { error: cancelled ? 'Cancelled.' : aborted && timeout.aborted ? 'Antigravity timed out.' : (e as Error).message,
      ...(cancelled ? { cancelled: true } : {}),
      profile, session_id: input.session_id, answer: '', duration_sec: duration() };
  }
}
