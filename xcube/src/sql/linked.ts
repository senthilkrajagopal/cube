/**
 * Linked runs (wechart's C13): a load that changes the database, as a
 * Spotfire information link's pre- and post-updates do. In one run, on one
 * connection and in one transaction that isn't read-only, xcube runs:
 *
 *   1. the `before` steps, in order;
 *   2. the read, which streams its rows as an export's (`export.ts`);
 *   3. the `after` steps, in order;
 *
 * then commits. Any failure, cancel, timeout or disconnect rolls back, and
 * nothing after it runs: a failed read runs no `after` step. A step is SQL
 * sent whole (`{{name}}` bound as a SQL run binds it), or a procedure called
 * as a procedure run calls one (`procedures.ts`), its rows, if any, dropped.
 *
 * What gates it, all checked before anything connects:
 * - the driver has a linked run (`LINKED_RUN_DRIVERS`);
 * - the connection allows updates (`allowUpdates`, set by those who may edit
 *   the data source);
 * - each SQL step's text is on the connection's `updates`, by its SHA-256
 *   (`stepHash`), and each procedure step's routine on its `procedures`.
 *
 * The read keeps the SQL runner's check (one statement, a SELECT); the steps
 * aren't checked: the switch and the allow-list stand in for that. Every
 * other run on the connection (`sql`, `export`, `describe`, `procedure`)
 * keeps every read-only layer it had.
 */
import crypto from 'crypto';

import { argumentKey, ProcedureError, type ProcedureArgument, type ProcedureCall } from './procedures';

/**
 * The drivers xcube runs a linked run on: each has a transaction a run can
 * leave open across statements, commit, and roll back. The others are
 * read-only stores, or have no such transaction (Hive, Impala, Trino,
 * Athena, ClickHouse, DuckDB, Dremio, BigQuery's scripts), or aren't asked
 * for yet (Teradata, TDV).
 */
export const LINKED_RUN_DRIVERS: ReadonlySet<string> = new Set(['postgres', 'redshift', 'mysql', 'mssql', 'oracle', 'snowflake', 'db2']);

export const hasLinkedRun = (driver: string) => LINKED_RUN_DRIVERS.has(driver);

/** The drivers a procedure step runs on: those a procedure run calls one on, and has a linked run. */
export const STEP_PROCEDURE_DIALECTS: ReadonlySet<string> = new Set(['postgres', 'mysql', 'mssql', 'oracle']);

/** The most step texts one connection may allow. */
export const MAX_UPDATES = 10000;

/** The most steps a run may hold before its read, and after it. */
export const MAX_STEPS = 100;

/** The most calls a procedure step's `each` may make. */
export const MAX_EACH_CALLS = 10000;

/** A step text's allow-list entry: the lowercase hex SHA-256 of its UTF-8, `{{name}}` unbound. */
export const STEP_HASH = /^[0-9a-f]{64}$/;

export function stepHash(sql: string): string {
  return crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
}

/** Which part of a linked run a step, or a failure, is in. `commit` is the commit after the last step. */
export type LinkedPart = 'before' | 'read' | 'after' | 'commit';

/** Why a linked run is refused before it connects. */
export class LinkedRunRefusal extends Error {
  public constructor(
    public readonly code: 'linked_run_unsupported' | 'updates_off' | 'update_not_allowed' | 'invalid_update_list',
    message: string,
    public readonly reason: string | null = null,
  ) {
    super(message);
    this.name = 'LinkedRunRefusal';
  }
}

/** A connection's allowed step texts, checked, lowercase, and without repeats, in the order given. */
export function checkUpdateList(list: unknown): string[] {
  if (list === undefined || list === null) {
    return [];
  }
  if (!Array.isArray(list) || list.length > MAX_UPDATES) {
    throw new LinkedRunRefusal('invalid_update_list', `updates is a list of at most ${MAX_UPDATES} SHA-256 hashes`);
  }
  const bad = list.find((hash) => typeof hash !== 'string' || !STEP_HASH.test(hash));
  if (bad !== undefined) {
    throw new LinkedRunRefusal(
      'invalid_update_list',
      `${JSON.stringify(String(bad).slice(0, 72))} isn't a step's hash: updates holds each step text's SHA-256, 64 lowercase hex digits`,
    );
  }
  return [...new Set(list as string[])];
}

/** A procedure step's argument: a list where `each` names it. */
export interface StepArgument {
  name: string;
  type: ProcedureArgument['type'];
  value: ProcedureArgument['value'] | ProcedureArgument['value'][];
}

/**
 * The calls a procedure step makes: one, or with `each`, one per value of
 * the arguments it names, by Spotfire's rule for lists of different
 * lengths: a list of one value is repeated, a shorter one padded with null.
 * An empty list is refused rather than making no call.
 */
export function expandEach(procedure: string, args: StepArgument[], each: string[] = []): ProcedureCall[] {
  const named = new Set(each.map(argumentKey));
  if (named.size !== each.length) {
    throw new ProcedureError('invalid_arguments', 'each names an argument twice', 'duplicate_argument');
  }
  const keys = new Set(args.map((a) => argumentKey(a.name)));
  const unknown = each.filter((name) => !keys.has(argumentKey(name)));
  if (unknown.length) {
    throw new ProcedureError('invalid_arguments', `each names ${unknown.map((n) => `"${n}"`).join(', ')}, which the step gives no value`, 'unknown_argument');
  }
  const lists = new Map<string, ProcedureArgument['value'][]>();
  for (const argument of args) {
    const key = argumentKey(argument.name);
    if (named.has(key)) {
      const values = Array.isArray(argument.value) ? argument.value : [argument.value];
      if (!values.length) {
        throw new ProcedureError('invalid_arguments', `"${argument.name}" is an empty list: the step would make no call`, 'empty_list');
      }
      lists.set(key, values);
    } else if (Array.isArray(argument.value)) {
      throw new ProcedureError('invalid_arguments', `"${argument.name}" is a list: a procedure step takes one only where each names it`, 'invalid_value');
    }
  }
  const calls = Math.max(1, ...[...lists.values()].map((v) => v.length));
  if (calls > MAX_EACH_CALLS) {
    throw new ProcedureError('invalid_arguments', `each makes ${calls} calls: a step makes at most ${MAX_EACH_CALLS}`, 'too_many_values');
  }
  return Array.from({ length: calls }, (_, i) => ({
    procedure,
    arguments: args.map((argument) => {
      const values = lists.get(argumentKey(argument.name));
      if (!values) {
        return argument as ProcedureArgument;
      }
      let value: ProcedureArgument['value'];
      if (values.length === 1) {
        [value] = values;
      } else {
        value = i < values.length ? values[i] : null;
      }
      return { name: argument.name, type: argument.type, value };
    }),
  }));
}
