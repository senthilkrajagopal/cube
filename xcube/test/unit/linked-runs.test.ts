import { Readable } from 'stream';

import {
  checkUpdateList, expandEach, hasLinkedRun, LinkedRunRefusal, MAX_EACH_CALLS, stepHash,
} from '../../src/sql/linked';
import { ProcedureError } from '../../src/sql/procedures';
import { openSession, RowCollector, type SqlCaps } from '../../src/sql/runner';
import { SqlRuns, type LinkedRunPlan, type SqlTarget } from '../../src/sql/runs';

const caps: SqlCaps = { maxRows: 100, timeoutMs: 30000, maxBytes: 1024 * 1024 };
const noRefusal = (message: string): never => {
  throw new Error(`refused: ${message}`);
};

describe('linked runs: the allow-list and the drivers', () => {
  test('a step\'s hash is the SHA-256 of its text as sent, {{name}} unbound', () => {
    expect(stepHash('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(stepHash('DELETE FROM t WHERE id IN ({{ids}})')).toMatch(/^[0-9a-f]{64}$/);
    expect(stepHash('é')).not.toBe(stepHash('é'));
  });

  test('the list: hashes only, lowercase, without repeats', () => {
    const h = stepHash('x');
    expect(checkUpdateList(undefined)).toEqual([]);
    expect(checkUpdateList([h, h])).toEqual([h]);
    expect(() => checkUpdateList([h.toUpperCase()])).toThrow(LinkedRunRefusal);
    expect(() => checkUpdateList(['DELETE FROM t'])).toThrow(/SHA-256/);
    expect(() => checkUpdateList('x')).toThrow(LinkedRunRefusal);
  });

  test('which drivers have one', () => {
    expect(['postgres', 'redshift', 'mysql', 'mssql', 'oracle', 'snowflake', 'db2'].every(hasLinkedRun)).toBe(true);
    expect(['bigquery', 'dremio', 'duckdb', 'clickhouse', 'trino', 'athena', 'engine', 'hive', 'impala', 'teradata', 'tdv'].some(hasLinkedRun)).toBe(false);
  });
});

describe('linked runs: a procedure step\'s each', () => {
  test('without each, one call', () => {
    expect(expandEach('s.p', [{ name: 'a', type: 'text', value: 'x' }])).toEqual([{ procedure: 's.p', arguments: [{ name: 'a', type: 'text', value: 'x' }] }]);
  });

  test('a list of one is repeated, a shorter one padded with null (Spotfire\'s rule)', () => {
    const calls = expandEach('s.p', [
      { name: 'ids', type: 'number', value: ['1', '2', '3'] },
      { name: 'note', type: 'text', value: ['n'] },
      { name: 'pair', type: 'text', value: ['a', 'b'] },
      { name: 'fixed', type: 'boolean', value: true },
    ], ['IDS', 'note', 'pair']);
    expect(calls.map((c) => c.arguments.map((a) => a.value))).toEqual([
      ['1', 'n', 'a', true],
      ['2', 'n', 'b', true],
      ['3', 'n', null, true],
    ]);
  });

  test('refused: a list each doesn\'t name, each naming no argument, an empty list, too many calls', () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(ProcedureError);
        return (e as ProcedureError).reason;
      }
      return null;
    };
    expect(code(() => expandEach('s.p', [{ name: 'a', type: 'text', value: ['x'] }]))).toBe('invalid_value');
    expect(code(() => expandEach('s.p', [{ name: 'a', type: 'text', value: 'x' }], ['b']))).toBe('unknown_argument');
    expect(code(() => expandEach('s.p', [{ name: 'a', type: 'text', value: [] }], ['a']))).toBe('empty_list');
    expect(code(() => expandEach('s.p', [{ name: 'a', type: 'text', value: 'x' }], ['a', 'A']))).toBe('duplicate_argument');
    const many = Array.from({ length: MAX_EACH_CALLS + 1 }, (_, i) => String(i));
    expect(code(() => expandEach('s.p', [{ name: 'a', type: 'number', value: many }], ['a']))).toBe('too_many_values');
  });
});

describe('linked runs: writable sessions, on drivers shaped as Cube\'s', () => {
  test('a read-only session is never writable where xcube has no linked run', async () => {
    await expect(openSession('trino', {}, caps, noRefusal, { writable: true })).rejects.toThrow(/no writable session on trino/);
  });

  test('Snowflake: autocommit off, a step a whole script, its count; COMMIT; a close rolls back first', async () => {
    const sent: any[] = [];
    const stmt = {
      getColumns: () => [{ getName: () => 'A', getType: () => 'fixed' }],
      streamRows: () => Readable.from([[1]]),
      getNumUpdatedRows: () => 2,
      cancel: (cb: () => void) => cb(),
    };
    const released = jest.fn();
    const driver = {
      getConnection: async () => ({
        execute: (o: any) => {
          sent.push({ sqlText: o.sqlText, binds: o.binds, count: o.parameters?.MULTI_STATEMENT_COUNT });
          setImmediate(() => o.complete(undefined, stmt));
          return stmt;
        },
      }),
      release: released,
    };
    const session = await openSession('snowflake', driver, caps, noRefusal, { writable: true });
    expect(await session.step!('INSERT INTO t VALUES (?)', [{ id: '1', type: 'text', value: 'x' }])).toBe(2);
    await session.run('SELECT A FROM t', new RowCollector(10, 1024));
    await session.commit!();
    await session.close();
    expect(sent).toEqual([
      { sqlText: 'ALTER SESSION SET AUTOCOMMIT = FALSE', binds: undefined, count: 1 },
      { sqlText: 'INSERT INTO t VALUES (?)', binds: ['x'], count: 0 },
      { sqlText: 'SELECT A FROM t', binds: undefined, count: 1 },
      { sqlText: 'COMMIT', binds: undefined, count: 1 },
      { sqlText: 'ROLLBACK', binds: undefined, count: 1 },
    ]);
    expect(released).toHaveBeenCalled();
  });

  test('Db2: autocommit off, a step as an update, COMMIT; a close rolls back before it closes', async () => {
    const calls: unknown[][] = [];
    const connection = {
      running: null,
      async autoCommit(on: boolean) {
        calls.push(['autoCommit', on]);
      },
      async update(sql: string, binds: unknown[], seconds: number) {
        calls.push(['update', sql, binds, seconds]);
        return 3;
      },
      async commit() {
        calls.push(['commit']);
      },
      async rollback() {
        calls.push(['rollback']);
      },
      async close() {
        calls.push(['close']);
      },
    };
    const driver = {
      async openConnection() {
        return connection;
      },
      async release() {
        calls.push(['release']);
      },
    };
    const session = await openSession('db2', driver, { ...caps, timeoutMs: 2500 }, noRefusal, { writable: true });
    expect(await session.step!('UPDATE T SET A = CAST(? AS VARCHAR(32672))', [{ id: '1', type: 'text', value: 'x' }])).toBe(3);
    await session.commit!();
    await session.close();
    expect(calls).toEqual([
      ['autoCommit', false],
      ['update', 'UPDATE T SET A = CAST(? AS VARCHAR(32672))', [{ type: 'text', value: 'x' }], 3],
      ['commit'],
      ['rollback'],
      ['close'],
      ['release'],
    ]);
    // Read-only, it never turns autocommit off, nor has a step.
    calls.length = 0;
    const readOnly = await openSession('db2', driver, caps, noRefusal);
    expect(readOnly.step).toBeUndefined();
    await readOnly.close();
    expect(calls).toEqual([['close'], ['release']]);
  });
});

describe('linked runs: the run', () => {
  /** A session's stand-in: what ran, in order; `failAt` makes that statement fail. */
  const target = (log: string[], failAt?: string, hold?: Promise<void>, holdOn = 'COMMIT'): SqlTarget => ({
    dialect: 'snowflake',
    label: 'fake',
    build: async () => ({
      secrets: [],
      driver: {
        getConnection: async () => ({
          execute: (o: any) => {
            log.push(o.sqlText);
            const stmt = {
              getColumns: () => [{ getName: () => 'N', getType: () => 'fixed' }],
              streamRows: () => Readable.from([[1], [2]]),
              getNumUpdatedRows: () => 1,
              cancel: (cb: () => void) => {
                log.push('cancel');
                cb();
              },
            };
            (async () => {
              if (hold && o.sqlText === holdOn) {
                await hold;
              }
              o.complete(o.sqlText === failAt ? new Error(`failed: ${o.sqlText}`) : undefined, stmt);
            })();
            return stmt;
          },
        }),
        release: () => undefined,
      },
    }),
  });
  const plan = (over: Partial<LinkedRunPlan> = {}): LinkedRunPlan => ({
    runId: 'r1',
    timeoutMs: 30000,
    before: [{ part: 'before', index: 0, sql: { text: 'B0', binds: [] }, redactedSql: 'B0' }],
    read: { runId: 'r1', sql: 'SELECT N FROM t', timeoutMs: 30000, maxRows: 100, maxBytes: 1024 * 1024, selectOnly: true },
    after: [{ part: 'after', index: 0, sql: { text: 'A0', binds: [] }, redactedSql: 'A0' }],
    ...over,
  });

  test('in order, committed only after the last step; the rows each step changed', async () => {
    const log: string[] = [];
    const runs = new SqlRuns('here', () => null, () => undefined);
    const rows = new RowCollector(100, 1024 * 1024);
    const answer = await runs.linkedRun('m', target(log), plan(), rows, () => false);
    expect(log).toEqual(['ALTER SESSION SET AUTOCOMMIT = FALSE', 'B0', 'SELECT N FROM t', 'A0', 'COMMIT', 'ROLLBACK']);
    expect(answer.rows).toEqual([[1], [2]]);
    expect(answer.steps).toEqual([{ part: 'before', index: 0, rowsAffected: 1 }, { part: 'after', index: 0, rowsAffected: 1 }]);
  });

  test('a failed read runs no after step, and never commits; the failure names its part', async () => {
    const log: string[] = [];
    const runs = new SqlRuns('here', () => null, () => undefined);
    await expect(runs.linkedRun('m', target(log, 'SELECT N FROM t'), plan(), new RowCollector(100, 1024), () => false))
      .rejects.toMatchObject({ code: 'query_failed', part: 'read', index: 0 });
    expect(log).not.toContain('A0');
    expect(log).not.toContain('COMMIT');
  });

  test('a client too slow to read fails the run before its after steps', async () => {
    const log: string[] = [];
    const runs = new SqlRuns('here', () => null, () => undefined);
    await expect(runs.linkedRun('m', target(log), plan(), new RowCollector(100, 1024), () => true))
      .rejects.toMatchObject({ code: 'client_too_slow', part: 'read' });
    expect(log).not.toContain('A0');
  });

  test('a cancel once the commit is sent waits for it: the answer says it committed', async () => {
    const log: string[] = [];
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runs = new SqlRuns('here', () => null, () => undefined);
    const running = runs.linkedRun('m', target(log, undefined, hold), plan(), new RowCollector(100, 1024), () => false);
    while (!log.includes('COMMIT')) {
      await new Promise((r) => setImmediate(r));
    }
    expect(await runs.cancel('m', 'r1')).toEqual({ found: true });
    release();
    await expect(running).resolves.toMatchObject({ steps: [{ part: 'before' }, { part: 'after' }] });
    expect(log).not.toContain('cancel');
  });

  test('a cancel before the commit rolls back, and runs nothing more', async () => {
    const log: string[] = [];
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runs = new SqlRuns('here', () => null, () => undefined);
    const running = runs.linkedRun('m', target(log, undefined, hold, 'B0'), plan({
      before: [
        { part: 'before', index: 0, sql: { text: 'B0', binds: [] }, redactedSql: 'B0' },
        { part: 'before', index: 1, sql: { text: 'B1', binds: [] }, redactedSql: 'B1' },
      ],
    }), new RowCollector(100, 1024), () => false);
    while (!log.includes('B0')) {
      await new Promise((r) => setImmediate(r));
    }
    await runs.cancel('m', 'r1');
    // The statement running is cancelled on the database; it answers, and nothing more runs.
    expect(log).toContain('cancel');
    release();
    await expect(running).rejects.toMatchObject({ code: 'cancelled', part: 'before', index: 0 });
    expect(log).not.toContain('B1');
    expect(log).not.toContain('COMMIT');
    expect(log).not.toContain('A0');
  });
});
