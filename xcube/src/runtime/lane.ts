import { counter, histogram, type Outcome } from '../metrics/registry';

/** Lower runs first. */
export enum Priority {
  /** Compiling a revision to serve it. */
  Activate = 1,
  /** Checking a snapshot before storing it. */
  Import = 2,
  /** Checking a snapshot that won't be stored. */
  DryRun = 3,
}

const KINDS: Record<Priority, string> = { [Priority.Activate]: 'activate', [Priority.Import]: 'import', [Priority.DryRun]: 'check' };

export class LaneBusyError extends Error {
  public constructor(public readonly retryAfterMs: number) {
    super('Cube is busy compiling; try again');
  }
}

interface Waiting {
  priority: Priority;
  seq: number;
  /** Whose compile it is: models take turns within a priority. */
  model?: string;
  start: () => void;
  timer?: NodeJS.Timeout;
}

export interface CompileLaneOptions {
  /** Imports and dry runs that may wait; activations always queue. */
  maxWaiting: number;
  /** How long an import or dry run may wait before it is refused. */
  maxWaitMs: number;
}

/**
 * One compile at a time per process, in priority order. A compile runs on
 * the event loop of a process that also answers queries, so CPU and memory
 * stay bounded. A running compile is never interrupted.
 *
 * Within a priority, models take turns: the next to run is the waiting
 * compile of the model whose last turn is oldest, then the first to arrive.
 * A model's large publish (one compile per module) so never holds another
 * model's activation behind all of its modules.
 */
export class CompileLane {
  protected running = false;

  protected seq = 0;

  /** When each model last had a turn, by the lane's own count. */
  protected readonly turns = new Map<string, number>();

  protected turn = 0;

  protected readonly waiting: Waiting[] = [];

  public constructor(protected readonly options: CompileLaneOptions) {
  }

  public get size(): number {
    return this.waiting.length + (this.running ? 1 : 0);
  }

  /**
   * Runs `task` once the lane is free and nothing of a higher priority waits.
   *
   * @throws LaneBusyError when an import or dry run can't wait
   */
  public async run<T>(priority: Priority, task: () => Promise<T>, model?: string): Promise<T> {
    const compiles = counter('xcube_model_compiles_total', 'Compiles run in the compile lane: activations, imports and checks', ['model', 'kind', 'outcome']);
    const compileSeconds = histogram('xcube_model_compile_duration_seconds', 'How long a compile ran, its wait for the lane not counted', ['model', 'kind', 'outcome']);
    const labels = { model: model ?? 'none', kind: KINDS[priority] ?? 'other' };
    try {
      await this.acquire(priority, model);
    } catch (e) {
      // Refused: the lane was full, or its wait ran out.
      compiles.inc({ ...labels, outcome: 'refused' });
      throw e;
    }
    const started = process.hrtime.bigint();
    let outcome: Outcome = 'ok';
    try {
      const result: any = await task();
      // A check that compiled and found errors in the snapshot: refused, not failed.
      if (result && typeof result === 'object' && result.valid === false) {
        outcome = 'refused';
      }
      return result;
    } catch (e) {
      outcome = 'error';
      throw e;
    } finally {
      this.release();
      compiles.inc({ ...labels, outcome });
      compileSeconds.observe({ ...labels, outcome }, Number(process.hrtime.bigint() - started) / 1e9);
    }
  }

  protected acquire(priority: Priority, model?: string): Promise<void> {
    if (!this.running && !this.waiting.length) {
      this.running = true;
      this.took(model);
      return Promise.resolve();
    }

    const optional = priority !== Priority.Activate;
    if (optional && this.waiting.filter((w) => w.priority !== Priority.Activate).length >= this.options.maxWaiting) {
      return Promise.reject(new LaneBusyError(this.options.maxWaitMs));
    }

    return new Promise<void>((resolve, reject) => {
      const entry: Waiting = {
        priority, seq: this.seq++, model, start: resolve,
      };
      if (optional) {
        entry.timer = setTimeout(() => {
          const i = this.waiting.indexOf(entry);
          if (i >= 0) {
            this.waiting.splice(i, 1);
            reject(new LaneBusyError(this.options.maxWaitMs));
          }
        }, this.options.maxWaitMs);
        entry.timer.unref?.();
      }
      this.waiting.push(entry);
    });
  }

  /** A model's turn, counted when its compile starts. */
  protected took(model: string | undefined) {
    if (model !== undefined) {
      this.turn += 1;
      this.turns.set(model, this.turn);
      // Bounded: a model with no turn for 10,000 others' is as one that never had one.
      if (this.turns.size > 10000) {
        this.turns.delete(this.turns.keys().next().value!);
      }
    }
  }

  /** The highest priority first; within it, the model whose last turn is oldest, then arrival. */
  protected nextIndex(): number {
    const lastTurn = (w: Waiting) => (w.model === undefined ? 0 : this.turns.get(w.model) ?? 0);
    const before = (a: Waiting, b: Waiting) => (a.priority - b.priority || lastTurn(a) - lastTurn(b) || a.seq - b.seq) < 0;
    let best = 0;
    for (let i = 1; i < this.waiting.length; i++) {
      if (before(this.waiting[i], this.waiting[best])) {
        best = i;
      }
    }
    return best;
  }

  protected release() {
    if (!this.waiting.length) {
      this.running = false;
      return;
    }
    const [next] = this.waiting.splice(this.nextIndex(), 1);
    if (next.timer) {
      clearTimeout(next.timer);
    }
    this.took(next.model);
    next.start();
  }
}
