/**
 * A pool that can't spin on a create that fails at once.
 *
 * Cube's drivers over `generic-pool` (Oracle and MySQL among those xcube
 * serves) ask the pool for a connection. When the factory's create fails,
 * generic-pool creates again at once for the request still waiting, in a
 * promise chain. Where the create fails without any I/O (Oracle's thin
 * driver refusing a connect string it can't read, such as Spotfire's
 * `host:port:SID`), that chain never yields: no timer runs, not the pool's
 * own acquire timeout nor a connection test's, the process answers nothing,
 * and each attempt's error (with its captured stack) fills the heap until
 * Node runs out of memory.
 *
 * The guard wraps the pool's factory: a failed create is answered after a
 * delay, from 250 ms doubling to 5 s while creates keep failing, and at once
 * again after one succeeds. The event loop runs in between, so the acquire
 * timeout ends the request, and a pool that can't connect makes a handful
 * of attempts, not millions.
 */

/** The first delay after a failed create, and the longest. */
export const CREATE_RETRY_MIN_MS = 250;

export const CREATE_RETRY_MAX_MS = 5000;

const GUARDED = Symbol('xcube.poolGuard');

const LAST_ERROR = Symbol('xcube.poolGuard.lastError');

const sleep = (ms: number) => new Promise<void>((resolve) => {
  setTimeout(resolve, ms).unref?.();
});

/** generic-pool's factory, as Cube's `Pool` wrapper (or a driver itself) holds it. */
interface Factory {
  create: () => Promise<unknown>;
  [GUARDED]?: true;
  /** The last create's failure, until one succeeds. */
  [LAST_ERROR]?: unknown;
}

/** The generic-pool factory of a Cube driver, where it has one. */
function factoryOf(driver: any): Factory | null {
  const pool = driver?.pool;
  // Cube's shared `Pool` wraps generic-pool as `pool`; some drivers hold generic-pool directly.
  const generic = pool?.pool?._factory ? pool.pool : pool;
  const factory = generic?._factory;
  return factory && typeof factory.create === 'function' && typeof generic._dispense === 'function' ? factory : null;
}

/**
 * Makes a driver's generic-pool answer a failed create only after a delay
 * (see the module's comment). Any other driver is left as it is. Idempotent.
 */
export function guardPoolCreate<T>(driver: T, delays = { minMs: CREATE_RETRY_MIN_MS, maxMs: CREATE_RETRY_MAX_MS }): T {
  const factory = factoryOf(driver);
  if (!factory || factory[GUARDED]) {
    return driver;
  }
  const create = factory.create.bind(factory);
  let delay = 0;
  factory.create = async () => {
    try {
      const resource = await create();
      delay = 0;
      factory[LAST_ERROR] = undefined;
      return resource;
    } catch (e) {
      factory[LAST_ERROR] = e;
      delay = delay ? Math.min(delays.maxMs, delay * 2) : delays.minMs;
      await sleep(delay);
      throw e;
    }
  };
  factory[GUARDED] = true;
  return driver;
}

/**
 * Why a guarded pool's request failed: its acquire timing out (Cube's
 * `ResourceRequest timed out`) says nothing of a create that kept failing,
 * so that create's own error is answered instead. Any other error as it is.
 */
export function poolFailure(driver: unknown, error: unknown): unknown {
  const last = factoryOf(driver)?.[LAST_ERROR];
  return last !== undefined && /ResourceRequest timed out|TimeoutError/.test(String((error as any)?.message ?? error)) ? last : error;
}
