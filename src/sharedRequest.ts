// One upstream request per key. A cancelled client must not stop other clients.
export class SharedRequest<T> {
  private readonly controller = new AbortController();
  private users = 0;
  readonly promise: Promise<T>;

  constructor(load: (signal: AbortSignal) => Promise<T>) {
    this.promise = load(this.controller.signal);
  }

  get aborted() { return this.controller.signal.aborted; }

  async join(signal: AbortSignal): Promise<T> {
    this.users++;
    let abort: (() => void) | undefined;
    try {
      const cancellation = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException('Request cancelled', 'AbortError'));
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
      return await Promise.race([this.promise, cancellation]);
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
      if (--this.users === 0 && signal.aborted) this.controller.abort();
    }
  }
}
