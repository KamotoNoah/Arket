import {FetchError, HttpResponseError, type OnchainProvider} from "@arkade-os/sdk";

// A browser can hide a throttled response behind a network TypeError when
// the provider's 429 page lacks CORS headers. Observed limits last up to
// ten seconds. Stagger independent scans when no retry time is readable.
const maxWait = 10_000;
const cooldown = () => maxWait + Math.random() * 1500;

/** Per HD scan. Only the Bitcoin explorer needs a serial queue. The SDK
 * already retries indexer pages and honors visible Retry-After headers. */
export class DiscoveryReads {
  private tail: Promise<unknown> = Promise.resolve();
  private pause?: Promise<void>;

  constructor(private readonly signal: AbortSignal) {}

  private wait(ms: number) {
    const {signal} = this;
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, ms);
      signal.addEventListener("abort", abort, {once:true});
    });
  }

  beforeRead() {
    this.signal.throwIfAborted();
    return this.pause;
  }

  retryDelay(error: unknown) {
    if (error instanceof FetchError && error.cause instanceof TypeError) {
      return this.pause ??= this.wait(cooldown()).finally(() => { this.pause = undefined; });
    }
  }

  explorer(provider: OnchainProvider): OnchainProvider {
    return {
      ...provider,
      getCoins: address => this.address(() => provider.getCoins(address)),
      getTransactions: address => this.address(() => provider.getTransactions(address)),
    };
  }

  private address<T>(read: () => Promise<T>): Promise<T> {
    // A missing address makes the scan incomplete. Propagate the first
    // terminal error to queued lookups instead of hitting the same service.
    const result = this.tail.then(async () => {
      this.signal.throwIfAborted();
      try { return await read(); }
      catch (error) {
        let delay: number | undefined;
        if (error instanceof HttpResponseError && [408,429,500,502,503,504].includes(error.status)) {
          delay = error.retryAfterMs;
          if (delay !== undefined && delay > maxWait) throw error;
        } else if (!(error instanceof FetchError)) throw error;
        await this.wait(delay ?? cooldown());
        this.signal.throwIfAborted();
        return read();
      }
    });
    this.tail = result;
    return result;
  }
}
