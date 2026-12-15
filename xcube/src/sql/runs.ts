import { redact } from '../connections/connections';
import {
  classifySql, ParameterError, redactSql, SqlRefusal, withRowCap, type SqlDialect,
} from './classify';
import {
  bindParameters, DIALECT_NAMES, UNBOUND_DIALECTS, type SqlBind, type SqlParameter,
} from './parameters';
import type { LinkedPart } from './linked';
import {
  counter, histogram, timed, type Outcome,
} from '../metrics/registry';
import { ProcedureError, redactedCall, type ProcedureCall } from './procedures';
import {
  DescribeUnsupported, describeWrapped, isTimeout, openSession, queryFailedReason, RowCollector, SqlRunError,
  type CallOutcome, type CubeStoreScope, type SessionDialect, type SqlAnswer, type SqlCaps, type SqlColumn, type SqlRows, type SqlSession,
} from './runner';

/** What a run runs on: its dialect, and its own driver, built for it. */
export interface SqlTarget {
  dialect: SessionDialect;
  /** For logs: the connection's name, an overlay's, or Cube Store. */
  label: string;
  /** A driver of the run's own, not yet connected, with the opened secrets its errors are redacted of. */
  build(caps: SqlCaps): Promise<{ driver: any; secrets: string[] }>;
  /** A model's Cube Store run: what its plan may read. */
  cubeStore?: CubeStoreScope;
}

export interface SqlRunRequest extends SqlCaps {
  sql: string;
  runId: string;
  /** `{{name}}`'s values, bound, never written into the SQL (`parameters.ts`); absent, `{{…}}` is the SQL's own text. */
  parameters?: Record<string, SqlParameter>;
  /** A parameter's value may be a list, bound as one value per item (an export's statement, and a SQL run's: R12). */
  lists?: boolean;
  /** Only a SELECT runs (an export's statement): an EXPLAIN is refused, `not_select`. */
  selectOnly?: boolean;
  /**
   * A procedure's call in place of `sql` (`procedures.ts`): the routine, by
   * its name's parts as the connection allows it, and its arguments. xcube
   * writes the call; no text of the client's runs.
   */
  call?: { call: ProcedureCall; parts: string[] };
  /**
   * Only the statement's result columns, without its rows: the database's
   * own describe where the session has one, else the statement wrapped to
   * answer no row (`describeWrapped`).
   */
  describe?: boolean;
}

/** A linked run's step, ready to run: SQL with its values bound, or a procedure's calls (`linked.ts`). */
export interface LinkedStepPlan {
  part: 'before' | 'after';
  index: number;
  /** The step's SQL as it runs, xcube's placeholders in its `{{name}}`s' places, and their binds. */
  sql?: { text: string; binds: SqlBind[] };
  /** A procedure step: the routine by its allowed parts, and its calls, one per value of what `each` names. */
  calls?: { parts: string[]; calls: ProcedureCall[] };
  /** What a failure answers of it, its values never among it. */
  redactedSql: string | null;
}

/** A linked run: its steps before the read and after, and the read, a SQL run's request (a statement, or a call). */
export interface LinkedRunPlan {
  runId: string;
  timeoutMs: number;
  before: LinkedStepPlan[];
  read: SqlRunRequest;
  after: LinkedStepPlan[];
}

/** What each step changed: the rows the database says, `null` where it doesn't (a procedure's). */
export interface LinkedStepOutcome {
  part: 'before' | 'after';
  index: number;
  rowsAffected: number | null;
}

export interface LinkedAnswer extends SqlAnswer {
  steps: LinkedStepOutcome[];
}

/** A procedure's refusal as a run's: its code and reason, its call redacted of its values. */
export function procedureFailure(e: ProcedureError, call: ProcedureCall): SqlRunError {
  return new SqlRunError(e.code, e.message, redactedCall(call), 'call', null, null, null, e.reason);
}

/** Where runs are noted while they run, so that a cancel reaches the instance running one. */
export interface SqlRunRegistry {
  /** Notes a run as running here; `false` when a run of that id still runs. */
  startSqlRun(runId: string, model: string, instance: string, target: string, expiresAt: Date): Promise<boolean>;
  endSqlRun(runId: string, model: string, instance: string): Promise<void>;
  /** The instance running a model's run, while it runs. */
  sqlRunInstance(runId: string, model: string): Promise<string | null>;
  /** Tells the instance running a run to cancel it. */
  announceSqlCancel(model: string, runId: string, instance: string): Promise<void>;
  /** Notes a run as stopped but run on by the database (Cube Store), until `endsBy` at the latest when anything bounds it. */
  stopSqlRun(runId: string, model: string, instance: string, endsBy: Date | null): Promise<void>;
  /** Keeps a stopping run's note while its instance follows it. */
  touchSqlRun(runId: string, model: string, instance: string): Promise<void>;
  /** A model's run while it runs, or runs on stopped: `null` once it has ended. */
  sqlRunState(runId: string, model: string): Promise<{ stopped: boolean; endsBy: Date | null } | null>;
}

/** Where a run is: running, stopped but run on by the database until `endsBy` at the latest, or ended. */
export interface SqlRunState {
  state: 'running' | 'stopping' | 'ended';
  endsBy?: string;
}

/** Connecting has its own limit, as the connection test's. */
const CONNECT_MS = 30000;

/** xcube's clock fires this long after the database's own timeout should have. */
const CLOCK_GRACE_MS = 2000;

/** How long a cancelled statement may take to stop before its connection is dropped. */
const CANCEL_GRACE_MS = 5000;

/** How long letting a run's connection go may take before the answer goes without it. */
const CLOSE_MS = 10000;

/** How long a run's note in the store may hold its answer: past it, the note lands, or fails, after the answer. */
const NOTE_MS = 5000;

/** How long past its expected end a stopped Cube Store run is waited on. */
const ENDS_GRACE_MS = 5000;

/** How long a stopped Cube Store run nothing bounds is followed, at most. */
const RUN_ON_MAX_MS = 24 * 60 * 60 * 1000;

/** How often a followed run's note is kept, so that it lapses within minutes of its instance stopping. */
const TOUCH_MS = 60000;

/**
 * At most this many runs at once on one instance, by default
 * (`XCUBE_MAX_SQL_RUNS`): each holds up to its byte cap of rows, beside the
 * queries it serves.
 */
export const MAX_RUNS = 16;

const elapsed = (ms: number) => `${Math.round(ms / 100) / 10} s`;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The failures that refuse a run before, or instead of, running it. */
const REFUSALS = new Set<string>([
  'not_read_only', 'several_statements', 'invalid_parameters', 'parameters_unsupported', 'cap_unsupported', 'not_select',
  'unknown_connection', 'unknown_overlay', 'run_in_progress', 'busy', 'driver_unavailable', 'procedure_not_allowed',
  'unknown_procedure', 'procedure_unsupported', 'invalid_arguments', 'describe_unsupported', 'linked_run_unsupported',
  'updates_off', 'update_not_allowed', 'outside_model',
]);

/** A run's outcome, by its failure's code. */
export function sqlRunOutcome(e: unknown): Outcome {
  const code = e instanceof SqlRunError ? e.code : null;
  if (code === 'timeout') {
    return 'timeout';
  }
  if (code === 'cancelled') {
    return 'cancelled';
  }
  return code !== null && REFUSALS.has(code) ? 'refused' : 'error';
}

/** Counts and times a run (wechart's X7): `xcube_sql_runs_total` and `xcube_sql_run_duration_seconds`, by model, kind and outcome. */
function metered<T>(model: string, kind: string, run: () => Promise<T>): Promise<T> {
  return timed(
    counter('xcube_sql_runs_total', 'SQL runner runs, by model, kind and outcome', ['model', 'kind', 'outcome']),
    histogram('xcube_sql_run_duration_seconds', 'How long a SQL runner run took, its connect included', ['model', 'kind', 'outcome']),
    { model, kind },
    run,
    sqlRunOutcome,
  );
}

/** A run's key here and in the store: its model's, then its id. A run id is one per model, not one per deployment. */
const runKey = (model: string, runId: string) => `${model}/${runId}`;

/**
 * The runs on this instance: each checked, noted while it runs, connected on
 * its own driver, run under its caps, and let go; and cancels, here or on
 * the instance running one.
 */
export class SqlRuns {
  protected readonly local = new Map<string, { model: string; cancel: () => void }>();

  /** Runs answered as stopped that Cube Store runs on, until each ends: by run id. */
  protected readonly stopping = new Map<string, { model: string; endsBy: Date | null }>();

  /** How long a note in the store may hold a run's answer. */
  protected readonly noteMs: number = NOTE_MS;

  public constructor(
    protected readonly instanceId: string,
    protected readonly registry: () => SqlRunRegistry | null,
    protected readonly log: (message: string, params?: Record<string, unknown>) => void,
    /** Cube Store's own query timeout (`CUBESTORE_QUERY_TIMEOUT`): when a query it runs on ends at the latest. */
    protected readonly cubeStoreTimeoutMs: number = 120000,
    /** The most runs at once on this instance (`XCUBE_MAX_SQL_RUNS`). */
    protected readonly maxRuns: number = MAX_RUNS,
  ) {}

  public get running(): number {
    return this.local.size;
  }

  /** A client's statement as it runs: its values bound, checked read-only, and capped on Cube Store. */
  protected static statementOf(dialect: SessionDialect, request: SqlRunRequest): {
    classified: { statement: SqlAnswer['statement']; redactedSql: string };
    sql: string;
    binds: SqlBind[];
  } {
    let binds: SqlBind[] = [];
    try {
      if (dialect === 'athena' && request.maxBytesBilled !== undefined) {
        // AC-1047: a query can't carry its own; only the workgroup's cutoff stops one by what it scans.
        throw new SqlRunError(
          'cap_unsupported',
          'Athena takes no maxBytesBilled: it caps what a query scans only by its workgroup\'s setting '
            + '(BytesScannedCutoffPerQuery). Run without maxBytesBilled, and set the cap on the workgroup',
          redactSql(request.sql, dialect),
          null, null, null, null, 'athena_workgroup_cutoff',
        );
      }
      let text = request.sql;
      if (request.parameters) {
        if (UNBOUND_DIALECTS.has(dialect as SqlDialect) && Object.keys(request.parameters).length) {
          throw new SqlRunError(
            'parameters_unsupported',
            `${DIALECT_NAMES[dialect as SqlDialect]} takes no bound values: run the statement without parameters`,
            redactSql(request.sql, dialect as SqlDialect),
            null, null, null, null, dialect,
          );
        }
        // The statement as it runs, xcube's placeholders in its {{name}}s' places: what the check reads.
        ({ sql: text, binds } = bindParameters(request.sql, dialect as SqlDialect, request.parameters, { lists: request.lists }));
      }
      const classified = classifySql(text, dialect as SqlDialect);
      if (request.selectOnly && classified.statement !== 'select') {
        throw new SqlRunError(
          'not_select',
          `An export runs a SELECT; this statement is ${classified.statement === 'explain' ? 'an EXPLAIN' : `a ${classified.statement}`}`,
          classified.redactedSql,
          classified.statement,
        );
      }
      // Cube Store answers every row at once: asked for one more than the cap.
      const sql = dialect === 'cubestore' && classified.statement === 'select'
        ? withRowCap(classified.sql, 'cubestore', request.maxRows + 1)
        : classified.sql;
      return { classified, sql, binds };
    } catch (e) {
      if (e instanceof SqlRefusal) {
        throw new SqlRunError(e.code, e.message, e.redactedSql, e.statement, null, null, null, null, e.refused);
      }
      if (e instanceof ParameterError) {
        throw new SqlRunError('invalid_parameters', e.message, e.redactedSql, null, null, null, null, e.reason);
      }
      throw e;
    }
  }

  /**
   * Runs a statement read-only, its rows to its caps. `collect` takes the
   * rows instead, as they come (an export, `export.ts`). Counted and timed
   * by its kind (wechart's X7).
   */
  public run(model: string, target: SqlTarget, request: SqlRunRequest, collect?: RowCollector): Promise<SqlAnswer> {
    let kind = 'sql';
    if (target.dialect === 'cubestore') {
      kind = 'cubestore';
    } else if (request.describe) {
      kind = 'describe';
    } else if (request.call) {
      kind = 'procedure';
    } else if (collect) {
      kind = 'export';
    }
    return metered(model, kind, () => this.runUnmetered(model, target, request, collect));
  }

  protected async runUnmetered(model: string, target: SqlTarget, request: SqlRunRequest, collect?: RowCollector): Promise<SqlAnswer> {
    const { dialect } = target;
    const caps: SqlCaps = {
      maxRows: request.maxRows, timeoutMs: request.timeoutMs, maxBytes: request.maxBytes, maxBytesBilled: request.maxBytesBilled,
    };
    const { classified, sql, binds } = request.call
      // Written by the session from the catalogue: nothing of the client's to check.
      ? { classified: { statement: 'call' as const, redactedSql: redactedCall(request.call.call) }, sql: '', binds: [] as SqlBind[] }
      : SqlRuns.statementOf(dialect, request);
    const { statement, redactedSql } = classified;
    const fail = (
      code: SqlRunError['code'],
      message: string,
      durationMs: number | null = null,
      partial: SqlRows | null = null,
      onward: { endsBy: Date | null } | null = null,
    ) => new SqlRunError(code, message, redactedSql, statement, durationMs, partial, onward);
    // Stopped before anything ran: no rows, and no columns.
    const none: SqlRows = { columns: [], rows: [], rowCount: 0, truncated: 'stopped' };

    const key = runKey(model, request.runId);
    if (this.local.has(key) || this.stopping.has(key)) {
      throw fail('run_in_progress', `Run ${request.runId} is running`);
    }
    if (this.local.size >= this.maxRuns) {
      throw fail('busy', `This instance runs ${this.maxRuns} statements already; try again`);
    }
    const registry = this.registry();
    const expiresAt = new Date(Date.now() + CONNECT_MS + request.timeoutMs + CANCEL_GRACE_MS + 60000);
    if (registry && !(await registry.startSqlRun(request.runId, model, this.instanceId, target.label, expiresAt))) {
      throw fail('run_in_progress', `Run ${request.runId} is running`);
    }

    let reason: 'timeout' | 'cancelled' | null = null;
    let session: SqlSession | null = null;
    // Cube Store runs a stopped query on: the run answers at once, and its connection waits for the end.
    let runsOn: { endsBy: Date | null } | null = null;
    let abandon: () => void = () => undefined;
    const abandoned = new Promise<'abandoned'>((resolve) => {
      abandon = () => resolve('abandoned');
    });
    const stop = (why: 'timeout' | 'cancelled') => {
      if (reason) {
        return;
      }
      reason = why;
      session?.cancel().catch(() => undefined);
      // A statement that won't stop is left to its connection's end; one nothing stops, at once.
      setTimeout(abandon, session?.ended ? 0 : CANCEL_GRACE_MS).unref?.();
    };
    this.local.set(key, { model, cancel: () => stop('cancelled') });
    // A stopped run answers the rows it read before the stop, marked `stopped`; on Cube Store,
    // which runs the query on, when it ends at the latest.
    const stopped = (ranAt: number | null, read: SqlRows): SqlRunError => {
      const took = ranAt === null ? null : Date.now() - ranAt;
      if (ranAt !== null && session?.ended) {
        // Only its select workers' work ends at Cube Store's timeout; nothing bounds the router's.
        runsOn = { endsBy: session.endsAtTimeout?.() ? new Date(ranAt + this.cubeStoreTimeoutMs) : null };
      }
      let onward = '';
      if (runsOn) {
        onward = runsOn.endsBy
          ? `; Cube Store can't stop a query, and runs it on until it ends, by ${runsOn.endsBy.toISOString()} at the latest`
          : '; Cube Store can\'t stop a query, and runs this one, which its router runs, to its end: nothing bounds it';
      }
      return reason === 'timeout'
        ? fail('timeout', `The statement ran past ${elapsed(request.timeoutMs)} and was stopped${onward}`, took, read, runsOn)
        : fail('cancelled', `The run was cancelled${onward}`, took, read, runsOn);
    };

    let built: { driver: any; secrets: string[] } | null = null;
    try {
      try {
        built = await target.build(caps);
        session = await withTimeout(openSession(dialect, built.driver, caps, (message, kind, why, code) => {
          throw new SqlRunError(code ?? 'not_read_only', message, redactedSql, kind, null, null, null, why ?? null);
        }, { cubeStore: target.cubeStore }), CONNECT_MS, 'Connecting');
      } catch (e: any) {
        if (reason) {
          throw stopped(null, none);
        }
        throw fail('connect_failed', redact(String(e?.message ?? e), built?.secrets ?? []));
      }
      if (reason) {
        throw stopped(null, none);
      }
      const unbindable = binds.length ? session.unbindable?.(binds) : null;
      if (unbindable) {
        throw new SqlRunError('parameters_unsupported', unbindable, redactedSql, statement, null, null, null, `${dialect}_boolean`);
      }

      const ranAt = Date.now();
      const clock = setTimeout(() => stop('timeout'), request.timeoutMs + CLOCK_GRACE_MS);
      clock.unref?.();
      const rows = collect ?? new RowCollector(request.maxRows, request.maxBytes);
      let outcome: CallOutcome | null = null;
      let described: { columns: SqlColumn[]; how: 'describe' | 'wrap' } | null = null;
      try {
        if (request.describe && session.describe) {
          const found = await Promise.race([session.describe(sql, binds), abandoned]);
          described = found === 'abandoned' ? null : { columns: found, how: 'describe' };
        } else if (request.describe) {
          await Promise.race([session.run(describeWrapped(sql), rows, binds), abandoned]);
          described = { columns: rows.columns, how: 'wrap' };
        } else if (request.call) {
          const { call, parts } = request.call;
          if (!session.call) {
            throw new ProcedureError('procedure_unsupported', `${target.label} calls no procedures`, dialect);
          }
          const called = await Promise.race([session.call(call, parts, rows), abandoned]);
          outcome = called === 'abandoned' ? null : called;
        } else {
          await Promise.race([session.run(sql, rows, binds), abandoned]);
        }
      } catch (e: any) {
        if (e instanceof SqlRunError) {
          throw e;
        }
        if (e instanceof ProcedureError && !reason) {
          throw procedureFailure(e, request.call!.call);
        }
        if (e instanceof DescribeUnsupported && !reason) {
          throw new SqlRunError('describe_unsupported', e.message, redactedSql, statement, Date.now() - ranAt);
        }
        if (reason) {
          throw stopped(ranAt, rows.stopped());
        }
        if (isTimeout(dialect, e, { ms: Date.now() - ranAt, timeoutMs: request.timeoutMs })) {
          const timedOut = fail('timeout', `The statement ran past ${elapsed(request.timeoutMs)} and was stopped`, Date.now() - ranAt, rows.stopped());
          timedOut.databaseMessage = redact(String(e?.message ?? e), built.secrets);
          throw timedOut;
        }
        throw new SqlRunError(
          'query_failed',
          redact(String(e?.message ?? e), built.secrets),
          redactedSql,
          statement,
          Date.now() - ranAt,
          null,
          null,
          queryFailedReason(dialect, e),
        );
      } finally {
        clearTimeout(clock);
      }
      if (reason) {
        throw stopped(ranAt, rows.stopped());
      }
      return {
        columns: rows.columns,
        rows: rows.rows,
        rowCount: rows.rows.length,
        truncated: rows.truncated,
        durationMs: Date.now() - ranAt,
        statement,
        redactedSql,
        ...(outcome ? { ignoredResultSets: outcome.ignoredResultSets } : {}),
        ...(described ? { columns: described.columns, describe: described.how } : {}),
      };
    } finally {
      this.local.delete(key);
      if (runsOn && session?.ended) {
        // Noted as stopping before the answer, for every instance; let go only once Cube Store has ended it.
        await this.runOn(model, request.runId, session, built, (runsOn as { endsBy: Date | null }).endsBy);
      } else {
        await this.letGo(model, request.runId, session, built);
      }
    }
  }

  /**
   * A linked run (`linked.ts`): on one writable connection of its own and in
   * one transaction, the steps before the read, the read (its rows to
   * `rows`, as an export's), the steps after it, then the commit. Any
   * failure, stop or timeout before the commit rolls back, and nothing after
   * it runs. Once the commit is sent, a cancel or the clock waits for it: the
   * answer says what the database did. `slow` says the client stopped reading.
   */
  public linkedRun(model: string, target: SqlTarget, plan: LinkedRunPlan, rows: RowCollector, slow: () => boolean): Promise<LinkedAnswer> {
    return metered(model, 'linked', () => this.linkedRunUnmetered(model, target, plan, rows, slow));
  }

  protected async linkedRunUnmetered(model: string, target: SqlTarget, plan: LinkedRunPlan, rows: RowCollector, slow: () => boolean): Promise<LinkedAnswer> {
    const { dialect } = target;
    const caps: SqlCaps = { maxRows: plan.read.maxRows, timeoutMs: plan.timeoutMs, maxBytes: plan.read.maxBytes };
    // The read, checked as an export's statement is, before anything connects.
    let read: ReturnType<typeof SqlRuns.statementOf>;
    try {
      read = plan.read.call
        ? { classified: { statement: 'call' as const, redactedSql: redactedCall(plan.read.call.call) }, sql: '', binds: [] }
        : SqlRuns.statementOf(dialect, plan.read);
    } catch (e) {
      throw e instanceof SqlRunError ? e.at('read', 0) : e;
    }
    /** Where the run is: what a failure names. */
    let current: { part: LinkedPart; index: number | null; redactedSql: string | null; statement: string | null } = {
      part: 'before', index: null, redactedSql: null, statement: null,
    };
    const fail = (code: SqlRunError['code'], message: string, durationMs: number | null = null) => new SqlRunError(
      code, message, current.redactedSql, current.statement, durationMs,
    ).at(current.part, current.index);

    const key = runKey(model, plan.runId);
    if (this.local.has(key) || this.stopping.has(key)) {
      throw fail('run_in_progress', `Run ${plan.runId} is running`);
    }
    if (this.local.size >= this.maxRuns) {
      throw fail('busy', `This instance runs ${this.maxRuns} statements already; try again`);
    }
    const registry = this.registry();
    const expiresAt = new Date(Date.now() + CONNECT_MS + plan.timeoutMs + CANCEL_GRACE_MS + 60000);
    if (registry && !(await registry.startSqlRun(plan.runId, model, this.instanceId, target.label, expiresAt))) {
      throw fail('run_in_progress', `Run ${plan.runId} is running`);
    }

    let reason: 'timeout' | 'cancelled' | null = null;
    let committing = false;
    let session: SqlSession | null = null;
    let abandon: () => void = () => undefined;
    const abandoned = new Promise<'abandoned'>((resolve) => {
      abandon = () => resolve('abandoned');
    });
    const stop = (why: 'timeout' | 'cancelled') => {
      // The commit sent, the database decides: the answer says what it did.
      if (reason || committing) {
        return;
      }
      reason = why;
      session?.cancel().catch(() => undefined);
      setTimeout(abandon, CANCEL_GRACE_MS).unref?.();
    };
    this.local.set(key, { model, cancel: () => stop('cancelled') });
    const stopped = (ranAt: number | null) => (reason === 'timeout'
      ? fail('timeout', `The run went past ${elapsed(plan.timeoutMs)} and was stopped; its transaction was rolled back`, ranAt === null ? null : Date.now() - ranAt)
      : fail('cancelled', 'The run was cancelled; its transaction was rolled back', ranAt === null ? null : Date.now() - ranAt));

    let built: { driver: any; secrets: string[] } | null = null;
    try {
      try {
        built = await target.build(caps);
        session = await withTimeout(openSession(dialect, built.driver, caps, (message) => {
          throw new Error(message);
        }, { writable: true }), CONNECT_MS, 'Connecting');
      } catch (e: any) {
        if (reason) {
          throw stopped(null);
        }
        throw fail('connect_failed', redact(String(e?.message ?? e), built?.secrets ?? []));
      }
      if (!session.step || !session.commit) {
        throw fail('linked_run_unsupported', `${target.label} has no linked run`);
      }
      const open = session;
      const unbindable = (binds: SqlBind[]) => (binds.length ? open.unbindable?.(binds) ?? null : null);
      for (const step of [...plan.before, ...plan.after]) {
        const problem = step.sql ? unbindable(step.sql.binds) : null;
        if (problem) {
          current = { part: step.part, index: step.index, redactedSql: step.redactedSql, statement: null };
          throw new SqlRunError('parameters_unsupported', problem, step.redactedSql, null, null, null, null, `${dialect}_boolean`).at(step.part, step.index);
        }
      }
      if (unbindable(read.binds)) {
        throw new SqlRunError('parameters_unsupported', unbindable(read.binds)!, read.classified.redactedSql, read.classified.statement, null, null, null, `${dialect}_boolean`)
          .at('read', 0);
      }

      const ranAt = Date.now();
      const clock = setTimeout(() => stop('timeout'), plan.timeoutMs + CLOCK_GRACE_MS);
      clock.unref?.();
      const steps: LinkedStepOutcome[] = [];
      let outcome: CallOutcome | null = null;
      /** Waits for what runs on the database, unless the run was stopped and it won't end. */
      const settled = async <T>(running: Promise<T>): Promise<T | null> => {
        const done = await Promise.race([running, abandoned]);
        if (reason) {
          throw stopped(ranAt);
        }
        return done === 'abandoned' ? null : done as T;
      };
      const runStep = async (step: LinkedStepPlan) => {
        if (reason) {
          throw stopped(ranAt);
        }
        current = { part: step.part, index: step.index, redactedSql: step.redactedSql, statement: null };
        let changed: number | null = null;
        if (step.sql) {
          changed = await settled(open.step!(step.sql.text, step.sql.binds));
        } else {
          if (!open.callStep) {
            throw new ProcedureError('procedure_unsupported', `${target.label} calls no procedures in a linked run`, dialect);
          }
          for (const call of step.calls!.calls) {
            current.redactedSql = redactedCall(call);
            await settled(open.callStep(call, step.calls!.parts));
            if (reason) {
              throw stopped(ranAt);
            }
          }
        }
        steps.push({ part: step.part, index: step.index, rowsAffected: changed });
      };
      try {
        for (const step of plan.before) {
          await runStep(step);
        }
        if (reason) {
          throw stopped(ranAt);
        }
        current = { part: 'read', index: 0, redactedSql: read.classified.redactedSql, statement: read.classified.statement };
        if (plan.read.call) {
          if (!open.call) {
            throw new ProcedureError('procedure_unsupported', `${target.label} calls no procedures`, dialect);
          }
          outcome = await settled(open.call(plan.read.call.call, plan.read.call.parts, rows));
        } else {
          await settled(open.run(read.sql, rows, read.binds));
        }
        if (slow()) {
          throw fail('client_too_slow', 'The client read too slowly: the run stopped reading, and its transaction was rolled back');
        }
        for (const step of plan.after) {
          await runStep(step);
        }
        if (reason) {
          throw stopped(ranAt);
        }
        // From here the database decides: neither a cancel nor the clock stops the commit.
        committing = true;
        clearTimeout(clock);
        current = { part: 'commit', index: null, redactedSql: null, statement: null };
        await open.commit!();
      } catch (e: any) {
        if (e instanceof SqlRunError) {
          throw e.part ? e : e.at(current.part, current.index);
        }
        if (e instanceof ProcedureError && !reason) {
          const call = current.part === 'read' ? plan.read.call?.call : undefined;
          const failed = call ? procedureFailure(e, call) : new SqlRunError(e.code, e.message, current.redactedSql, 'call', null, null, null, e.reason);
          throw failed.at(current.part, current.index);
        }
        if (reason) {
          throw stopped(ranAt);
        }
        if (isTimeout(dialect, e, { ms: Date.now() - ranAt, timeoutMs: plan.timeoutMs })) {
          const timedOut = fail('timeout', `A statement ran past ${elapsed(plan.timeoutMs)} and was stopped; the run's transaction was rolled back`, Date.now() - ranAt);
          timedOut.databaseMessage = redact(String(e?.message ?? e), built.secrets);
          throw timedOut;
        }
        throw new SqlRunError(
          'query_failed',
          redact(String(e?.message ?? e), built.secrets),
          current.redactedSql,
          current.statement,
          Date.now() - ranAt,
          null,
          null,
          queryFailedReason(dialect, e),
        ).at(current.part, current.index);
      } finally {
        clearTimeout(clock);
      }
      return {
        columns: rows.columns,
        rows: rows.rows,
        rowCount: rows.rows.length,
        truncated: rows.truncated,
        durationMs: Date.now() - ranAt,
        statement: read.classified.statement,
        redactedSql: read.classified.redactedSql,
        ...(outcome ? { ignoredResultSets: outcome.ignoredResultSets } : {}),
        steps,
      };
    } finally {
      this.local.delete(key);
      // Uncommitted, closing rolls back.
      await this.letGo(model, plan.runId, session, built);
    }
  }

  /** Closes a run's connection, lets its driver go, and notes its end. */
  protected async letGo(model: string, runId: string, session: SqlSession | null, built: { driver: any; secrets: string[] } | null) {
    // A connection that won't let go never holds the answer.
    await withTimeout(Promise.resolve(session?.close()), CLOSE_MS, 'Closing').catch(() => undefined);
    await withTimeout(Promise.resolve(built?.driver?.release?.()), CLOSE_MS, 'Releasing').catch(() => undefined);
    if (built) {
      built.secrets.length = 0;
    }
    await this.note(runId, this.registry()?.endSqlRun(runId, model, this.instanceId), 'Noting its end', 'xcube: could not note a SQL run\'s end');
  }

  /** A note in the store, waited on for `noteMs` at most: a store that doesn't answer never holds a run's answer. */
  protected async note(runId: string, write: Promise<void> | undefined, what: string, failed: string) {
    if (write) {
      await withTimeout(write, this.noteMs, what).catch((e) => this.log(failed, { runId, error: e.message }));
    }
  }

  /**
   * A stopped run the database runs on: noted as stopping, here and in the
   * store, until the database answers it, or a little past when it should
   * have at the latest. Its connection stays open to hear that answer.
   */
  protected async runOn(model: string, runId: string, session: SqlSession, built: { driver: any; secrets: string[] } | null, endsBy: Date | null) {
    const key = runKey(model, runId);
    this.stopping.set(key, { model, endsBy });
    const registry = this.registry();
    await this.note(runId, registry?.stopSqlRun(runId, model, this.instanceId, endsBy), 'Noting it as stopping', 'xcube: could not note a SQL run as stopping');
    (async () => {
      let timer: NodeJS.Timeout | undefined;
      // Kept while followed: a stopped instance's note lapses within minutes, as it no longer knows.
      const touch = setInterval(() => {
        registry?.touchSqlRun(runId, model, this.instanceId).catch(() => undefined);
      }, TOUCH_MS);
      touch.unref?.();
      await Promise.race([
        session.ended!(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, endsBy ? Math.max(0, endsBy.getTime() + ENDS_GRACE_MS - Date.now()) : RUN_ON_MAX_MS);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      clearInterval(touch);
      this.stopping.delete(key);
      await this.letGo(model, runId, session, built);
      this.log('xcube: SQL run ended in the database', { model, runId });
    })().catch((e) => this.log('xcube: a stopped SQL run could not be followed to its end', { runId, error: e.message }));
  }

  /** Where a model's run is when it runs, or runs on stopped, on this instance: `null` when neither, without asking the store. */
  public stateHere(model: string, runId: string): SqlRunState | null {
    const key = runKey(model, runId);
    if (this.local.has(key)) {
      return { state: 'running' };
    }
    const onward = this.stopping.get(key);
    if (onward) {
      return { state: 'stopping', ...(onward.endsBy ? { endsBy: onward.endsBy.toISOString() } : {}) };
    }
    return null;
  }

  /** Where a model's run is: running, stopped but run on by the database, or ended (or never was). */
  public async state(model: string, runId: string): Promise<SqlRunState> {
    const here = this.stateHere(model, runId);
    if (here) {
      return here;
    }
    const found = await this.registry()?.sqlRunState(runId, model);
    if (!found) {
      return { state: 'ended' };
    }
    return found.stopped ? { state: 'stopping', ...(found.endsBy ? { endsBy: found.endsBy.toISOString() } : {}) } : { state: 'running' };
  }

  /**
   * Cancels a model's run, here or, through the store, on the instance
   * running it: whether it was found running. The run itself answers
   * `cancelled`.
   */
  public async cancel(model: string, runId: string): Promise<{ found: boolean }> {
    const key = runKey(model, runId);
    if (this.stopping.has(key)) {
      // Stopped already; Cube Store runs it on, and nothing more stops it.
      return { found: true };
    }
    const here = this.local.get(key);
    if (here) {
      here.cancel();
      return { found: true };
    }
    const registry = this.registry();
    const instance = registry ? await registry.sqlRunInstance(runId, model) : null;
    if (!registry || !instance || instance === this.instanceId) {
      return { found: false };
    }
    await registry.announceSqlCancel(model, runId, instance);
    return { found: true };
  }

  /** Another instance asked this one to cancel a model's run. */
  public cancelHere(model: string, runId: string) {
    this.local.get(runKey(model, runId))?.cancel();
  }
}
