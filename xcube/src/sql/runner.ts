/**
 * The SQL runner: read-only SQL on a model's data source, or on Cube Store,
 * for wechart's server alone. Each run gets a driver of its own, never one
 * Cube serves with, so nothing it sets outlives it. On it, the statement runs
 * as far as the database allows only as a read:
 *
 * - it passed the check (`classify.ts`): one statement, a SELECT or an
 *   EXPLAIN without ANALYZE, nothing in it that writes or locks;
 * - in a read-only transaction where the database has one (PostgreSQL,
 *   Redshift, MySQL, Oracle), which is always rolled back; on SQL Server in a
 *   transaction that is always rolled back; BigQuery's dry run must call it a
 *   SELECT before it runs;
 * - with the database's own statement timeout where it has one, and a clock
 *   of xcube's that cancels it on the database;
 * - its rows read as they come, up to the cap of rows and of bytes, and no
 *   further: a database that answers every row at once (Cube Store) is asked
 *   for one row more than the cap.
 */
import { randomUUID } from 'crypto';
import { duckdbApi } from '../connections/duckdb';
import { EngineDriver } from '../connections/engine';
import { HiveError, type HiveDriver, type HiveOperation } from '../connections/hive';
import { JdbcError, type JdbcDriver, type JdbcStatement } from '../connections/jdbc';
import { trinoError } from '../connections/trino';
import type { Refused, StatementKind } from './classify';
import type { LinkedPart } from './linked';
import type { SqlBind } from './parameters';
import {
  mssqlCatalogue, mssqlCatalogueRefused, MYSQL_CATALOGUE, ORACLE_ARGUMENTS, ORACLE_KIND, PG_CATALOGUE, ProcedureError,
  mssqlName, mysqlName, oracleName, pgName, planMssql, planMysql, planOracle, planPostgres, planTdv,
  type MssqlParameter, type ProcedureCall,
} from './procedures';

export interface SqlColumn {
  name: string;
  /** The database's name for its type, as its driver reports it; `null` where it reports none (Cube Store). */
  type: string | null;
}

export interface SqlCaps {
  maxRows: number;
  timeoutMs: number;
  maxBytes: number;
  /** BigQuery: fails the job, without charge, past this many bytes billed. */
  maxBytesBilled?: number;
}

/** The rows a run read: all of them, or those before a cap (`rows`, `bytes`) or a stop (`stopped`). */
export interface SqlRows {
  columns: SqlColumn[];
  rows: unknown[][];
  rowCount: number;
  truncated: 'rows' | 'bytes' | 'stopped' | null;
}

export interface SqlAnswer extends SqlRows {
  durationMs: number;
  /** What ran: a statement's kind, or a procedure's `call`. */
  statement: StatementKind | 'call';
  redactedSql: string;
  /** A procedure's call: the result sets it answered beyond the first, unread. */
  ignoredResultSets?: number;
  /** A describe: how its columns were found, the database's own describe or the statement run to answer no row. */
  describe?: 'describe' | 'wrap';
}

/** A statement the database's own describe can't describe (a SQL Server temp table, a BigQuery dry run without a schema). */
export class DescribeUnsupported extends Error {}

/**
 * A statement run to answer no row, for its columns: wrapped as a derived
 * table under a predicate no row holds, which planners prune before reading.
 */
export function describeWrapped(sql: string): string {
  return `SELECT * FROM (${sql}) xcube_describe WHERE 1 = 0`;
}

/** How a run failed: refused, stopped, or failed on the database. */
export type SqlFailure = 'not_read_only' | 'several_statements' | 'timeout' | 'cancelled' | 'connect_failed' | 'query_failed'
  | 'unknown_connection' | 'unknown_overlay' | 'run_in_progress' | 'busy' | 'invalid_parameters' | 'parameters_unsupported'
  | 'cap_unsupported' | 'not_select' | 'driver_unavailable'
  | 'procedure_not_allowed' | 'unknown_procedure' | 'procedure_unsupported' | 'invalid_arguments' | 'describe_unsupported'
  | 'linked_run_unsupported' | 'updates_off' | 'update_not_allowed' | 'client_too_slow' | 'outside_model';

export class SqlRunError extends Error {
  public constructor(
    public readonly code: SqlFailure,
    message: string,
    public readonly redactedSql: string | null = null,
    public readonly statement: string | null = null,
    public readonly durationMs: number | null = null,
    /** A run stopped at its time cap or cancelled: the rows it read before. */
    public readonly partial: SqlRows | null = null,
    /** A stopped run the database runs on (Cube Store): when it ends at the latest, `endsBy: null` when nothing bounds it. */
    public readonly runsOn: { endsBy: Date | null } | null = null,
    /** Why a refusal refused, for the client to word: `cubestore_router_join`, `athena_workgroup_cutoff`, `outside_source`. */
    public readonly reason: string | null = null,
    /** The function, table function or clause a statement was refused for. */
    public readonly refused: Refused | null = null,
  ) {
    super(message);
  }

  /** The database's own words, where the failure is worded as xcube's (its statement timeout firing): for the log. */
  public databaseMessage: string | null = null;

  /** A linked run's failure: the part it failed in (`linked.ts`). */
  public part: LinkedPart | null = null;

  /** A linked run's failure: the step's place in its part, from 0 (the read's, 0). */
  public index: number | null = null;

  /** Names where in a linked run it failed. */
  public at(part: LinkedPart, index: number | null): this {
    this.part = part;
    this.index = index;
    return this;
  }
}

/** A JSON value for a cell: binary as `\x` and hex, dates as ISO 8601, big numbers as strings. */
export function cellOf(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'bigint':
      return value.toString();
    case 'object': {
      if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString();
      }
      if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        return `\\x${Buffer.from(value).toString('hex')}`;
      }
      if (Array.isArray(value)) {
        return value.map(cellOf);
      }
      if (typeof (value as any).toJSON === 'function') {
        return cellOf((value as any).toJSON());
      }
      const keys = Object.keys(value);
      // BigQuery's wrappers of a date, time, timestamp or integer: `{ value }`.
      if (keys.length === 1 && keys[0] === 'value' && value.constructor !== Object) {
        return cellOf((value as any).value);
      }
      return Object.fromEntries(keys.map((k) => [k, cellOf((value as any)[k])]));
    }
    default:
      return String(value);
  }
}

/** The rows of a run, as they come, up to its caps. */
export class RowCollector {
  public columns: SqlColumn[] = [];

  public readonly rows: unknown[][] = [];

  public truncated: 'rows' | 'bytes' | null = null;

  protected bytes = 256;

  public constructor(protected readonly maxRows: number, protected readonly maxBytes: number) {}

  public setColumns(columns: SqlColumn[]) {
    this.columns = columns;
    this.bytes += Buffer.byteLength(JSON.stringify(columns), 'utf8');
  }

  /** Takes a row; `false` once it holds as many as the caps allow, and the run should stop reading. */
  public add(row: unknown[]): boolean {
    if (this.truncated) {
      return false;
    }
    if (this.rows.length >= this.maxRows) {
      this.truncated = 'rows';
      return false;
    }
    const cells = row.map(cellOf);
    const size = Buffer.byteLength(JSON.stringify(cells), 'utf8') + 1;
    if (this.bytes + size > this.maxBytes) {
      this.truncated = 'bytes';
      return false;
    }
    this.bytes += size;
    this.rows.push(cells);
    return true;
  }

  public get full(): boolean {
    return this.truncated !== null;
  }

  /** How many rows a session reads in one round trip: an interactive run's own, `interactive`. An export's are more. */
  // eslint-disable-next-line class-methods-use-this
  public fetchRows(interactive: number): number {
    return interactive;
  }

  /**
   * Resolves once the rows read so far are taken, at once but for an export
   * whose client is behind: `false` when the session should read no more.
   */
  public async ready(): Promise<boolean> {
    return !this.full;
  }

  /** The rows read before a stop, as they stand: a session let go of may still be adding. */
  public stopped(): SqlRows {
    const rows = this.rows.slice();
    return { columns: this.columns, rows, rowCount: rows.length, truncated: 'stopped' };
  }
}

/** A run's connection: the statement run on it, with its binds, stopped on the database, and let go. */
export interface SqlSession {
  run(sql: string, rows: RowCollector, binds?: SqlBind[]): Promise<void>;
  /**
   * A procedure's call (`procedures.ts`): the routine read from the
   * database's catalogue, called with its values bound, and its first result
   * set read as `run` reads rows. Absent where the database takes none.
   */
  call?(call: ProcedureCall, parts: string[], rows: RowCollector): Promise<CallOutcome>;
  /**
   * A statement's result columns, as `run` names them, from the database's
   * own describe, without running it. Absent where the database has none:
   * the statement is then run wrapped to answer no row (`describeWrapped`).
   * Throws `DescribeUnsupported` where the database can't describe this one.
   */
  describe?(sql: string, binds: SqlBind[]): Promise<SqlColumn[]>;
  /** Why this connection can't bind these values, if it can't (an Oracle before 23ai, a Boolean). */
  unbindable?(binds: SqlBind[]): string | null;
  /** Stops the statement on the database, as far as it can; never throws. */
  cancel(): Promise<void>;
  /** Where the database can't stop a statement (Cube Store): resolves once it has really ended; never rejects. */
  ended?(): Promise<void>;
  /** Whether the database's own query timeout ends the statement (Cube Store's select workers), once it has run. */
  endsAtTimeout?(): boolean;
  /**
   * A linked run's SQL step (`linked.ts`), on a writable session: its text
   * sent whole, its binds bound, any rows it answers dropped. The rows it
   * changed, where the database says; `null` where it doesn't. A statement's
   * own COMMIT or ROLLBACK acts as the database makes it, and the run's
   * statements after it are in a transaction again, as with autocommit off.
   */
  step?(sql: string, binds: SqlBind[]): Promise<number | null>;
  /** A linked run's procedure step: the routine called as `call` calls one, for what it changes; any rows dropped, none needed. */
  callStep?(call: ProcedureCall, parts: string[]): Promise<void>;
  /** Commits a writable session's transaction, whatever its statements left open. */
  commit?(): Promise<void>;
  /** Rolls back, and lets the connection go; never throws. */
  close(): Promise<void>;
}

/** How a session opens: read-only, as every run's, or writable, as a linked run's (`linked.ts`). */
export interface SessionOptions {
  writable?: boolean;
  /** A model's Cube Store run: what its plan may read (`cubeStoreScanRefusal`). */
  cubeStore?: CubeStoreScope;
}

/** What a model's Cube Store run may read: its own rollup schema, and Cube Store's catalog where `catalog` is set. */
export interface CubeStoreScope {
  schema: string;
  catalog: boolean;
}

/** Cube Store's catalog: what names every model's tables. */
const CUBESTORE_CATALOG = /^(information_schema|system)\./i;

/** The built-in Iceberg catalog of Cube Store, whose tables a plan names `cubestore.<schema>.<table>`. */
const CUBESTORE_BUILT_IN = /^cubestore\.(?=[^.]+\.[^.]+$)/i;

/** A plan step that reads a table: `Scan …` or, as Cube Store 1.8.49 writes a plan that reads an Iceberg table, `TableScan: …`. */
const SCAN_STEP = /^\s*(?:Scan\s+([^,\s]+)|TableScan:\s+(\S+))/;

/** Any other step whose name says it reads: one this can't tell the table of. */
const OTHER_SCAN_STEP = /^\s*[A-Za-z]*Scan\b/;

/**
 * Why a Cube Store plan reads beyond its model, if it does: each table it
 * scans must be in the model's own rollup schema, or, where the scope allows
 * it, in Cube Store's catalog. A plan names each table it scans as
 * `Scan <schema>.<table>`, in joins, unions and subqueries alike. One that reads an
 * Iceberg table (Cube Store 1.8.49) is written another way, its Cube Store tables
 * too: `TableScan: <name>`, an external table as `cubestore.<schema>.<table>`, also
 * through a view. A name written any other way (quoted, another catalog's), and
 * a step that reads but names no table this can read, are beyond.
 */
export function cubeStoreScanRefusal(plan: string, scope: CubeStoreScope): string | null {
  const names: string[] = [];
  for (const line of plan.split('\n')) {
    const scan = SCAN_STEP.exec(line);
    if (scan) {
      names.push(scan[1] ?? scan[2]);
    } else if (OTHER_SCAN_STEP.test(line)) {
      return `Cube Store's plan reads in a step this can't tell the table of (${line.trim().split(/[\s:,]/)[0]}): a model's Cube Store runs read only its own rollups, in ${scope.schema}`;
    }
  }
  const beyond = names.find((name) => {
    const local = name.replace(CUBESTORE_BUILT_IN, '');
    return !local.startsWith(`${scope.schema}.`) && !(scope.catalog && CUBESTORE_CATALOG.test(local));
  });
  if (beyond === undefined) {
    return null;
  }
  return CUBESTORE_CATALOG.test(beyond.replace(CUBESTORE_BUILT_IN, ''))
    ? `${beyond} names every model's tables, and this deployment reads only a model's own (XCUBE_CUBESTORE_CATALOG=own): list them with GET …/cubestore/tables`
    : `${beyond} isn't this model's: a model's Cube Store runs read only its own rollups, in ${scope.schema}`;
}

/** A step's rows changed, its statements' counts together: `null` where none reported one. */
const sumOf = (counts: (number | null | undefined)[]): number | null => counts
  .reduce<number | null>((sum, n) => (typeof n === 'number' && Number.isFinite(n) ? (sum ?? 0) + n : sum), null);

/** What a procedure's call read beyond its first result set: the result sets it left unread. */
export interface CallOutcome {
  ignoredResultSets: number;
}

/** A call that answered no result set (no cursor opened, no SELECT run). */
const noResultSet = (call: ProcedureCall) => new ProcedureError(
  'procedure_unsupported',
  `"${call.procedure}" answered no result set: it opened no cursor and selected nothing`,
  'no_result_set',
);

/**
 * Refuses a statement a database's own check found not to be one read
 * (BigQuery's dry run, Cube Store's plan): `not_read_only` unless `code`
 * says otherwise (`outside_model`, a Cube Store plan reading beyond its model).
 */
export type Refuse = (message: string, statement: string, reason?: string, code?: 'outside_model') => never;

export type SessionDialect = 'postgres' | 'redshift' | 'mysql' | 'snowflake' | 'bigquery' | 'mssql' | 'oracle' | 'dremio'
  | 'duckdb' | 'clickhouse' | 'trino' | 'athena' | 'cubestore' | 'hive' | 'impala' | 'db2' | 'teradata' | 'tdv';

/** A dialect no case took: the compiler holds every switch over them to all of them. */
function unknownDialect(dialect: never): never {
  throw new Error(`xcube has no SQL runner session for ${String(dialect)}`);
}

const quietly = async (fn: () => unknown) => {
  try {
    await fn();
  } catch {
    // Best effort: the connection goes anyway.
  }
};

const sleep = (ms: number) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/** How many rows to read at a time: 500 for a run (an export's own for one), never more than the cap's one past. */
const batchOf = (rows: RowCollector, maxRows: number, interactive = 500) => Math.max(1, Math.min(rows.fetchRows(interactive), maxRows + 1 - rows.rows.length));

/**
 * PostgreSQL and Redshift: a connection of the run's own, in a read-only
 * transaction with `statement_timeout`, the statement through a cursor (the
 * extended protocol, which takes one statement) read a batch at a time.
 */
async function pgSession(driver: any, dialect: 'postgres' | 'redshift', caps: SqlCaps, writable: boolean): Promise<SqlSession> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
  const Cursor = require('pg-cursor');
  const client = await driver.pool._factory.create();
  let open = true;
  try {
    // UTC, the timeout, and the database's own types, as Cube's driver prepares a connection.
    await driver.prepareConnection(client, { executionTimeout: caps.timeoutMs });
    if (dialect === 'postgres') {
      // The check reads a backslash as a character in a string.
      await client.query('SET standard_conforming_strings = on');
    }
    await client.query(writable ? 'BEGIN' : 'BEGIN READ ONLY');
  } catch (e) {
    await quietly(() => driver.pool._factory.destroy(client));
    throw e;
  }
  const session: SqlSession = {
    async run(sql, rows, binds = []) {
      // `$n` is the n-th: typed in the SQL (`$1::numeric`), but a Text one compared, untyped; its value text or a boolean.
      const values = binds.map((b) => b.value);
      const cursor = client.query(new Cursor(sql, values, { rowMode: 'array', types: { getTypeParser: driver.getTypeParser } }));
      const columnsOf = (result: any) => {
        if (!rows.columns.length && result?.fields) {
          rows.setColumns(result.fields.map((f: any) => ({
            name: f.name,
            type: driver.getPostgresTypeForField?.(f.dataTypeID) ?? `oid ${f.dataTypeID}`,
          })));
        }
      };
      // The columns as soon as the server describes them, before any row: a stop then still has them.
      const describe = cursor.handleRowDescription?.bind(cursor);
      if (describe) {
        cursor.handleRowDescription = (msg: any) => {
          describe(msg);
          columnsOf(msg);
        };
      }
      // Each row as it arrives, not a batch at a time: a stop keeps those read before it.
      let more = true;
      cursor.on('row', (row: unknown[], result: any) => {
        columnsOf(result);
        more = more && rows.add(row);
      });
      try {
        for (;;) {
          const batch = batchOf(rows, caps.maxRows);
          const [read, result] = await new Promise<[unknown[][], any]>((resolve, reject) => {
            cursor.read(batch, (err: Error | null, got: unknown[][], res: any) => (err ? reject(err) : resolve([got, res])));
          });
          columnsOf(result);
          if (!more || read.length < batch) {
            break;
          }
          if (!(await rows.ready())) {
            break;
          }
        }
      } finally {
        await quietly(() => cursor.close());
      }
    },
    async call(this: SqlSession, call: ProcedureCall, parts: string[], rows: RowCollector) {
      if (dialect !== 'postgres') {
        throw new ProcedureError('procedure_unsupported', 'Redshift\'s procedures answer rows only through a cursor xcube doesn\'t read yet', 'redshift');
      }
      const { catalog, schema, name } = pgName(parts);
      const { rows: found } = await client.query(PG_CATALOGUE, [schema, name, catalog]);
      const plan = planPostgres(call, parts, found);
      if (!plan.refcursor) {
        await this.run(plan.sql, rows, plan.binds);
        return { ignoredResultSets: 0 };
      }
      // A function returning a refcursor: its name, then its rows a batch at a time, in this transaction.
      const opened = await client.query({ text: plan.sql, values: plan.binds.map((b) => b.value), rowMode: 'array' });
      const cursorName = opened.rows?.[0]?.[0];
      if (typeof cursorName !== 'string') {
        throw noResultSet(call);
      }
      const quoted = `"${cursorName.replace(/"/g, '""')}"`;
      for (;;) {
        const batch = batchOf(rows, caps.maxRows);
        const read = await client.query({ text: `FETCH FORWARD ${batch} FROM ${quoted}`, rowMode: 'array', types: { getTypeParser: driver.getTypeParser } });
        if (!rows.columns.length && read.fields) {
          rows.setColumns(read.fields.map((f: any) => ({
            name: f.name,
            type: driver.getPostgresTypeForField?.(f.dataTypeID) ?? `oid ${f.dataTypeID}`,
          })));
        }
        if (!read.rows.every((row: unknown[]) => rows.add(row)) || read.rows.length < batch || !(await rows.ready())) {
          break;
        }
      }
      return { ignoredResultSets: 0 };
    },
    async cancel() {
      await quietly(async () => {
        const other = await driver.pool._factory.create();
        try {
          await other.query('SELECT pg_cancel_backend($1)', [client.processID]);
        } finally {
          await quietly(() => driver.pool._factory.destroy(other));
        }
      });
    },
    async close() {
      if (open) {
        open = false;
        await quietly(() => client.query('ROLLBACK'));
        await quietly(() => driver.pool._factory.destroy(client));
      }
    },
  };
  if (writable) {
    session.step = async (sql, binds) => {
      // Without values, the simple protocol: the text runs whole, several statements and all.
      const result = await client.query(binds.length ? { text: sql, values: binds.map((b) => b.value) } : sql);
      // A step's own COMMIT ended the transaction: the next statements are in one again (a warning where one is open).
      await client.query('BEGIN');
      return sumOf((Array.isArray(result) ? result : [result]).map((r: any) => (r?.command === 'SELECT' ? null : r?.rowCount)));
    };
    session.commit = async () => {
      await client.query('COMMIT');
    };
    if (dialect === 'postgres') {
      session.callStep = async (call, parts) => {
        const { catalog, schema, name } = pgName(parts);
        const { rows: found } = await client.query(PG_CATALOGUE, [schema, name, catalog]);
        const plan = planPostgres(call, parts, found, { step: true });
        await client.query({ text: plan.sql, values: plan.binds.map((b) => b.value) });
      };
    }
  }
  return session;
}

/**
 * MySQL: a connection of the run's own, its sql_mode without the modes that
 * change how a string is read, `MAX_EXECUTION_TIME`, and a read-only
 * transaction; the rows streamed, and the connection dropped once enough came.
 */
async function mysqlSession(driver: any, caps: SqlCaps, writable: boolean): Promise<SqlSession> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
  const { Types } = require('mysql2');
  const conn = await driver.pool._factory.create();
  let open = true;
  try {
    await conn.execute('SET time_zone = \'+00:00\'');
    const [{ mode }] = await conn.execute('SELECT @@SESSION.sql_mode AS mode');
    const modes = String(mode ?? '').split(',').filter((m) => m && !['NO_BACKSLASH_ESCAPES', 'ANSI_QUOTES', 'ANSI'].includes(m));
    await conn.execute('SET SESSION sql_mode = ?', [modes.join(',')]);
    try {
      await conn.execute(`SET SESSION MAX_EXECUTION_TIME = ${Math.floor(caps.timeoutMs)}`);
    } catch {
      // MariaDB's, in seconds.
      await conn.execute(`SET SESSION max_statement_time = ${Math.ceil(caps.timeoutMs / 1000)}`);
    }
    // A linked run's: autocommit off, so a statement's own COMMIT leaves the next in a transaction too.
    await conn.execute(writable ? 'SET SESSION autocommit = 0' : 'START TRANSACTION READ ONLY');
  } catch (e) {
    await quietly(() => driver.pool._factory.destroy(conn));
    throw e;
  }
  const drop = () => {
    if (open) {
      open = false;
      conn.destroy();
    }
  };
  return {
    run(sql, rows, binds = []) {
      return new Promise<void>((resolve, reject) => {
        // With values, a prepared statement: the server binds them. It streams as `query` does. Cube's driver
        // puts a promise of `query` in `execute`'s place (MySqlDriver.ts): mysql2's own is its prototype's.
        const options = { sql, rowsAsArray: true, supportBigNumbers: true, bigNumberStrings: true };
        const query = binds.length
          ? Object.getPrototypeOf(conn).execute.call(conn, { ...options, values: binds.map((b) => b.value) })
          : conn.query(options);
        query.on('fields', (fields: any[]) => {
          if (Array.isArray(fields)) {
            rows.setColumns(fields.map((f) => ({ name: f.name, type: Types[f.columnType ?? f.type] ?? null })));
          }
        });
        query.on('result', (row: unknown[]) => {
          if (!rows.add(row)) {
            // Enough: the server stops once it can't send.
            drop();
            resolve();
          }
        });
        query.on('error', (e: Error) => (open ? reject(e) : resolve()));
        query.on('end', () => resolve());
      });
    },
    async describe(sql) {
      // A prepared statement's columns: the server parses it, and runs nothing.
      const statement: any = await new Promise((resolve, reject) => {
        conn.prepare({ sql }, (e: Error | null, prepared: any) => (e ? reject(e) : resolve(prepared)));
      });
      try {
        return (statement.columns ?? []).map((f: any) => ({ name: f.name, type: Types[f.columnType ?? f.type] ?? null }));
      } finally {
        statement.close();
      }
    },
    async call(call, parts, rows) {
      const { schema, name } = mysqlName(parts);
      const plan = planMysql(call, parts, await conn.execute(MYSQL_CATALOGUE, [schema, name]));
      // Each result set the CALL answers starts with its fields; only the first's rows are read.
      let sets = 0;
      await new Promise<void>((resolve, reject) => {
        const options = { sql: plan.sql, rowsAsArray: true, supportBigNumbers: true, bigNumberStrings: true };
        const query = plan.binds.length
          ? Object.getPrototypeOf(conn).execute.call(conn, { ...options, values: plan.binds.map((b) => b.value) })
          : conn.query(options);
        query.on('fields', (fields: any[]) => {
          // The CALL's own status at the end comes without fields: no result set.
          if (!Array.isArray(fields)) {
            return;
          }
          sets += 1;
          if (sets === 1) {
            rows.setColumns(fields.map((f) => ({ name: f.name, type: Types[f.columnType ?? f.type] ?? null })));
          }
        });
        query.on('result', (row: unknown) => {
          // The CALL's own status at the end is no row.
          if (sets === 1 && Array.isArray(row) && !rows.add(row)) {
            drop();
            resolve();
          }
        });
        query.on('error', (e: Error) => (open ? reject(e) : resolve()));
        query.on('end', () => resolve());
      });
      if (!sets) {
        throw noResultSet(call);
      }
      return { ignoredResultSets: sets - 1 };
    },
    ...(!writable ? {} : {
      step(sql: string, binds: SqlBind[]) {
        return new Promise<number | null>((resolve, reject) => {
          const counts: number[] = [];
          const options = { sql, rowsAsArray: true, supportBigNumbers: true, bigNumberStrings: true };
          const query = binds.length
            ? Object.getPrototypeOf(conn).execute.call(conn, { ...options, values: binds.map((b) => b.value) })
            : conn.query(options);
          // Rows are arrays: an object is a statement's own status, with the rows it changed.
          query.on('result', (result: any) => {
            if (result && !Array.isArray(result) && typeof result.affectedRows === 'number') {
              counts.push(result.affectedRows);
            }
          });
          query.on('error', (e: Error) => reject(e));
          query.on('end', () => resolve(sumOf(counts)));
        });
      },
      async callStep(this: SqlSession, call: ProcedureCall, parts: string[]) {
        const { schema, name } = mysqlName(parts);
        const plan = planMysql(call, parts, await conn.execute(MYSQL_CATALOGUE, [schema, name]));
        await this.step!(plan.sql, plan.binds);
      },
      async commit() {
        await conn.execute('COMMIT');
      },
    }),
    async cancel() {
      await quietly(async () => {
        const other = await driver.pool._factory.create();
        try {
          await other.execute(`KILL QUERY ${Number(conn.threadId)}`);
        } finally {
          await quietly(() => driver.pool._factory.destroy(other));
        }
      });
    },
    async close() {
      if (open) {
        await quietly(() => conn.execute('ROLLBACK'));
        open = false;
        await quietly(() => driver.pool._factory.destroy(conn));
      }
    },
  };
}

/** Snowflake: the driver's own connection (its session's `STATEMENT_TIMEOUT_IN_SECONDS`), one statement, rows streamed to the cap. */
async function snowflakeSession(driver: any, caps: SqlCaps, writable: boolean): Promise<SqlSession> {
  const conn = await driver.getConnection();
  let statement: any = null;
  /** One statement (or with `count` 0, a whole script) run to its end: the statement, its rows unread. */
  const execute = (sqlText: string, binds: SqlBind[] = [], count = 1) => new Promise<any>((resolve, reject) => {
    statement = conn.execute({
      sqlText,
      ...(binds.length ? { binds: binds.map((b) => b.value) } : {}),
      streamResult: true,
      parameters: { MULTI_STATEMENT_COUNT: count },
      complete: (err: Error | undefined, stmt: any) => (err ? reject(err) : resolve(stmt)),
    });
  });
  if (writable) {
    try {
      // A linked run's: autocommit off, so a statement's own COMMIT leaves the next in a transaction too.
      await execute('ALTER SESSION SET AUTOCOMMIT = FALSE');
    } catch (e) {
      await quietly(() => driver.release());
      throw e;
    }
  }
  return {
    run(sql, rows, binds = []) {
      return new Promise<void>((resolve, reject) => {
        statement = conn.execute({
          sqlText: sql,
          // `?` by position, each cast in the SQL to its type (`?::NUMBER(38, 2)`).
          ...(binds.length ? { binds: binds.map((b) => b.value) } : {}),
          streamResult: true,
          rowMode: 'array',
          fetchAsString: ['Number', 'Date'],
          parameters: { MULTI_STATEMENT_COUNT: 1 },
          complete: (err: Error | undefined, stmt: any) => {
            if (err) {
              reject(err);
              return;
            }
            rows.setColumns((stmt.getColumns() ?? []).map((c: any) => ({ name: c.getName(), type: String(c.getType()) })));
            const stream = stmt.streamRows({ start: 0, end: caps.maxRows });
            stream.on('data', (row: unknown[]) => {
              if (!rows.add(row)) {
                stream.destroy();
                resolve();
              }
            });
            stream.on('error', reject);
            stream.on('end', () => resolve());
          },
        });
      });
    },
    async cancel() {
      await quietly(() => new Promise<void>((resolve) => {
        if (!statement) {
          resolve();
          return;
        }
        statement.cancel(() => resolve());
      }));
    },
    ...(!writable ? {} : {
      async step(sql: string, binds: SqlBind[]) {
        // A script of several statements runs whole (MULTI_STATEMENT_COUNT 0); its count is its first statement's, if any.
        const stmt = await execute(sql, binds, 0);
        const changed = Number(stmt.getNumUpdatedRows?.());
        return Number.isFinite(changed) && stmt.getNumUpdatedRows?.() !== undefined ? changed : null;
      },
      async commit() {
        await execute('COMMIT');
      },
    }),
    async close() {
      if (writable) {
        await quietly(() => Promise.race([execute('ROLLBACK'), sleep(5000)]));
      }
      await quietly(() => driver.release());
    },
  };
}

/** A value's BigQuery type: NUMERIC holds 29 digits before the point and 9 after; BIGNUMERIC, the rest. */
function bigQueryType(bind: SqlBind): string {
  if (bind.type !== 'number') {
    return { text: 'STRING', date: 'DATE', datetime: 'DATETIME', boolean: 'BOOL' }[bind.type];
  }
  const [whole, part = ''] = String(bind.value).replace('-', '').split('.');
  return whole.length <= 29 && part.length <= 9 ? 'NUMERIC' : 'BIGNUMERIC';
}

/**
 * BigQuery: a dry run first, which must call the statement a SELECT; then
 * the job, with `jobTimeoutMs` (and `maximumBytesBilled` when asked), its
 * results read a page at a time to the cap.
 */
async function bigquerySession(driver: any, caps: SqlCaps, refuse: Refuse): Promise<SqlSession> {
  const bq = driver.bigquery;
  const location = driver.options?.location;
  let job: any = null;
  // Named `@p1`, each with its type: on the dry run too, which must see the statement as it runs.
  const boundOf = (binds: SqlBind[]) => (binds.length ? {
    params: Object.fromEntries(binds.map((b) => [b.id, b.value])),
    types: Object.fromEntries(binds.map((b) => [b.id, bigQueryType(b)])),
  } : {});
  return {
    async describe(sql, binds) {
      // The dry run's schema: free, and nothing runs. A wrapped run would bill what it scans.
      const [dry] = await bq.createQueryJob({
        query: sql, dryRun: true, useLegacySql: false, location, ...boundOf(binds),
      });
      const type = dry?.metadata?.statistics?.query?.statementType;
      if (type !== 'SELECT') {
        refuse(`BigQuery's dry run reads the statement as ${String(type ?? 'unknown')}: only a SELECT runs here`, String(type ?? 'unknown').toLowerCase());
      }
      const fields: any[] | undefined = dry?.metadata?.statistics?.query?.schema?.fields;
      if (!Array.isArray(fields)) {
        throw new DescribeUnsupported('BigQuery\'s dry run gave no schema for this statement');
      }
      return fields.map((f) => ({ name: f.name, type: f.type ?? null }));
    },
    async run(sql, rows, binds = []) {
      const bound = boundOf(binds);
      const [dry] = await bq.createQueryJob({
        query: sql, dryRun: true, useLegacySql: false, location, ...bound,
      });
      const type = dry?.metadata?.statistics?.query?.statementType;
      if (type !== 'SELECT') {
        refuse(`BigQuery's dry run reads the statement as ${String(type ?? 'unknown')}: only a SELECT runs here`, String(type ?? 'unknown').toLowerCase());
      }
      [job] = await bq.createQueryJob({
        query: sql,
        useLegacySql: false,
        location,
        ...bound,
        jobTimeoutMs: String(caps.timeoutMs),
        ...(caps.maxBytesBilled ? { maximumBytesBilled: String(caps.maxBytesBilled) } : {}),
      });
      let pageToken: string | undefined;
      do {
        const [page, next, response] = await job.getQueryResults({
          maxResults: batchOf(rows, caps.maxRows), pageToken, autoPaginate: false, timeoutMs: caps.timeoutMs, wrapIntegers: true,
        });
        const fields: any[] = response?.schema?.fields ?? [];
        if (!rows.columns.length) {
          rows.setColumns(fields.map((f) => ({ name: f.name, type: f.type ?? null })));
        }
        if (!(page ?? []).every((row: any) => rows.add(fields.map((f) => row[f.name])))) {
          return;
        }
        pageToken = next?.pageToken;
        if (pageToken && !(await rows.ready())) {
          return;
        }
      } while (pageToken);
    },
    async cancel() {
      await quietly(() => job?.cancel());
    },
    async close() {
      await quietly(() => driver.release?.());
    },
  };
}

// eslint-disable-next-line global-require
const mssqlTypes = () => require('mssql');

/**
 * SQL Server: the run's own pool of one, `requestTimeout`, the statement in a
 * transaction that is always rolled back; its rows streamed to the cap.
 */
async function mssqlSession(driver: any, writable: boolean): Promise<SqlSession> {
  const pool = await driver.initialConnectPromise;
  const transaction = pool.transaction();
  try {
    await transaction.begin();
  } catch (e) {
    await quietly(() => driver.release());
    throw e;
  }
  let request: any = null;
  // SQL Server rolled the transaction back itself (a statement's ROLLBACK, XACT_ABORT): the connection is gone from the run.
  let ended = false;
  if (writable) {
    transaction.on('rollback', (aborted: boolean) => {
      ended = ended || aborted;
    });
  }
  let committed = false;
  /**
   * A step's statement or call, on the run's transaction: its rows read
   * past, its counts summed. Error 266, the transaction count changed by a
   * BEGIN or COMMIT TRAN inside sp_executesql (where values bind), is the
   * statement acting on the transaction as it would in a batch, not a failure.
   */
  const stepRequest = (send: (req: any) => void, tolerate266: boolean) => new Promise<number | null>((resolve, reject) => {
    if (ended) {
      reject(new Error('SQL Server rolled back the run\'s transaction before this step: a statement ended it'));
      return;
    }
    const counts: number[] = [];
    const errors: any[] = [];
    request = transaction.request();
    request.stream = true;
    request.on('rowsaffected', (n: number) => counts.push(n));
    request.on('error', (e: any) => errors.push(e));
    request.on('done', () => {
      const failed = errors.find((e) => !(tolerate266 && e?.number === 266));
      if (failed) {
        reject(failed);
      } else {
        resolve(sumOf(counts));
      }
    });
    send(request);
  });
  /** After a step: in a transaction again, should a statement's own COMMIT have ended the run's. */
  const stillInTransaction = async () => {
    if (ended) {
      throw new Error('A statement of the step rolled back the run\'s transaction: SQL Server ended it, and everything before it was undone');
    }
    await transaction.request().batch('IF @@TRANCOUNT = 0 BEGIN TRANSACTION');
  };
  /** A routine's kind and parameters, from its database's catalogue (`mssqlCatalogue`). */
  const mssqlRoutine = async (call: ProcedureCall, parts: string[]): Promise<MssqlParameter[]> => {
    const types = mssqlTypes();
    const { catalog, schema, name } = mssqlName(parts);
    const lookup = transaction.request();
    lookup.input('schema', types.NVarChar(128), schema);
    lookup.input('name', types.NVarChar(128), name);
    try {
      return (await lookup.query(mssqlCatalogue(catalog))).recordset ?? [];
    } catch (e) {
      throw mssqlCatalogueRefused(call, catalog, e) ?? e;
    }
  };
  return {
    run(sql, rows, binds = []) {
      return new Promise<void>((resolve, reject) => {
        let stopped = false;
        let sets = 0;
        request = transaction.request();
        request.stream = true;
        request.arrayRowMode = true;
        // Named `@p1`: text as NVARCHAR (a number or a date cast in the SQL), a boolean as BIT.
        for (const bind of binds) {
          request.input(bind.id, bind.type === 'boolean' ? mssqlTypes().Bit : mssqlTypes().NVarChar(mssqlTypes().MAX), bind.value);
        }
        // The request ends once SQL Server takes the cancel: only then may the transaction roll back.
        const stop = () => {
          stopped = true;
          request.cancel();
        };
        request.on('recordset', (columns: any) => {
          sets += 1;
          if (sets > 1) {
            // A second result: not the one statement checked.
            stop();
            return;
          }
          const list: any[] = Array.isArray(columns) ? columns : Object.values(columns ?? {});
          rows.setColumns(list.map((c) => ({ name: c.name, type: c.type?.declaration ?? c.type?.name ?? null })));
        });
        request.on('row', (row: unknown[]) => {
          if (!stopped && !rows.add(row)) {
            stop();
          }
        });
        // A request settles at `done`, after its error: the transaction can't roll back while it is in progress.
        let failed: Error | null = null;
        request.on('error', (e: Error) => {
          failed = stopped ? null : failed ?? e;
        });
        request.on('done', () => (failed ? reject(failed) : resolve()));
        request.query(sql);
      });
    },
    async describe(sql, binds) {
      const types = mssqlTypes();
      // Its values declared as the runs bind them: text as NVARCHAR(MAX), a boolean as BIT.
      const declared = binds.map((b) => `@${b.id} ${b.type === 'boolean' ? 'bit' : 'nvarchar(max)'}`).join(', ');
      const describing = transaction.request();
      describing.input('tsql', types.NVarChar(types.MAX), sql);
      describing.input('params', types.NVarChar(types.MAX), declared || null);
      let found: any[];
      try {
        found = (await describing.query('EXEC sp_describe_first_result_set @tsql = @tsql, @params = @params')).recordset ?? [];
      } catch (e: any) {
        // A temp table, dynamic SQL: SQL Server can't tell its columns without running it.
        throw new DescribeUnsupported(`SQL Server can't describe this statement without running it: ${String(e?.message ?? e)}`);
      }
      // Each type as a run names it (`nvarchar`, not `nvarchar(50)`).
      return found.filter((c) => !c.is_hidden).map((c) => ({
        name: c.name ?? '',
        type: typeof c.system_type_name === 'string' ? c.system_type_name.replace(/\(.*\)$/, '') : null,
      }));
    },
    async call(this: SqlSession, call: ProcedureCall, parts: string[], rows: RowCollector) {
      const types = mssqlTypes();
      const plan = planMssql(call, parts, await mssqlRoutine(call, parts));
      if (plan.kind === 'sql') {
        await this.run(plan.sql, rows, plan.binds);
        return { ignoredResultSets: 0 };
      }
      // Every result set is read to the end, the first's rows kept: the procedure runs to its end.
      let sets = 0;
      await new Promise<void>((resolve, reject) => {
        let stopped = false;
        request = transaction.request();
        request.stream = true;
        request.arrayRowMode = true;
        // Text SQL Server converts to each parameter's own type, as a CAST would; a boolean as BIT.
        for (const input of plan.inputs) {
          request.input(input.name, input.bit ? types.Bit : types.NVarChar(types.MAX), input.value);
        }
        for (const output of plan.outputs) {
          request.output(output, types.NVarChar(types.MAX));
        }
        request.on('recordset', (columns: any) => {
          sets += 1;
          if (sets === 1) {
            const list: any[] = Array.isArray(columns) ? columns : Object.values(columns ?? {});
            rows.setColumns(list.map((c) => ({ name: c.name, type: c.type?.declaration ?? c.type?.name ?? null })));
          }
        });
        request.on('row', (row: unknown[]) => {
          if (sets === 1 && !stopped && !rows.add(row)) {
            stopped = true;
            request.cancel();
          }
        });
        let failed: Error | null = null;
        request.on('error', (e: Error) => {
          failed = stopped ? null : failed ?? e;
        });
        request.on('done', () => (failed ? reject(failed) : resolve()));
        request.execute(plan.procedure);
      });
      if (!sets) {
        throw noResultSet(call);
      }
      return { ignoredResultSets: sets - 1 };
    },
    async cancel() {
      await quietly(() => request?.cancel());
    },
    ...(!writable ? {} : {
      async step(sql: string, binds: SqlBind[]) {
        const types = mssqlTypes();
        const changed = await stepRequest((req) => {
          for (const bind of binds) {
            req.input(bind.id, bind.type === 'boolean' ? types.Bit : types.NVarChar(types.MAX), bind.value);
          }
          // Without values, a batch: the text runs whole, as SQL Server runs one. With them, sp_executesql.
          if (binds.length) {
            req.query(sql);
          } else {
            req.batch(sql);
          }
        }, binds.length > 0);
        await stillInTransaction();
        return changed;
      },
      async callStep(this: SqlSession, call: ProcedureCall, parts: string[]) {
        const types = mssqlTypes();
        const plan = planMssql(call, parts, await mssqlRoutine(call, parts));
        if (plan.kind === 'sql') {
          await this.step!(plan.sql, plan.binds);
          return;
        }
        await stepRequest((req) => {
          for (const input of plan.inputs) {
            req.input(input.name, input.bit ? types.Bit : types.NVarChar(types.MAX), input.value);
          }
          for (const output of plan.outputs) {
            req.output(output, types.NVarChar(types.MAX));
          }
          req.execute(plan.procedure);
        }, false);
        await stillInTransaction();
      },
      async commit() {
        // What the statements left open (a BEGIN TRAN without its COMMIT) commits with the run's.
        await transaction.request().batch('WHILE @@TRANCOUNT > 1 COMMIT TRANSACTION');
        await transaction.commit();
        committed = true;
      },
    }),
    async close() {
      // Closing the pool drops the connection, and SQL Server rolls back whatever is left.
      if (!committed && !ended) {
        await quietly(() => Promise.race([transaction.rollback(), sleep(5000)]));
      }
      await quietly(() => driver.release());
    },
  };
}

/** Oracle's rows per round trip for a run (an export's own for one). */
const ORACLE_FETCH = 100;

/**
 * Oracle: a connection of the run's own with `callTimeout`, in a read-only
 * transaction, the rows read from a result set to the cap (Cube's driver has
 * no stream, and caps every query at 100,000 rows in memory).
 */
async function oracleSession(driver: any, caps: SqlCaps, writable: boolean): Promise<SqlSession> {
  const { db } = driver;
  const conn = await driver.pool._factory.create();
  try {
    conn.callTimeout = caps.timeoutMs;
    // UTC, as every run's session is: a zoneless date and time is read so against an instant.
    await conn.execute('ALTER SESSION SET TIME_ZONE = \'UTC\'');
    if (!writable) {
      await conn.execute('SET TRANSACTION READ ONLY');
    }
  } catch (e) {
    await quietly(() => conn.close());
    throw e;
  }
  /** Named `:p1`: text (a number or a date converted in the SQL), a boolean as BOOLEAN. */
  const bound = (binds: SqlBind[]) => Object.fromEntries(binds.map((b) => [b.id, {
    dir: db.BIND_IN, type: b.type === 'boolean' ? db.DB_TYPE_BOOLEAN : db.STRING, val: b.value,
  }]));
  return {
    unbindable(binds) {
      // A boolean binds into SQL only from Oracle Database 23ai, whose SQL has BOOLEAN.
      return binds.some((b) => b.type === 'boolean') && Number(conn.oracleServerVersion ?? 0) < 2300000000
        ? `Oracle binds a Boolean into SQL only from Oracle Database 23ai; this one is ${conn.oracleServerVersionString ?? 'older'}`
        : null;
    },
    async run(sql, rows, binds = []) {
      // Named `:p1`: text (a number or a date converted in the SQL), a boolean as BOOLEAN.
      const values = Object.fromEntries(binds.map((b) => [b.id, {
        dir: db.BIND_IN, type: b.type === 'boolean' ? db.DB_TYPE_BOOLEAN : db.STRING, val: b.value,
      }]));
      // An export's first batch: the size its rows are read in from the database.
      const fetch = Math.max(1, rows.fetchRows(ORACLE_FETCH));
      const result = await conn.execute(sql, values, {
        resultSet: true,
        outFormat: db.OUT_FORMAT_ARRAY,
        // One round trip per read: a stop loses at most the fetch it interrupts.
        fetchArraySize: fetch,
        prefetchRows: fetch,
        fetchTypeHandler: (meta: any) => {
          if (meta.dbType === db.DB_TYPE_CLOB || meta.dbType === db.DB_TYPE_NCLOB) {
            return { type: db.STRING };
          }
          return meta.dbType === db.DB_TYPE_BLOB ? { type: db.BUFFER } : undefined;
        },
      });
      rows.setColumns((result.metaData ?? []).map((m: any) => ({ name: m.name, type: m.dbTypeName ?? null })));
      const set = result.resultSet;
      try {
        for (;;) {
          const batch = batchOf(rows, caps.maxRows, ORACLE_FETCH);
          const read: unknown[][] = await set.getRows(batch);
          if (!read.every((row) => rows.add(row)) || read.length < batch) {
            break;
          }
          if (!(await rows.ready())) {
            break;
          }
        }
      } finally {
        await quietly(() => set.close());
      }
    },
    async describe(sql) {
      // Parsed by the server, never executed: its select list's columns.
      const info = await conn.getStatementInfo(sql);
      return (info.metaData ?? []).map((m: any) => ({ name: m.name, type: m.dbTypeName ?? null }));
    },
    async call(call, parts, rows) {
      const { owner, name } = oracleName(parts);
      const named = { owner, name };
      const asObjects = { outFormat: db.OUT_FORMAT_OBJECT };
      const kind = (await conn.execute(ORACLE_KIND, named, asObjects)).rows?.[0]?.OBJECT_TYPE ?? null;
      const found = kind ? (await conn.execute(ORACLE_ARGUMENTS, named, asObjects)).rows ?? [] : [];
      const plan = planOracle(call, parts, kind, found);
      // In PL/SQL a Boolean binds on every version; Spotfire's long text as a CLOB.
      const typeOf = (b: SqlBind) => {
        if (b.type === 'boolean') {
          return db.DB_TYPE_BOOLEAN;
        }
        return plan.lobs.has(b.id) ? db.CLOB : db.STRING;
      };
      const values: Record<string, unknown> = Object.fromEntries(plan.binds.map((b) => [b.id, { dir: db.BIND_IN, type: typeOf(b), val: b.value }]));
      plan.cursors.forEach((c) => {
        values[c] = { dir: db.BIND_OUT, type: db.CURSOR };
      });
      plan.outs.forEach((o) => {
        values[o] = { dir: db.BIND_OUT, type: db.STRING, maxSize: 32767 };
      });
      const fetch = Math.max(1, rows.fetchRows(ORACLE_FETCH));
      const result = await conn.execute(plan.sql, values, {
        resultSet: true,
        outFormat: db.OUT_FORMAT_ARRAY,
        fetchArraySize: fetch,
        prefetchRows: fetch,
        fetchTypeHandler: (meta: any) => {
          if (meta.dbType === db.DB_TYPE_CLOB || meta.dbType === db.DB_TYPE_NCLOB) {
            return { type: db.STRING };
          }
          return meta.dbType === db.DB_TYPE_BLOB ? { type: db.BUFFER } : undefined;
        },
      });
      // The cursors it opened, the result's first, then any it returned implicitly (DBMS_SQL.RETURN_RESULT).
      const sets: any[] = [...plan.cursors.map((c) => result.outBinds?.[c]).filter(Boolean), ...(result.implicitResults ?? [])];
      const [set, ...rest] = sets;
      await Promise.all(rest.map((other) => quietly(() => other.close())));
      if (!set) {
        throw noResultSet(call);
      }
      rows.setColumns((set.metaData ?? []).map((m: any) => ({ name: m.name, type: m.dbTypeName ?? null })));
      try {
        for (;;) {
          const batch = batchOf(rows, caps.maxRows, ORACLE_FETCH);
          const read: unknown[][] = await set.getRows(batch);
          if (!read.every((row) => rows.add(row)) || read.length < batch || !(await rows.ready())) {
            break;
          }
        }
      } finally {
        await quietly(() => set.close());
      }
      return { ignoredResultSets: rest.length };
    },
    async cancel() {
      await quietly(() => conn.break());
    },
    ...(!writable ? {} : {
      async step(sql: string, binds: SqlBind[]) {
        // A statement, or a PL/SQL block, whole; a result set it opens is closed unread.
        const result = await conn.execute(sql, bound(binds), { autoCommit: false, resultSet: true });
        await quietly(() => result.resultSet?.close());
        return typeof result.rowsAffected === 'number' ? result.rowsAffected : null;
      },
      async callStep(call: ProcedureCall, parts: string[]) {
        const { owner, name } = oracleName(parts);
        const named = { owner, name };
        const asObjects = { outFormat: db.OUT_FORMAT_OBJECT };
        const kind = (await conn.execute(ORACLE_KIND, named, asObjects)).rows?.[0]?.OBJECT_TYPE ?? null;
        const found = kind ? (await conn.execute(ORACLE_ARGUMENTS, named, asObjects)).rows ?? [] : [];
        const plan = planOracle(call, parts, kind, found);
        // In PL/SQL a Boolean binds on every version; Spotfire's long text as a CLOB.
        const typeOf = (b: SqlBind) => {
          if (b.type === 'boolean') {
            return db.DB_TYPE_BOOLEAN;
          }
          return plan.lobs.has(b.id) ? db.CLOB : db.STRING;
        };
        const values: Record<string, unknown> = Object.fromEntries(plan.binds.map((b) => [b.id, { dir: db.BIND_IN, type: typeOf(b), val: b.value }]));
        plan.cursors.forEach((c) => {
          values[c] = { dir: db.BIND_OUT, type: db.CURSOR };
        });
        plan.outs.forEach((o) => {
          values[o] = { dir: db.BIND_OUT, type: db.STRING, maxSize: 32767 };
        });
        const result = await conn.execute(plan.sql, values, { autoCommit: false });
        // Its cursors, and any result it returned implicitly, closed unread.
        const sets: any[] = [...plan.cursors.map((c) => result.outBinds?.[c]).filter(Boolean), ...(result.implicitResults ?? [])];
        await Promise.all(sets.map((set) => quietly(() => set.close())));
      },
      async commit() {
        await conn.commit();
      },
    }),
    async close() {
      await quietly(() => conn.rollback());
      await quietly(() => conn.close());
    },
  };
}

/**
 * Dremio: its job API. The job runs; xcube reads its results a page of 500
 * at a time, only to the cap (Cube's driver reads every page), and cancels
 * the job when the clock runs out.
 */
async function dremioSession(driver: any): Promise<SqlSession> {
  await driver.getToken();
  let jobId: string | null = null;
  let stopping = false;
  return {
    async run(sql, rows) {
      jobId = await driver.executeQuery(sql);
      let job: any = null;
      for (let i = 0; !job; i++) {
        if (stopping) {
          throw new Error('stopped');
        }
        job = await driver.getJobStatus(jobId);
        if (!job) {
          await sleep(Math.min(1000, 100 * (i + 1)));
        }
      }
      for (let offset = 0; ; offset += 500) {
        const { data } = await driver.getJobResults(jobId, 500, offset);
        const schema: any[] = data?.schema ?? [];
        if (!rows.columns.length) {
          rows.setColumns(schema.map((f) => ({ name: f.name, type: f.type?.name ?? null })));
        }
        const page: any[] = data?.rows ?? [];
        if (!page.every((row) => rows.add(schema.map((f) => row[f.name])))) {
          return;
        }
        if (page.length < 500 || offset + 500 >= Number(job.rowCount ?? 0)) {
          return;
        }
      }
    },
    async cancel() {
      stopping = true;
      await quietly(() => jobId && driver.restDremioQuery('post', `/job/${jobId}/cancel`));
    },
    async close() {
      await quietly(() => driver.release?.());
    },
  };
}

/** One JSON object a line, each marked: the columns (`meta`), a row, progress, or the error that ended the query (ClickHouse 25.4 on). */
const CLICKHOUSE_FORMAT = 'JSONCompactEachRowWithProgress';

/** Before ClickHouse 25.4: the names, the types, then the rows; an error after them comes as text, or as a row of its text. */
const CLICKHOUSE_OLDER_FORMAT = 'JSONCompactEachRowWithNamesAndTypes';

/** ClickHouse's text of an error, as it writes one into a result. */
const CLICKHOUSE_ERROR = /^Code: \d+\. DB::Exception: [\s\S]*\(version [^)]*\)\s*$/;

/** An error ClickHouse wrote into the result: its code and name kept, as its client's errors have them. */
function clickhouseError(text: string): Error {
  return Object.assign(new Error(text.trim()), {
    code: /^Code: (\d+)\./.exec(text)?.[1],
    type: /\(([A-Z][A-Z0-9_]+)\)(?: \(version .*\))?\s*$/.exec(text.trim())?.[1],
  });
}

/** A run's settings, sent with its query: read-only, the caps (AC-1039), unmatched join cells as null (AC-1041), and values JSON carries whole. */
export function clickhouseRunSettings(caps: SqlCaps, format: string): Record<string, string | number> {
  return {
    // First: a read-only query, whose settings may still be set (a login at readonly=1 can't run Cube's queries either).
    readonly: 2,
    default_format: format,
    // UTC, as every run's session is: a DateTime64 parameter, which has no zone, is read so.
    session_timezone: 'UTC',
    max_execution_time: Math.max(1, Math.ceil(caps.timeoutMs / 1000)),
    max_result_rows: caps.maxRows + 1,
    result_overflow_mode: 'break',
    // The query stops on ClickHouse when its request is let go, which needs no grant (KILL QUERY reads system.processes).
    cancel_http_readonly_queries_on_client_close: 1,
    join_use_nulls: 1,
    date_time_output_format: 'iso',
    output_format_json_quote_decimals: 1,
    output_format_json_quote_64bit_integers: 1,
    http_write_exception_in_output_format: 1,
  };
}

/**
 * ClickHouse: its HTTP interface, on the run's own client. The statement
 * goes as it is, its parameters as ClickHouse's query parameters, with the
 * caps as settings; its result is read a line at a time, only to the cap, and
 * let go of there, which stops the query on ClickHouse.
 */
async function clickhouseSession(driver: any, caps: SqlCaps): Promise<SqlSession> {
  const queryId = randomUUID();
  const abort = new AbortController();
  let response: any = null;
  return {
    async run(sql, rows, binds = []) {
      const exec = (format: string) => driver.client.exec({
        query: sql,
        query_id: queryId,
        query_params: Object.fromEntries(binds.map((b) => [b.id, b.value])),
        clickhouse_settings: clickhouseRunSettings(caps, format),
        abort_signal: abort.signal,
      });
      let format = CLICKHOUSE_FORMAT;
      let result: any;
      try {
        result = await exec(format);
      } catch (e: any) {
        if (String(e?.code) !== '73' && e?.type !== 'UNKNOWN_FORMAT') {
          throw e;
        }
        format = CLICKHOUSE_OLDER_FORMAT;
        result = await exec(format);
      }
      response = result.stream;
      response.setEncoding('utf8');

      let names: string[] | null = null;
      const take = (text: string): boolean => {
        let message: any;
        try {
          message = JSON.parse(text);
        } catch {
          throw clickhouseError(text);
        }
        if (format === CLICKHOUSE_FORMAT) {
          if (message?.exception !== undefined) {
            throw clickhouseError(String(message.exception));
          }
          if (Array.isArray(message?.meta)) {
            rows.setColumns(message.meta.map((c: any) => ({ name: String(c.name), type: c.type == null ? null : String(c.type) })));
          }
          return Array.isArray(message?.row) ? rows.add(message.row) : true;
        }
        if (!Array.isArray(message)) {
          throw clickhouseError(text);
        }
        if (!names) {
          names = message.map(String);
        } else if (!rows.columns.length) {
          rows.setColumns(names.map((name, i) => ({ name, type: String(message[i]) })));
        } else if (message.length !== names.length || (message.length === 1 && typeof message[0] === 'string' && CLICKHOUSE_ERROR.test(message[0]))) {
          throw clickhouseError(message.length === 1 ? String(message[0]) : text);
        } else {
          return rows.add(message);
        }
        return true;
      };

      let pending = '';
      // Leaving the loop early destroys the response: ClickHouse cancels the query as it next writes.
      for await (const chunk of response) {
        pending += chunk;
        for (let nl = pending.indexOf('\n'); nl !== -1; nl = pending.indexOf('\n')) {
          const text = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          if (text.trim() && !take(text)) {
            return;
          }
        }
      }
      if (pending.trim()) {
        take(pending);
      }
    },
    async cancel() {
      abort.abort();
      response?.destroy();
      // Where the user may, on ClickHouse too: a query that writes nothing yet notices its request gone only as it checks.
      await quietly(async () => {
        const killer = driver.createClient(1);
        try {
          await killer.command({ query: 'KILL QUERY WHERE query_id = {id:String} ASYNC', query_params: { id: queryId } });
        } finally {
          await killer.close();
        }
      });
    },
    async close() {
      response?.destroy();
    },
  };
}

/**
 * Trino: its client protocol, through the run's own client. The statement
 * goes with `query_max_run_time` at the run's time cap, and its result is
 * read a page at a time, only to the cap. At the cap, at the time cap or on
 * a cancel, the query is killed by its id; the client stops polling as it
 * next would. Trino has no read-only transaction its client can hold: the
 * check (`classify.ts`) and the user's grants are the guard.
 */
async function trinoSession(driver: any, caps: SqlCaps): Promise<SqlSession> {
  const { client } = driver;
  const seconds = Math.max(1, Math.ceil(caps.timeoutMs / 1000));
  let queryId: string | null = null;
  let stopping = false;
  const kill = () => new Promise<void>((resolve) => {
    if (!queryId) {
      resolve();
      return;
    }
    client.kill(queryId, () => resolve());
  });
  return {
    run(sql, rows) {
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const settle = (e?: unknown) => {
          if (!settled) {
            settled = true;
            if (e) {
              reject(trinoError(e));
            } else {
              resolve();
            }
          }
        };
        const columnsOf = (columns: any[]) => {
          if (!rows.columns.length && Array.isArray(columns)) {
            rows.setColumns(columns.map((c) => ({ name: String(c.name), type: c.type == null ? null : String(c.type) })));
          }
        };
        client.execute({
          query: sql,
          catalog: driver.config.catalog,
          schema: driver.config.schema,
          session: `query_max_run_time=${seconds}s`,
          // UTC, as every run's session is: a TIMESTAMP literal is read so against an instant.
          timezone: 'UTC',
          // The client's own clock, behind the run's: it kills the query too.
          timeout: seconds + 30,
          cancel: () => stopping || settled,
          state: (_error: unknown, id: string) => {
            queryId = id ?? queryId;
            if (stopping) {
              kill();
            }
          },
          columns: (_error: unknown, columns: any[]) => columnsOf(columns),
          data: (_error: unknown, data: unknown[][], columns: any[]) => {
            if (settled) {
              return;
            }
            columnsOf(columns);
            if (!(data ?? []).every((row) => rows.add(row))) {
              settle();
              kill();
            }
          },
          success: () => settle(),
          error: (e: unknown) => settle(e),
        });
      });
    },
    async cancel() {
      stopping = true;
      await quietly(kill);
    },
    async close() {
      await quietly(() => driver.release?.());
    },
  };
}

/**
 * Whether an Athena result page's first row is its header: a SELECT's first
 * page starts with its columns' names, as a row of strings.
 */
const isHeader = (row: any, columns: SqlColumn[]) => {
  const cells: any[] = row?.Data ?? [];
  return cells.length === columns.length && cells.every((cell, i) => cell?.VarCharValue === columns[i].name);
};

/**
 * Athena: its API, through the driver's own client. The query starts in the
 * connection's workgroup and catalog, is polled until it ends, and its
 * result is read a page (at most 1,000 rows) at a time, only to the cap. At
 * the time cap or on a cancel it is stopped by its id (StopQueryExecution).
 * Athena has no read-only transaction: the check (`classify.ts`) and the
 * role's grants are the guard. Every value comes as a string, or null.
 */
async function athenaSession(driver: any, caps: SqlCaps): Promise<SqlSession> {
  const { athena, config } = driver;
  let queryId: string | undefined;
  let stopping = false;
  const stop = async () => {
    if (queryId) {
      await athena.stopQueryExecution({ QueryExecutionId: queryId });
    }
  };
  return {
    async run(sql, rows) {
      ({ QueryExecutionId: queryId } = await athena.startQueryExecution({
        QueryString: sql,
        WorkGroup: config.workGroup,
        ResultConfiguration: { OutputLocation: config.S3OutputLocation },
        QueryExecutionContext: { Catalog: config.catalog, ...(config.database ? { Database: config.database } : {}) },
      }));
      if (stopping) {
        // Cancelled while it started: stopped now it has an id.
        await quietly(stop);
        return;
      }
      for (let i = 0; ; i++) {
        const { QueryExecution: execution } = await athena.getQueryExecution({ QueryExecutionId: queryId });
        const status = execution?.Status ?? {};
        if (status.State === 'SUCCEEDED' || stopping) {
          break;
        }
        if (status.State === 'FAILED' || status.State === 'CANCELLED') {
          throw Object.assign(new Error(status.StateChangeReason ?? status.AthenaError?.ErrorMessage ?? `Athena's query was ${status.State.toLowerCase()}`), {
            code: status.AthenaError?.ErrorType,
          });
        }
        await sleep(Math.min(1000, 100 * 2 ** i));
      }
      let first = true;
      let NextToken: string | undefined;
      while (!stopping) {
        const page = await athena.getQueryResults({
          QueryExecutionId: queryId,
          // One past the cap, and the header on the first page.
          MaxResults: Math.min(1000, caps.maxRows + 1 - rows.rows.length + (first ? 1 : 0)),
          NextToken,
        });
        let data: any[] = page.ResultSet?.Rows ?? [];
        if (first) {
          const info: any[] = page.ResultSet?.ResultSetMetadata?.ColumnInfo ?? [];
          rows.setColumns(info.map((c) => ({ name: String(c.Name ?? c.Label), type: c.Type == null ? null : String(c.Type) })));
          if (isHeader(data[0], rows.columns)) {
            data = data.slice(1);
          }
          first = false;
        }
        for (const row of data) {
          if (stopping || !rows.add((row.Data ?? []).map((cell: any) => cell?.VarCharValue ?? null))) {
            return;
          }
        }
        ({ NextToken } = page);
        if (!NextToken) {
          return;
        }
      }
    },
    async cancel() {
      stopping = true;
      await quietly(stop);
    },
    async close() {
      await quietly(() => driver.release?.());
    },
  };
}

/**
 * DuckDB: a connection of the run's own on its instance, held in the pod's
 * pool (`DuckdbPool`) for as long as the run is: it waits for a place as long
 * as the run may take. The statement streams, with its binds as `$n`, and is
 * read a chunk (2,048 rows) at a time, only to the cap; at the time cap or on
 * a cancel it is interrupted. DuckDB has no read-only transaction for a
 * source it reads: its instance is (`duckdb.ts`), with the pod's files and
 * the network out of reach and its configuration locked, beside the check
 * (`classify.ts`). Values come as DuckDB's JSON: big numbers and decimals as
 * strings, times as text.
 */
/**
 * wechart's engine: one call per statement, asked for one row past the cap,
 * with the run's time cap as the engine's own; a cancel stops it there by its id.
 */
async function engineSession(driver: EngineDriver, caps: SqlCaps): Promise<SqlSession> {
  let running: ReturnType<EngineDriver['run']> | null = null;
  return {
    async run(sql, rows, binds = []) {
      running = driver.run(sql, binds.map((b) => b.value), { timeoutMs: caps.timeoutMs, maxRows: caps.maxRows + 1 });
      const answer = await running;
      rows.setColumns(answer.columns.map((c) => ({ name: c.name, type: c.type || null })));
      for (const row of answer.rows) {
        if (!rows.add(row)) {
          return;
        }
      }
    },
    async cancel() {
      await quietly(() => running?.cancel());
    },
    async close() {
      await quietly(() => running?.cancel());
      await quietly(() => driver.release());
    },
  };
}

async function duckdbSession(driver: any, caps: SqlCaps): Promise<SqlSession> {
  const { JsonDuckDBValueConverter } = duckdbApi();
  const lease = await driver.lease(caps.timeoutMs);
  const { connection } = lease;
  let stopping = false;
  // The last run, settled: never rejected.
  let running: Promise<void> = Promise.resolve();
  const read = async (sql: string, rows: RowCollector, binds: SqlBind[]) => {
    const result = await connection.stream(sql, binds.map((b) => b.value));
    const types = result.columnTypes();
    rows.setColumns(result.columnNames().map((name: string, i: number) => ({ name, type: String(types[i]) })));
    while (!stopping) {
      const chunk = await result.fetchChunk();
      if (!chunk || chunk.rowCount === 0) {
        return;
      }
      for (const row of chunk.convertRows(JsonDuckDBValueConverter)) {
        if (stopping || !rows.add(row)) {
          return;
        }
      }
    }
  };
  return {
    run(sql, rows, binds = []) {
      const run = read(sql, rows, binds);
      running = run.then(() => undefined, () => undefined);
      return run;
    },
    async cancel() {
      stopping = true;
      await quietly(() => connection.interrupt());
    },
    async close() {
      // Closed under a fetch, DuckDB frees the statement its worker runs, which then
      // deadlocks (and the pod's exit with it): a run is stopped, and waited for, first.
      stopping = true;
      await quietly(() => connection.interrupt());
      await running;
      await quietly(() => lease.done());
    },
  };
}

/**
 * Hive, Spark's Thrift server and Impala (HiveServer2's protocol): a connection of
 * the run's own, the statement started asynchronously with the server's own
 * time limit (Hive's `queryTimeout`, Impala's `EXEC_TIME_LIMIT_S`), polled to its end, and its rows fetched a
 * batch at a time. There is no read-only session: the check (`classify.ts`)
 * and the account's grants are the guard. A cancel is CancelOperation.
 */
async function hiveSession(driver: HiveDriver, caps: SqlCaps): Promise<SqlSession> {
  const connection = await driver.openConnection();
  const seconds = Math.max(1, Math.ceil(caps.timeoutMs / 1000));
  let op: HiveOperation | null = null;
  let stopping = false;
  return {
    async run(statement, rows) {
      // Where the server doesn't honour an OFFSET (Hive before 4), its rows are skipped here.
      const plan = connection.offsetPlan(statement);
      let { skip } = plan;
      op = await connection.execute(plan.sql, seconds);
      await connection.finish(op, () => stopping);
      rows.setColumns((await connection.columns(op)).map((c) => ({ name: c.name, type: c.type })));
      for (;;) {
        const got = await connection.fetch(op, skip > 0 ? Math.min(skip, 10000) : batchOf(rows, caps.maxRows));
        const skipped = Math.min(skip, got.length);
        skip -= skipped;
        // The server may answer fewer than asked before its last rows: only an empty batch ends them.
        if (!got.length || !got.slice(skipped).every((row) => rows.add(row)) || !(await rows.ready())) {
          break;
        }
      }
    },
    async cancel() {
      stopping = true;
      await quietly(() => connection.cancel(op));
    },
    async close() {
      await quietly(() => connection.closeOperation(op));
      await quietly(() => connection.close());
    },
  };
}

/**
 * A JDBC data source (Teradata, Db2, TDV): a connection of the run's own,
 * read-only where its driver makes one so (Db2's; Teradata and TDV have no
 * read-only session), the statement prepared (one per execute) with its `?`
 * bound, and the database's own time limit (`setQueryTimeout`; TDV's
 * `requestTimeout`, its connection's); its rows read a batch at a time. A
 * cancel runs on a thread of the JVM's own, at once.
 */
async function jdbcSession(driver: JdbcDriver, caps: SqlCaps, dialect: 'db2' | 'teradata' | 'tdv', writable: boolean): Promise<SqlSession> {
  let connection;
  try {
    connection = await driver.openConnection();
    if (writable) {
      // A linked run's transaction: a statement's own COMMIT leaves the next in one too.
      await connection.autoCommit(false);
    }
  } catch (e) {
    await quietly(() => connection?.close());
    await quietly(() => driver.release());
    throw e;
  }
  const open = connection;
  const seconds = Math.max(1, Math.ceil(caps.timeoutMs / 1000));
  let statement: JdbcStatement | null = null;
  let stopping = false;
  const session: SqlSession = {
    unbindable(binds) {
      return dialect === 'teradata' && binds.some((b) => b.type === 'boolean') ? 'Teradata has no Boolean type to bind one as' : null;
    },
    async run(sql, rows, binds = []) {
      const running = await open.execute(sql, binds.map((b) => ({ type: b.type, value: b.value })), seconds, batchOf(rows, caps.maxRows));
      statement = running;
      rows.setColumns(running.columns);
      while (!stopping && !running.done) {
        const got = await running.fetch(batchOf(rows, caps.maxRows));
        if (!got.every((row) => rows.add(row)) || !(await rows.ready())) {
          break;
        }
      }
    },
    async cancel() {
      stopping = true;
      (statement ?? open.running)?.cancel();
    },
    async close() {
      await quietly(() => statement?.close());
      if (writable) {
        await quietly(() => open.rollback());
      }
      await quietly(() => open.close());
      // Its CA's file goes with it.
      await quietly(() => driver.release());
    },
  };
  if (writable) {
    session.step = (sql, binds) => open.update(sql, binds.map((b) => ({ type: b.type, value: b.value })), seconds);
    session.commit = () => open.commit();
  }
  if (dialect === 'tdv') {
    // TDV calls a procedure that returns a cursor in a FROM.
    session.call = async (call, parts, rows) => {
      const plan = planTdv(call, parts);
      await session.run(plan.sql, rows, plan.binds);
      return { ignoredResultSets: 0 };
    };
  }
  return session;
}

/**
 * Whether a Cube Store plan joins on its router: a join not under a
 * `ClusterSend`. Its router runs it, and nothing stops that once it starts
 * (`endsAtCubeStoreTimeout`); a join multiplies what it reads.
 */
export function joinsOnRouter(plan: string): boolean {
  const lines = plan.split('\n').filter((l) => l.trim()).map((l) => ({ depth: l.length - l.trimStart().length, text: l.trim() }));
  return lines.some((line, i) => {
    // `Join on:` and `CrossJoin`; as a plan that reads an Iceberg table writes them, `Inner Join:`,
    // `LeftSemi Join:`, `Cross Join:`.
    if (!/^(Cross)?Join\b/.test(line.text) && !/^[A-Za-z]+ Join\b/.test(line.text)) {
      return false;
    }
    // Its ancestors: each line before it less indented than the last one found.
    for (let k = i - 1, { depth } = line; k >= 0; k--) {
      if (lines[k].depth < depth) {
        if (lines[k].text.startsWith('ClusterSend')) {
          return false;
        }
        ({ depth } = lines[k]);
      }
    }
    return true;
  });
}

/**
 * Whether Cube Store's own query timeout ends a query, from its logical plan
 * (`EXPLAIN`). A query over its tables runs on a select worker (under
 * `ClusterSend`), whose process Cube Store kills at its timeout. The router
 * runs the rest itself (VALUES, information_schema, system tables, and any
 * join above a `ClusterSend`), and its timeout can't stop that: work that
 * never yields runs to its end, the timeout with it.
 */
export function endsAtCubeStoreTimeout(plan: string): boolean {
  return /^\s*ClusterSend/m.test(plan) && !joinsOnRouter(plan);
}

/** The refusal of a Cube Store query that joins on its router. */
export const ROUTER_JOIN_REFUSAL = 'Cube Store\'s router would run this query\'s join itself, and nothing stops that work once it starts, '
  + 'not even Cube Store\'s own timeout: join Cube Store\'s tables, whose joins run on its select workers, '
  + 'or read one catalog or system table without a join';

/**
 * Cube Store: a connection of the run's own. It answers every row at once,
 * so a SELECT is asked for at most the cap's one row more (`withRowCap`);
 * its values come as strings, and it reports no types.
 *
 * It can't stop a query: each runs in a task of its own, on however its
 * connection ends, until it finishes or Cube Store's own query timeout
 * (`CUBESTORE_QUERY_TIMEOUT`) stops it. Its answer, on the connection kept
 * open, says when that is.
 */
async function cubeStoreSession(driver: any, refuse: Refuse, scope?: CubeStoreScope): Promise<SqlSession> {
  let pending: Promise<any> | null = null;
  let killable = false;
  const scoped = (plan: string, statement: string) => {
    const beyond = scope ? cubeStoreScanRefusal(plan, scope) : null;
    if (beyond) {
      refuse(beyond, statement, 'cubestore_outside_model', 'outside_model');
    }
  };
  return {
    async run(sql, rows) {
      const explain = /^\s*explain\b/i.test(sql);
      if (!explain) {
        // Its plan says where it runs and what it reads: a join on the router, and a table beyond the
        // model, are refused; only work on select workers ends at Cube Store's timeout. A plan that
        // can't be made fails as the query would.
        const answer: any = await driver.query(`EXPLAIN ${sql}`, []);
        const plan = String(answer?.[0]?.['logical plan'] ?? '');
        scoped(plan, 'select');
        if (joinsOnRouter(plan)) {
          refuse(ROUTER_JOIN_REFUSAL, 'select', 'cubestore_router_join');
        }
        killable = endsAtCubeStoreTimeout(plan);
      } else {
        killable = true;
      }
      pending = Promise.resolve(driver.query(sql, []));
      const answer: any = await pending;
      if (explain) {
        // An EXPLAIN's answer is its plan: held to the model as a run is, before any of it is answered.
        scoped(String(answer?.[0]?.['logical plan'] ?? ''), 'explain');
      }
      const length = Number(answer?.length ?? 0);
      const names = length ? Object.keys(answer[0]) : [];
      rows.setColumns(names.map((name) => ({ name, type: null })));
      for (let i = 0; i < length; i++) {
        if (!rows.add(names.map((name) => answer[i][name]))) {
          return;
        }
      }
    },
    async cancel() {
      // Nothing stops it: see `ended`.
    },
    ended() {
      return pending ? pending.then(() => undefined, () => undefined) : Promise.resolve();
    },
    endsAtTimeout() {
      return killable;
    },
    async close() {
      await quietly(() => driver.release());
    },
  };
}

/** Opens a run's session on a driver built for it (the connect step). */
export function openSession(
  dialect: SessionDialect,
  driver: any,
  caps: SqlCaps,
  refuse: Refuse,
  options: SessionOptions = {},
): Promise<SqlSession> {
  const writable = options.writable === true;
  if (writable && !['postgres', 'redshift', 'mysql', 'snowflake', 'mssql', 'oracle', 'db2'].includes(dialect)) {
    // Every other session is read-only, whatever it is asked: `linked.ts` refuses a linked run on it before this.
    return Promise.reject(new Error(`xcube has no writable session on ${dialect}`));
  }
  switch (dialect) {
    case 'postgres':
    case 'redshift':
      return pgSession(driver, dialect, caps, writable);
    case 'mysql':
      return mysqlSession(driver, caps, writable);
    case 'snowflake':
      return snowflakeSession(driver, caps, writable);
    case 'bigquery':
      return bigquerySession(driver, caps, refuse);
    case 'mssql':
      return mssqlSession(driver, writable);
    case 'oracle':
      return oracleSession(driver, caps, writable);
    case 'dremio':
      return dremioSession(driver);
    case 'clickhouse':
      return clickhouseSession(driver, caps);
    case 'trino':
      return trinoSession(driver, caps);
    case 'athena':
      return athenaSession(driver, caps);
    case 'duckdb':
      // wechart's engine speaks DuckDB's SQL, from a service of its own.
      return driver instanceof EngineDriver ? engineSession(driver, caps) : duckdbSession(driver, caps);
    case 'cubestore':
      return cubeStoreSession(driver, refuse, options.cubeStore);
    case 'hive':
    case 'impala':
      return hiveSession(driver, caps);
    case 'db2':
    case 'teradata':
    case 'tdv':
      return jdbcSession(driver, caps, dialect, writable);
    default:
      return unknownDialect(dialect);
  }
}

/**
 * Why a statement failed on the database, where the client can word it:
 * - `outside_source`, DuckDB refusing a file or URL beyond its source;
 * - `read_only_violation`, a write (a procedure's, a function's) the run's
 *   read-only transaction refused: PostgreSQL's and Redshift's SQLSTATE 25006,
 *   MySQL's error 1792, Oracle's ORA-01456. SQL Server has no read-only
 *   transaction: a write there succeeds, and is rolled back with the run.
 */
export function queryFailedReason(dialect: SessionDialect, e: any): string | null {
  const message = String(e?.message ?? '');
  if (dialect === 'duckdb' && /^Permission Error: Cannot access file .* file system operations are disabled by configuration/s.test(message)) {
    return 'outside_source';
  }
  let readOnly = false;
  if (dialect === 'postgres' || dialect === 'redshift') {
    readOnly = String(e?.code ?? '') === '25006';
  } else if (dialect === 'mysql') {
    readOnly = e?.errno === 1792 || e?.code === 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION';
  } else if (dialect === 'oracle') {
    readOnly = /\bORA-01456\b/.test(message);
  }
  return readOnly ? 'read_only_violation' : null;
}

/** How much sooner than its timeout a statement's cancel may come and still be the timeout's (Redshift's). */
const TIMEOUT_SLACK_MS = 1000;

/**
 * Whether a database's error is its own statement timeout firing. `ran`,
 * how long the statement had run and its timeout, tells Redshift's apart: it
 * words its statement timeout as a cancel, `Query (N) cancelled on user's
 * request`, as it does a cancel from elsewhere (xcube's own cancel is told
 * apart before: `runs.ts`).
 */
export function isTimeout(dialect: SessionDialect, e: any, ran?: { ms: number; timeoutMs: number }): boolean {
  const code = String(e?.code ?? '');
  const message = String(e?.message ?? '');
  switch (dialect) {
    case 'postgres':
      return code === '57014' && /statement timeout/i.test(message);
    case 'redshift':
      // The cancel by its words, whatever its SQLSTATE (57014 as Redshift sends it): the time it came at tells.
      return (code === '57014' && /statement timeout/i.test(message))
        || (/cancell?ed on user's request/i.test(message) && ran !== undefined && ran.ms >= ran.timeoutMs - TIMEOUT_SLACK_MS);
    case 'mysql':
      return e?.errno === 3024 || code === 'ER_QUERY_TIMEOUT' || /max_statement_time|maximum statement execution time/i.test(message);
    case 'snowflake':
      return code === '000630' || /statement or warehouse timeout/i.test(message);
    case 'mssql':
      return code === 'ETIMEOUT';
    case 'oracle':
      return /NJS-123|DPI-1067|ORA-03156/.test(message);
    case 'bigquery':
      return /timed? ?out|jobTimeoutMs/i.test(message);
    case 'clickhouse':
      // TIMEOUT_EXCEEDED: its max_execution_time.
      return code === '159' || e?.type === 'TIMEOUT_EXCEEDED' || /\(TIMEOUT_EXCEEDED\)/.test(message);
    case 'trino':
      // EXCEEDED_TIME_LIMIT: its query_max_run_time; or the client's own clock.
      return code === 'EXCEEDED_TIME_LIMIT' || /query timed out/.test(message);
    case 'hive':
    case 'impala':
      // Hive's queryTimeout: the operation ends TIMEDOUT (or, on some versions, fails saying so);
      // Impala's EXEC_TIME_LIMIT_S: it fails saying so.
      return e instanceof HiveError && e.kind === 'timeout';
    case 'db2':
      // Its driver's SQLTimeoutException; or SQLCODE -952, a statement interrupted, which a cancel is too: the time it came at tells.
      return e instanceof JdbcError && (e.kind === 'timeout'
        || (e.vendorCode === -952 && ran !== undefined && ran.ms >= ran.timeoutMs - TIMEOUT_SLACK_MS));
    case 'teradata':
      // The driver's abort at setQueryTimeout ends the request as a user's abort would (error 3110): the time it came at tells.
      return e instanceof JdbcError && (e.kind === 'timeout'
        || (e.vendorCode === 3110 && ran !== undefined && ran.ms >= ran.timeoutMs - TIMEOUT_SLACK_MS));
    case 'tdv':
      // Its requestTimeout, worded as a timeout; or the driver's SQLTimeoutException.
      return e instanceof JdbcError && (e.kind === 'timeout'
        || (/time ?out|timed out/i.test(e.message) && ran !== undefined && ran.ms >= ran.timeoutMs - TIMEOUT_SLACK_MS));
    case 'dremio':
    // It has no statement timeout: the run's clock interrupts it.
    case 'duckdb':
    // Its own timeout is the workgroup's, minutes at the least: the run's clock stops a query first.
    case 'athena':
    case 'cubestore':
      return false;
    default:
      return unknownDialect(dialect);
  }
}
