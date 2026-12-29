type Retained = { result?: unknown; expiry?: NodeJS.Timeout; live: { close(): void } };

// Keep active runs. Reclaim the earliest completed result when the map is full.
export function makeRoom(runs: Map<string, Retained>, limit: number) {
  if (runs.size < limit) return true;
  for (const [id, run] of runs) {
    if (!run.result) continue;
    clearTimeout(run.expiry);
    run.live.close();
    runs.delete(id);
    return true;
  }
  return false;
}

// Each wait request owns its own progress token, even with multiple waiters.
export function waitProgress(extra: {
  signal: AbortSignal; _meta?: { progressToken?: string | number };
  sendNotification(message: { method: 'notifications/progress'; params: {
    progressToken: string | number; progress: number; message: string;
  } }): Promise<void>;
}, phase: () => string) {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined || extra.signal.aborted) return;
  let progress = 0;
  const send = () => {
    if (extra.signal.aborted) return;
    void extra.sendNotification({ method: 'notifications/progress',
      params: { progressToken, progress: ++progress, message: phase() } }).catch(() => {});
  };
  send();
  const timer = setInterval(send, 10_000);
  timer.unref();
  return timer;
}
