import { settingsFromEnv } from '../../src/runtime/settings';
import {
  EXPORT_FETCH_BYTES, EXPORT_FETCH_ROWS, EXPORT_WRITE_BYTES, EXPORT_WRITE_DELAY_MS, ExportRows, exportFetchFromEnv,
  exportStatement, exportWritesFromEnv, LineWriter, type ExportWrites,
} from '../../src/sql/export';
import { isTimeout } from '../../src/sql/runner';
import { xcubeLogger } from '../../src/logger';

describe('an export\'s table on SQL Server: in another database by its catalog', () => {
  test('catalog, schema and table bracketed; without a catalog, the two-part name as before', () => {
    expect(exportStatement('mssql', { catalog: 'M8PR2', schema: 'dbo', table: 'WaferStatus_Snap' })).toBe('SELECT * FROM [M8PR2].[dbo].[WaferStatus_Snap]');
    expect(exportStatement('mssql', { catalog: 'M8PR2', schema: 'dbo', table: 'Wafer Status', columns: ['Lot Id', 'n'] }))
      .toBe('SELECT [Lot Id], [n] FROM [M8PR2].[dbo].[Wafer Status]');
    expect(exportStatement('mssql', { schema: 'dbo', table: 'WaferStatus_Snap' })).toBe('SELECT * FROM [dbo].[WaferStatus_Snap]');
  });

  test('refused: a catalog without a schema, a bracket in a catalog, a catalog on PostgreSQL', () => {
    expect(() => exportStatement('mssql', { catalog: 'M8PR2', table: 't' })).toThrow(/catalog, schema and table/);
    expect(() => exportStatement('mssql', { catalog: 'a]b', schema: 'dbo', table: 't' })).toThrow(/can't be a name/);
    expect(() => exportStatement('postgres', { catalog: 'c', schema: 's', table: 't' })).toThrow(/TDV and SQL Server only/);
  });
});

describe('an export\'s batches: sized by the bytes of its rows', () => {
  test('1,000 rows first, then about the bytes asked for, at most the rows asked for', () => {
    const lines: string[] = [];
    const rows = new ExportRows((line) => lines.push(line) > 0, { rows: 50000, bytes: 1024 * 1024 });
    expect(rows.fetchRows(500)).toBe(1000);
    rows.setColumns([{ name: 'pad', type: 'text' }]);
    // Rows of 1,023 bytes and a newline: a MiB is 1,024 of them.
    for (let i = 0; i < 10; i += 1) {
      rows.add(['x'.repeat(1019)]);
    }
    expect(lines[1].length + 1).toBe(1024);
    expect(rows.fetchRows(500)).toBe(1024);
    const small = new ExportRows(() => true, { rows: 50000, bytes: 1024 * 1024 });
    small.add([1]);
    expect(small.fetchRows(500)).toBe(50000);
  });

  test('a client that stopped reading ends the reads', async () => {
    const rows = new ExportRows(() => true, { rows: 10, bytes: 65536 }, async () => false);
    expect(await rows.ready()).toBe(false);
    expect(rows.slow).toBe(true);
    expect(rows.add([1])).toBe(false);
  });

  test('the settings, checked', () => {
    expect(exportFetchFromEnv({})).toEqual({ rows: EXPORT_FETCH_ROWS, bytes: EXPORT_FETCH_BYTES });
    expect(exportFetchFromEnv({ XCUBE_EXPORT_FETCH_ROWS: '10000', XCUBE_EXPORT_FETCH_BYTES: '4194304' })).toEqual({ rows: 10000, bytes: 4194304 });
    expect(() => exportFetchFromEnv({ XCUBE_EXPORT_FETCH_ROWS: '0' })).toThrow(/XCUBE_EXPORT_FETCH_ROWS/);
    expect(() => exportFetchFromEnv({ XCUBE_EXPORT_FETCH_BYTES: String(512 * 1024 * 1024) })).toThrow(/XCUBE_EXPORT_FETCH_BYTES/);
    expect(() => exportFetchFromEnv({ XCUBE_EXPORT_FETCH_ROWS: '1.5' })).toThrow(/whole number/);
  });
});

describe('an export\'s writes: its lines, several at a time', () => {
  const writerOf = (over: Partial<ExportWrites>, answer = true) => {
    const sent: string[] = [];
    return {
      sent,
      writer: new LineWriter((text) => {
        sent.push(text);
        return answer;
      }, { batch: true, bytes: 1024 * 1024, ...over }),
    };
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('the first line at once, then about the bytes asked for a write, the same text in all', () => {
    const { sent, writer } = writerOf({ bytes: 100 });
    const lines = Array.from({ length: 25 }, (_, i) => `[${i},"abcdef"]`);
    lines.forEach((line) => expect(writer.write(line)).toBe(true));
    writer.flush();
    expect(sent[0]).toBe(`${lines[0]}\n`);
    expect(sent.length).toBeLessThan(6);
    sent.slice(1, -1).forEach((text) => {
      expect(text.length).toBeGreaterThanOrEqual(100);
      expect(text.length).toBeLessThan(120);
    });
    expect(sent.join('')).toBe(lines.map((line) => `${line}\n`).join(''));
    // Nothing waits: no empty write, and no timer left to write after the end.
    writer.flush();
    jest.advanceTimersByTime(EXPORT_WRITE_DELAY_MS * 2);
    expect(sent.join('').split('\n')).toHaveLength(26);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a line waits for others no longer than the delay', () => {
    const { sent, writer } = writerOf({});
    writer.write('columns');
    writer.write('[1]');
    jest.advanceTimersByTime(EXPORT_WRITE_DELAY_MS - 1);
    writer.write('[2]');
    expect(sent).toEqual(['columns\n']);
    jest.advanceTimersByTime(1);
    expect(sent).toEqual(['columns\n', '[1]\n[2]\n']);
  });

  test('off, each line on its own', () => {
    const { sent, writer } = writerOf({ batch: false });
    ['columns', '[1]', '[2]'].forEach((line) => writer.write(line));
    expect(sent).toEqual(['columns\n', '[1]\n', '[2]\n']);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a client too far behind stops the rows at the next write', () => {
    const { writer } = writerOf({}, false);
    const rows = new ExportRows((line) => line.startsWith('{') || writer.write(line), { rows: 10, bytes: 65536 });
    expect(rows.add(['the first, sent at once'])).toBe(false);
    expect(rows.slow).toBe(true);
  });

  test('the settings, checked as xcube starts', () => {
    expect(exportWritesFromEnv({})).toEqual({ batch: true, bytes: EXPORT_WRITE_BYTES });
    expect(EXPORT_WRITE_BYTES).toBe(65536);
    expect(exportWritesFromEnv({ XCUBE_EXPORT_WRITE_BATCHING: 'false', XCUBE_EXPORT_WRITE_BYTES: '262144' }))
      .toEqual({ batch: false, bytes: 262144 });
    const env = { XCUBE_DATABASE_URL: 'postgres://x' };
    expect(() => settingsFromEnv({ ...env, XCUBE_EXPORT_WRITE_BATCHING: 'on' })).toThrow(/XCUBE_EXPORT_WRITE_BATCHING is true or false/);
    expect(() => settingsFromEnv({ ...env, XCUBE_EXPORT_WRITE_BYTES: '100' })).toThrow(/XCUBE_EXPORT_WRITE_BYTES must be a whole number from 1024/);
    expect(() => settingsFromEnv({ ...env, XCUBE_EXPORT_WRITE_BYTES: String(32 * 1024 * 1024) })).toThrow(/XCUBE_EXPORT_WRITE_BYTES/);
  });
});

describe('Redshift\'s statement timeout, which it words as a cancel', () => {
  const cancel = Object.assign(new Error('Query (4711) cancelled on user\'s request'), { code: '57014' });
  const ran = (ms: number) => ({ ms, timeoutMs: 30 * 60 * 1000 });

  test('a cancel that comes at the statement\'s timeout is its timeout', () => {
    expect(isTimeout('redshift', cancel, ran(30 * 60 * 1000 + 250))).toBe(true);
    expect(isTimeout('redshift', cancel, ran(30 * 60 * 1000 - 500))).toBe(true);
    expect(isTimeout('redshift', new Error('Query (4711) canceled on user\'s request'), ran(30 * 60 * 1000))).toBe(true);
    expect(isTimeout('redshift', Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }))).toBe(true);
  });

  test('one well before it, or one whose time isn\'t known, is a cancel from elsewhere; PostgreSQL\'s cancel is never a timeout', () => {
    expect(isTimeout('redshift', cancel, ran(10 * 60 * 1000))).toBe(false);
    expect(isTimeout('redshift', cancel)).toBe(false);
    expect(isTimeout('postgres', Object.assign(new Error('canceling statement due to user request'), { code: '57014' }), ran(30 * 60 * 1000))).toBe(false);
  });
});

describe('xcube\'s logger: the export lines at info', () => {
  test('an export\'s start and end print at info and trace as Cube\'s JSON lines, not at warn', () => {
    const lines: string[] = [];
    const log = xcubeLogger(true, 'info', (line) => lines.push(line));
    log('xcube: export started', { model: 'm', target: 'radix', runId: 'r1', source: 'dae.t' });
    log('xcube: export', { model: 'm', runId: 'r1', outcome: 'ok', rows: 3, durationMs: 9, timestamp: '2026-11-16T00:00:00.000Z' });
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { timestamp: expect.any(String), level: 'info', message: 'xcube: export started', model: 'm', target: 'radix', runId: 'r1', source: 'dae.t' },
      { timestamp: '2026-11-16T00:00:00.000Z', level: 'info', message: 'xcube: export', model: 'm', runId: 'r1', outcome: 'ok', rows: 3, durationMs: 9 },
    ]);
    const quiet: string[] = [];
    xcubeLogger(true, 'warn', (line) => quiet.push(line))('xcube: export', { outcome: 'ok' });
    expect(quiet).toEqual([]);
  });

  test('a failure goes to Cube\'s logger, which prints an error at every level; other events as Cube decides', () => {
    const printed = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const lines: string[] = [];
      const log = xcubeLogger(true, 'warn', (line) => lines.push(line));
      log('xcube: export', { outcome: 'timeout', error: 'The statement ran past 30 minutes', databaseMessage: 'Query (1) cancelled on user\'s request' });
      log('xcube: imported a snapshot', { model: 'm' });
      expect(lines).toEqual([]);
      expect(printed).toHaveBeenCalledTimes(1);
      expect(JSON.parse(printed.mock.calls[0][0])).toMatchObject({
        level: 'error', message: 'xcube: export', outcome: 'timeout', databaseMessage: 'Query (1) cancelled on user\'s request',
      });
    } finally {
      printed.mockRestore();
    }
  });
});
