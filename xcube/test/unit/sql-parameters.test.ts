/* eslint-disable no-template-curly-in-string -- `${…}` here is text under test */
import { Readable } from 'stream';

import {
  classifySql, lexedKinds, ParameterError, placeholdersOf, SqlRefusal, type SqlDialect,
} from '../../src/sql/classify';
import { bindParameters, type SqlParameter } from '../../src/sql/parameters';
import { openSession, RowCollector, type SqlCaps } from '../../src/sql/runner';
import { SqlRuns, type SqlTarget } from '../../src/sql/runs';

const caps: SqlCaps = { maxRows: 10, timeoutMs: 30000, maxBytes: 1024 * 1024 };
const noRefusal = (message: string): never => {
  throw new Error(`refused: ${message}`);
};
const INJECTION = '\'; DROP TABLE x; --';
const text = (value: string): SqlParameter => ({ type: 'text', value });
const reasonOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ParameterError) {
      return [e.reason, e.message];
    }
    if (e instanceof SqlRefusal) {
      return [e.code, e.message];
    }
    throw e;
  }
  return null;
};

describe('{{name}} parameters: found in code only, as the database reads it', () => {
  test('in code, with spaces inside the braces or none; never in a string, a comment or a quoted name', () => {
    const sql = 'SELECT {{a}}, {{ b }}, \'{{c}}\', "{{d}}" /* {{e}} */ -- {{f}}\nFROM t WHERE x = {{a}}';
    expect(placeholdersOf(sql, 'postgres').map((p) => [p.name, sql.slice(p.start, p.end)])).toEqual([
      ['a', '{{a}}'], ['b', '{{ b }}'], ['a', '{{a}}'],
    ]);
    // MySQL's "…" is a string, BigQuery's `…` a name, MySQL's # a comment, PostgreSQL's $$…$$ a string.
    expect(placeholdersOf('SELECT "{{x}}", {{y}} # {{z}}', 'mysql').map((p) => p.name)).toEqual(['y']);
    expect(placeholdersOf('SELECT `{{x}}`, {{y}}', 'bigquery').map((p) => p.name)).toEqual(['y']);
    expect(placeholdersOf('SELECT $$ {{x}} $$, {{y}}', 'postgres').map((p) => p.name)).toEqual(['y']);
    expect(placeholdersOf('SELECT [{{x}}], {{y}}', 'mssql').map((p) => p.name)).toEqual(['y']);
    // Names are case-sensitive, ASCII, not starting with a digit.
    expect(placeholdersOf('SELECT {{Name_2}}, {{_x}}', 'oracle').map((p) => p.name)).toEqual(['Name_2', '_x']);
  });

  test('a {{…}} in code that isn\'t {{name}} is refused', () => {
    for (const bad of ['{{1a}}', '{{a b}}', '{{a}', '{{a-b}}', '{{"a"}}', '{{ }}', '{{a$b}}', '{{ /* c */ a }}', '{{é}}']) {
      expect([bad, reasonOf(() => placeholdersOf(`SELECT ${bad} FROM t`, 'postgres'))?.[0]]).toEqual([bad, 'malformed_placeholder']);
    }
  });

  test('a placeholder of the database\'s own, written by hand, is refused; what only looks like one is not', () => {
    const written: [SqlDialect, string][] = [
      ['postgres', 'SELECT $1'], ['redshift', 'SELECT * FROM t WHERE a = $2'],
      ['mysql', 'SELECT ?'], ['snowflake', 'SELECT ?'], ['snowflake', 'SELECT :1'],
      ['bigquery', 'SELECT @x'], ['bigquery', 'SELECT ?'], ['mssql', 'SELECT @x'], ['oracle', 'SELECT :x FROM dual'], ['oracle', 'SELECT :1 FROM dual'],
      ['clickhouse', 'SELECT {x:String}'], ['clickhouse', 'SELECT { `x` : UInt8 }'],
      ['duckdb', 'SELECT ?'], ['duckdb', 'SELECT $1'], ['duckdb', 'SELECT * FROM t WHERE a = $name'],
    ];
    for (const [dialect, sql] of written) {
      expect([dialect, sql, reasonOf(() => placeholdersOf(sql, dialect))?.[0]]).toEqual([dialect, sql, 'placeholder_written']);
    }
    const fine: [SqlDialect, string][] = [
      ['postgres', 'SELECT a::int, b ? \'k\' FROM t'], ['snowflake', 'SELECT v:field, a::int FROM t'],
      ['mssql', 'SELECT @@VERSION'], ['bigquery', 'SELECT @@project_id'], ['postgres', 'SELECT \'$1\', "?"'],
      ['clickhouse', 'SELECT {\'k\': 1}, \'{x:String}\', $$ {x:String} $$'],
      ['duckdb', 'SELECT $$ $1 ? $$, $q$ $name $q$, \'$1\', "?", a::INT FROM t'],
    ];
    for (const [dialect, sql] of fine) {
      expect([dialect, sql, reasonOf(() => placeholdersOf(sql, dialect))]).toEqual([dialect, sql, null]);
    }
    expect(reasonOf(() => placeholdersOf('SELECT ?', 'mysql'))?.[1])
      .toBe('The statement holds ?, a placeholder of the database\'s own: with parameters, write each as {{name}}');
  });

  test('a statement read two ways (comments nesting or not) must place its parameters the same both ways', () => {
    expect(reasonOf(() => placeholdersOf('SELECT 1 /* /* */ {{a}} */', 'snowflake'))?.[0]).toBe('not_read_only');
  });
});

describe('binding: xcube\'s placeholders in the {{name}}s\' places, typed, the values apart', () => {
  const parameters: Record<string, SqlParameter> = {
    t: text(INJECTION), n: { type: 'number', value: '-12.50' }, d: { type: 'date', value: '2026-02-28' }, b: { type: 'boolean', value: true },
  };
  const sql = 'SELECT {{t}}, {{n}}, {{d}}, {{b}}, x{{t}}';

  test('per dialect: generated placeholders only, each between spaces, never the user\'s name; the value never in the SQL', () => {
    const expected: Record<string, [string, string[]]> = {
      postgres: ['SELECT  $1::text ,  $2::numeric ,  $3::date ,  $4::boolean , x $1::text ', ['1', '2', '3', '4']],
      redshift: ['SELECT  $1::text ,  $2::numeric ,  $3::date ,  $4::boolean , x $1::text ', ['1', '2', '3', '4']],
      mysql: ['SELECT  ? ,  CAST(? AS DECIMAL(65, 2)) ,  CAST(? AS DATE) ,  ? , x ? ', ['1', '2', '3', '4', '5']],
      snowflake: ['SELECT  ? ,  ?::NUMBER(38, 2) ,  ?::DATE ,  ?::BOOLEAN , x ? ', ['1', '2', '3', '4', '5']],
      bigquery: ['SELECT  @p1 ,  @p2 ,  @p3 ,  @p4 , x @p1 ', ['p1', 'p2', 'p3', 'p4']],
      mssql: ['SELECT  @p1 ,  CAST(@p2 AS DECIMAL(38, 2)) ,  CAST(@p3 AS DATE) ,  @p4 , x @p1 ', ['p1', 'p2', 'p3', 'p4']],
      oracle: [
        'SELECT  :p1 ,  TO_NUMBER(:p2, \'99D99\', \'NLS_NUMERIC_CHARACTERS=\'\'.,\'\'\') ,  TO_DATE(:p3, \'YYYY-MM-DD\') ,  :p4 , x :p1 ',
        ['p1', 'p2', 'p3', 'p4'],
      ],
      clickhouse: ['SELECT  {p1:String} ,  {p2:Decimal(38, 2)} ,  {p3:Date32} ,  {p4:Bool} , x {p1:String} ', ['p1', 'p2', 'p3', 'p4']],
      duckdb: ['SELECT  $1 ,  $2::DECIMAL(38, 2) ,  $3::DATE ,  $4::BOOLEAN , x $1 ', ['1', '2', '3', '4']],
    };
    for (const [dialect, [rewritten, ids]] of Object.entries(expected)) {
      const bound = bindParameters(sql, dialect as SqlDialect, parameters);
      expect([dialect, bound.sql]).toEqual([dialect, rewritten]);
      expect(bound.binds.map((b) => b.id)).toEqual(ids);
      expect(bound.sql).not.toContain('DROP');
    }
    // A positional dialect binds a value at each of its places.
    expect(bindParameters(sql, 'mysql', parameters).binds.map((b) => b.value)).toEqual([INJECTION, '-12.50', '2026-02-28', true, INJECTION]);
    // A parameter named as a refused word is only ever a placeholder.
    expect(bindParameters('SELECT {{into}}', 'postgres', { into: text('x') }).sql).toBe('SELECT  $1::text ');
  });

  test('refusals: a value missing, one unused, one not of its type', () => {
    expect(reasonOf(() => bindParameters('SELECT {{a}}, {{b}}', 'postgres', { a: text('x') })))
      .toEqual(['missing_value', '{{b}} has no value']);
    expect(reasonOf(() => bindParameters('SELECT {{a}}', 'postgres', { a: text('x'), z: text('y') })))
      .toEqual(['unused_value', '"z" is given a value but used nowhere in the statement\'s code']);
    // In a string, {{a}} isn't a parameter: its value is unused.
    expect(reasonOf(() => bindParameters('SELECT \'{{a}}\'', 'postgres', { a: text('x') }))?.[0]).toBe('unused_value');
    const invalid: [SqlParameter, RegExp][] = [
      [{ type: 'number', value: '1e5' }, /decimal string/], [{ type: 'number', value: '12,5' }, /decimal string/],
      [{ type: 'number', value: '1'.repeat(39) }, /at most 38 digits/], [{ type: 'number', value: true }, /decimal string/],
      [{ type: 'date', value: '2026-02-30' }, /a day, written YYYY-MM-DD/], [{ type: 'date', value: '26-1-1' }, /YYYY-MM-DD/],
      [{ type: 'boolean', value: 'true' }, /true or false/], [{ type: 'text', value: false }, /a string/],
    ];
    for (const [parameter, message] of invalid) {
      const [reason, said] = reasonOf(() => bindParameters('SELECT {{a}}', 'postgres', { a: parameter })) as string[];
      expect([parameter, reason]).toEqual([parameter, 'invalid_value']);
      expect(said).toMatch(message);
    }
  });

  test('ClickHouse: a day outside Date32\'s range is refused, since ClickHouse would take its nearest end', () => {
    const day = (value: string) => reasonOf(() => bindParameters('SELECT {{a}}', 'clickhouse', { a: { type: 'date', value } }));
    expect(day('1899-12-31')).toEqual(['invalid_value', '"a" is a Date ClickHouse can\'t hold: its days run from 1900-01-01 to 2299-12-31']);
    expect(day('2300-01-01')?.[0]).toBe('invalid_value');
    expect(day('1900-01-01')).toBeNull();
    expect(day('2299-12-31')).toBeNull();
    // Elsewhere the day is the database's to take.
    expect(reasonOf(() => bindParameters('SELECT {{a}}', 'postgres', { a: { type: 'date', value: '1899-12-31' } }))).toBeNull();
  });
});

describe('binding on drivers xcube can\'t reach from here: what each is sent', () => {
  test('Redshift: the cursor gets the rewritten SQL and the values apart', async () => {
    const sent: any[] = [];
    const client = {
      processID: 1,
      query: (q: any) => {
        if (typeof q === 'string') {
          return Promise.resolve();
        }
        sent.push({ text: q.text, values: q.values });
        return {
          on: () => undefined,
          read: (_n: number, cb: any) => cb(null, [], { fields: [] }),
          close: (cb?: any) => cb?.(),
        };
      },
    };
    const driver = { pool: { _factory: { create: async () => client, destroy: async () => undefined } }, prepareConnection: async () => undefined };
    const { sql, binds } = bindParameters('SELECT {{t}} AS v', 'redshift', { t: text(INJECTION) });
    const session = await openSession('redshift', driver, caps, noRefusal);
    await session.run(sql, new RowCollector(10, 1024), binds);
    await session.close();
    expect(sent).toEqual([{ text: 'SELECT  $1::text  AS v', values: [INJECTION] }]);
  });

  test('Snowflake: binds by position, the SQL with ? in their places', async () => {
    let options: any;
    const stmt = { getColumns: () => [], streamRows: () => Readable.from([]), cancel: (cb: () => void) => cb() };
    const driver = {
      getConnection: async () => ({
        execute: (o: any) => {
          options = o;
          setImmediate(() => o.complete(undefined, stmt));
          return stmt;
        },
      }),
      release: async () => undefined,
    };
    const { sql, binds } = bindParameters('SELECT {{t}}, {{n}}', 'snowflake', { t: text(INJECTION), n: { type: 'number', value: '3' } });
    const session = await openSession('snowflake', driver, caps, noRefusal);
    await session.run(sql, new RowCollector(10, 1024), binds);
    expect(options).toMatchObject({ sqlText: 'SELECT  ? ,  ?::NUMBER(38, 0) ', binds: [INJECTION, '3'] });
  });

  test('BigQuery: named parameters with their types, on the dry run and the job alike', async () => {
    const jobs: any[] = [];
    const driver = {
      options: { location: 'EU' },
      bigquery: {
        createQueryJob: async (o: any) => {
          jobs.push(o);
          return o.dryRun
            ? [{ metadata: { statistics: { query: { statementType: 'SELECT' } } } }]
            : [{ getQueryResults: async () => [[], null, { schema: { fields: [] } }], cancel: async () => undefined }];
        },
      },
    };
    const parameters: Record<string, SqlParameter> = {
      t: text(INJECTION), n: { type: 'number', value: '1.5' }, big: { type: 'number', value: `${'9'.repeat(30)}` }, d: { type: 'date', value: '2026-01-01' }, b: { type: 'boolean', value: false },
    };
    const { sql, binds } = bindParameters('SELECT {{t}}, {{n}}, {{big}}, {{d}}, {{b}}', 'bigquery', parameters);
    const session = await openSession('bigquery', driver, caps, noRefusal);
    await session.run(sql, new RowCollector(10, 1024), binds);
    const bound = {
      query: 'SELECT  @p1 ,  @p2 ,  @p3 ,  @p4 ,  @p5 ',
      params: { p1: INJECTION, p2: '1.5', p3: '9'.repeat(30), p4: '2026-01-01', p5: false },
      types: { p1: 'STRING', p2: 'NUMERIC', p3: 'BIGNUMERIC', p4: 'DATE', p5: 'BOOL' },
    };
    expect(jobs).toEqual([expect.objectContaining({ ...bound, dryRun: true }), expect.objectContaining(bound)]);
  });
});

describe('Oracle: a Boolean binds into SQL from 23ai', () => {
  test('an older Oracle is told it can\'t take one; 23ai binds it as BOOLEAN', async () => {
    const executed: any[] = [];
    const conn = (version: number) => ({
      oracleServerVersion: version,
      oracleServerVersionString: version >= 2300000000 ? '23.4.0.24.5' : '19.3.0.0.0',
      execute: async (sql: string, binds: any) => {
        executed.push([sql, binds]);
        return { metaData: [], resultSet: { getRows: async () => [], close: async () => undefined } };
      },
      break: async () => undefined,
      rollback: async () => undefined,
      close: async () => undefined,
    });
    const db = { OUT_FORMAT_ARRAY: 4001, BIND_IN: 3001, STRING: 'STRING', DB_TYPE_BOOLEAN: 'BOOLEAN' };
    const driver = (version: number) => ({ db, pool: { _factory: { create: async () => conn(version) } } });
    const { sql, binds } = bindParameters('SELECT {{b}}, {{t}} FROM dual', 'oracle', { b: { type: 'boolean', value: true }, t: text(INJECTION) });
    const old = await openSession('oracle', driver(1903000000), caps, noRefusal);
    expect(old.unbindable?.(binds)).toBe('Oracle binds a Boolean into SQL only from Oracle Database 23ai; this one is 19.3.0.0.0');
    const current = await openSession('oracle', driver(2304000000), caps, noRefusal);
    expect(current.unbindable?.(binds)).toBeNull();
    await current.run(sql, new RowCollector(10, 1024), binds);
    expect(executed.pop()).toEqual(['SELECT  :p1 ,  :p2  FROM dual', {
      p1: { dir: 3001, type: 'BOOLEAN', val: true }, p2: { dir: 3001, type: 'STRING', val: INJECTION },
    }]);
  });
});

describe('a run with parameters', () => {
  const target = (dialect: SqlTarget['dialect'], driver: any = {}): SqlTarget => ({ dialect, label: dialect, build: async () => ({ driver, secrets: [] }) });
  const runs = () => new SqlRuns('here', () => null, () => undefined);

  test('Dremio and Cube Store take no bound values: refused before anything connects', async () => {
    const names = { dremio: 'Dremio', cubestore: 'Cube Store' };
    for (const dialect of ['dremio', 'cubestore'] as const) {
      const build = jest.fn();
      await expect(runs().run('m', { ...target(dialect), build }, {
        runId: 'r1', sql: 'SELECT {{a}}', parameters: { a: text('x') }, ...caps,
      })).rejects.toMatchObject({
        code: 'parameters_unsupported',
        reason: dialect,
        redactedSql: 'SELECT {{a}}',
        message: `${names[dialect]} takes no bound values: run the statement without parameters`,
      });
      expect(build).not.toHaveBeenCalled();
    }
  });

  test('a refused binding answers invalid_parameters, with its reason, and connects nothing', async () => {
    const build = jest.fn();
    await expect(runs().run('m', { ...target('postgres'), build }, {
      runId: 'r2', sql: 'SELECT {{a}}', parameters: {}, ...caps,
    })).rejects.toMatchObject({ code: 'invalid_parameters', reason: 'missing_value', message: '{{a}} has no value' });
    // The check reads the SQL as it would run: a write is still refused, whatever the parameters.
    await expect(runs().run('m', { ...target('postgres'), build }, {
      runId: 'r3', sql: 'DELETE FROM t WHERE a = {{a}}', parameters: { a: text('x') }, ...caps,
    })).rejects.toMatchObject({ code: 'not_read_only', redactedSql: 'DELETE FROM t WHERE a =  $1' });
    expect(build).not.toHaveBeenCalled();
  });

  test('without parameters, {{…}} is the SQL\'s own text, as before', async () => {
    const sent: string[] = [];
    const client = {
      processID: 1,
      query: (q: any) => {
        if (typeof q === 'string') {
          return Promise.resolve();
        }
        sent.push(q.text);
        return { on: () => undefined, read: (_n: number, cb: any) => cb(null, [], { fields: [] }), close: (cb?: any) => cb?.() };
      },
    };
    const driver = { pool: { _factory: { create: async () => client, destroy: async () => undefined } }, prepareConnection: async () => undefined };
    await runs().run('m', target('postgres', driver), { runId: 'r4', sql: 'SELECT \'{{a}}\'', ...caps });
    expect(sent).toEqual(['SELECT \'{{a}}\'']);
  });
});

describe('list parameters (an export\'s statement): one placeholder per item, where {{name}} is all a parenthesis holds', () => {
  const list = (type: SqlParameter['type'], value: (string | boolean)[]): SqlParameter => ({ type, value });

  test('each item a placeholder of its own, typed, reused where the list recurs; positional dialects bind each place', () => {
    const sql = 'SELECT * FROM t WHERE region = {{r}} AND id IN ({{ids}}) OR alt IN ( {{ids}} )';
    const pg = bindParameters(sql, 'postgres', { r: text('east'), ids: list('number', ['1', '2.5', '3']) }, { lists: true });
    expect(pg.sql).toBe('SELECT * FROM t WHERE region =  $1  AND id IN ( $2::numeric , $3::numeric , $4::numeric ) OR alt IN (  $2::numeric , $3::numeric , $4::numeric  )');
    expect(pg.binds.map((b) => b.value)).toEqual(['east', '1', '2.5', '3']);
    const my = bindParameters(sql, 'mysql', { r: text('east'), ids: list('text', ['a', 'b']) }, { lists: true });
    expect(my.sql).toBe('SELECT * FROM t WHERE region =  ?  AND id IN ( ? , ? ) OR alt IN (  ? , ?  )');
    expect(my.binds.map((b) => b.value)).toEqual(['east', 'a', 'b', 'a', 'b']);
    const ora = bindParameters('SELECT 1 FROM dual WHERE d IN ({{d}})', 'oracle', { d: list('date', ['2024-01-01', '2024-02-01']) }, { lists: true });
    expect(ora.sql).toBe('SELECT 1 FROM dual WHERE d IN ( TO_DATE(:p1, \'YYYY-MM-DD\') , TO_DATE(:p2, \'YYYY-MM-DD\') )');
  });

  test('refused: a list where the run takes none, an empty one, one outside a parenthesis, a bad item, and past a dialect\'s cap', () => {
    const sql = 'SELECT * FROM t WHERE id IN ({{ids}})';
    expect(reasonOf(() => bindParameters(sql, 'postgres', { ids: list('text', ['a']) }))?.[0]).toBe('invalid_value');
    expect(reasonOf(() => bindParameters(sql, 'postgres', { ids: list('text', []) }, { lists: true }))?.[0]).toBe('empty_list');
    expect(reasonOf(() => bindParameters('SELECT * FROM t WHERE id = {{ids}}', 'postgres', { ids: list('text', ['a']) }, { lists: true }))?.[0])
      .toBe('list_outside_parentheses');
    expect(reasonOf(() => bindParameters('SELECT * FROM t WHERE id IN ({{ids}}, 4)', 'postgres', { ids: list('text', ['a']) }, { lists: true }))?.[0])
      .toBe('list_outside_parentheses');
    expect(reasonOf(() => bindParameters(sql, 'postgres', { ids: list('number', ['1', 'x']) }, { lists: true })))
      .toEqual(['invalid_value', expect.stringContaining('each item of the list')]);
    const many = (n: number) => list('number', Array.from({ length: n }, (_v, i) => String(i)));
    expect(bindParameters(sql, 'oracle', { ids: many(1000) }, { lists: true }).binds).toHaveLength(1000);
    expect(reasonOf(() => bindParameters(sql, 'oracle', { ids: many(1001) }, { lists: true })))
      .toEqual(['too_many_values', '"ids" has 1001 values: Oracle takes at most 1000 in a list']);
    expect(bindParameters(sql, 'mssql', { ids: many(2098) }, { lists: true }).binds).toHaveLength(2098);
    expect(reasonOf(() => bindParameters(sql, 'mssql', { ids: many(2099) }, { lists: true }))?.[0]).toBe('too_many_values');
    // The statement's total: a list repeated on a positional dialect binds each time.
    expect(reasonOf(() => bindParameters('SELECT 1 WHERE a IN ({{ids}}) AND b IN ({{ids}})', 'mysql', { ids: many(40000) }, { lists: true })))
      .toEqual(['too_many_values', 'The statement binds 80000 values: MySQL takes at most 65535 in a statement']);
    expect(bindParameters(sql, 'postgres', { ids: many(32767) }, { lists: true }).binds).toHaveLength(32767);
    expect(reasonOf(() => bindParameters(sql, 'postgres', { ids: many(32768) }, { lists: true }))?.[0]).toBe('too_many_values');
  });
});

describe('date and time parameters (R12): a wall-clock time, bound as the database\'s zoneless timestamp', () => {
  const at: SqlParameter = { type: 'datetime', value: '2026-03-08T02:30:00.5' };

  test('per dialect: its zoneless timestamp, the value sent with six digits after the second', () => {
    const expected: Record<string, [string, string]> = {
      postgres: ['SELECT  $1::timestamp ', '2026-03-08T02:30:00.500000'],
      redshift: ['SELECT  $1::timestamp ', '2026-03-08T02:30:00.500000'],
      mysql: ['SELECT  CAST(? AS DATETIME(6)) ', '2026-03-08T02:30:00.500000'],
      snowflake: ['SELECT  ?::TIMESTAMP_NTZ ', '2026-03-08T02:30:00.500000'],
      bigquery: ['SELECT  @p1 ', '2026-03-08T02:30:00.500000'],
      mssql: ['SELECT  CAST(@p1 AS DATETIME2(6)) ', '2026-03-08T02:30:00.500000'],
      oracle: ['SELECT  TO_TIMESTAMP(:p1, \'YYYY-MM-DD"T"HH24:MI:SS.FF6\') ', '2026-03-08T02:30:00.500000'],
      duckdb: ['SELECT  $1::TIMESTAMP ', '2026-03-08T02:30:00.500000'],
      // ClickHouse reads a DateTime64 with a space between day and time.
      clickhouse: ['SELECT  {p1:DateTime64(6)} ', '2026-03-08 02:30:00.500000'],
    };
    for (const [dialect, [rewritten, value]] of Object.entries(expected)) {
      const bound = bindParameters('SELECT {{at}}', dialect as SqlDialect, { at });
      expect([dialect, bound.sql, bound.binds.map((b) => [b.type, b.value])]).toEqual([dialect, rewritten, [['datetime', value]]]);
    }
  });

  test('a value with a zone, past six digits, or not a real time is refused', () => {
    for (const value of ['2026-03-08T02:30:00Z', '2026-03-08T02:30:00+01:00', '2026-03-08 02:30:00', '2026-03-08T02:30', '2026-03-08T24:00:00',
      '2026-02-30T00:00:00', '2026-03-08T02:30:00.1234567', '2026-03-08']) {
      expect([value, reasonOf(() => bindParameters('SELECT {{a}}', 'postgres', { a: { type: 'datetime', value } }))]).toEqual([value, [
        'invalid_value', '"a" is a Date and time: its value is YYYY-MM-DDTHH:MM:SS, up to 6 digits after the second, with no zone',
      ]]);
    }
    // Years 1 to 99 are days too (JavaScript's Date.UTC would read them as 1900 to 1999).
    expect(reasonOf(() => bindParameters('SELECT {{a}}', 'postgres', { a: { type: 'datetime', value: '0001-01-01T00:00:00' } }))).toBeNull();
    expect(reasonOf(() => bindParameters('SELECT {{a}}', 'postgres', { a: { type: 'date', value: '0099-02-28' } }))).toBeNull();
    expect(reasonOf(() => bindParameters('SELECT {{a}}', 'postgres', { a: { type: 'date', value: '0100-02-29' } }))?.[0]).toBe('invalid_value');
    // ClickHouse's DateTime64 holds 1900 to 2299, as its Date32 does.
    expect(reasonOf(() => bindParameters('SELECT {{a}}', 'clickhouse', { a: { type: 'datetime', value: '1899-12-31T23:59:59' } })))
      .toEqual(['invalid_value', '"a" is a Date and time ClickHouse can\'t hold: its days run from 1900-01-01 to 2299-12-31']);
  });

  test('a list of them binds one placeholder per item', () => {
    const bound = bindParameters('SELECT 1 WHERE t IN ({{ts}})', 'postgres', {
      ts: { type: 'datetime', value: ['2026-01-01T00:00:00', '2026-01-02T00:00:00'] },
    }, { lists: true });
    expect(bound.sql).toBe('SELECT 1 WHERE t IN ( $1::timestamp , $2::timestamp )');
  });
});

describe('values written in as typed literals (R12): Trino, Athena, Hive and Impala, each read as its literal alone', () => {
  const hostile = [
    INJECTION, 'it\'s', 'back\\slash\\', 'a\\\'; DROP TABLE t; --', '${env:HOME}', '${system:user.name}', '*/ DROP /*', '-- x\n; DELETE FROM t',
    'line\nbreak\r\0', 'tab\there', '\'\'\'', '\\', '$', '; SELECT 1',
  ];
  const values: Record<string, SqlParameter> = {
    n: { type: 'number', value: '-12.50' },
    d: { type: 'date', value: '2026-02-28' },
    at: { type: 'datetime', value: '2026-03-08T02:30:00.5' },
    b: { type: 'boolean', value: false },
  };

  test('Trino and Athena: quotes doubled, DECIMAL, DATE and TIMESTAMP literals, TRUE and FALSE', () => {
    for (const dialect of ['trino', 'athena'] as const) {
      const bound = bindParameters('SELECT {{t}}, {{n}}, {{d}}, {{at}}, {{b}}', dialect, { t: text(INJECTION), ...values });
      expect(bound).toEqual({
        sql: 'SELECT  \'\'\'; DROP TABLE x; --\' ,  DECIMAL \'-12.50\' ,  DATE \'2026-02-28\' ,  TIMESTAMP \'2026-03-08 02:30:00.500000\' ,  FALSE ',
        binds: [],
      });
    }
  });

  test('Hive and Impala: Cube\'s own escaping, a $ as \\u0024, numbers, days and times cast', () => {
    for (const dialect of ['hive', 'impala'] as const) {
      const bound = bindParameters('SELECT {{t}}, {{n}}, {{d}}, {{at}}, {{b}}', dialect, { t: text('it\'s ${env:HOME}\\'), ...values });
      expect(bound).toEqual({
        sql: 'SELECT  \'it\\\'s \\u0024{env:HOME}\\\\\' ,  CAST(\'-12.50\' AS DECIMAL(38, 2)) ,  CAST(\'2026-02-28\' AS DATE) , '
          + ' CAST(\'2026-03-08 02:30:00.500000\' AS TIMESTAMP) ,  FALSE ',
        binds: [],
      });
    }
  });

  test('every hostile text stays one string: the statement passes the check, and reads back the same without it', () => {
    for (const dialect of ['trino', 'athena', 'hive', 'impala'] as const) {
      for (const value of hostile) {
        const { sql } = bindParameters('SELECT {{t}} AS v FROM t WHERE x = {{t}}', dialect, { t: text(value) });
        // One statement, a read, its literals redacted: nothing of the value outside its strings.
        const classified = classifySql(sql, dialect);
        expect([dialect, value, classified.statement, classified.redactedSql]).toEqual([dialect, value, 'select', 'SELECT  ?  AS v FROM t WHERE x =  ?']);
        // Hive's and Impala's literals write a $ as \u0024: no `${` a server could substitute.
        if (dialect === 'hive' || dialect === 'impala') {
          expect(sql).not.toContain('${');
        }
      }
    }
  });

  test('a list, in IN (…), each item its own literal', () => {
    expect(bindParameters('SELECT 1 FROM t WHERE a IN ({{a}})', 'impala', { a: { type: 'text', value: ['x', 'y\'z'] } }, { lists: true }).sql)
      .toBe('SELECT 1 FROM t WHERE a IN ( \'x\' , \'y\\\'z\' )');
    expect(bindParameters('SELECT 1 FROM t WHERE a IN ({{a}})', 'trino', { a: { type: 'date', value: ['2026-01-01'] } }, { lists: true }).sql)
      .toBe('SELECT 1 FROM t WHERE a IN ( DATE \'2026-01-01\' )');
  });

  test('a literal that wouldn\'t read as itself alone is caught by the check of its kinds', () => {
    expect(lexedKinds('\'a\' \'b\'', 'trino')).toEqual(['string', 'string']);
    expect(lexedKinds('\'a\\\'', 'trino')).toEqual(['string']);
    expect(lexedKinds('\'a\\\'', 'hive')).toBeNull();
    expect(lexedKinds('\'a\' -- x', 'trino')).toBeNull();
  });
});

describe('a SQL run takes lists too (R12)', () => {
  test('a list on /sql binds one value per item', () => {
    const bound = bindParameters('SELECT * FROM t WHERE id IN ({{ids}})', 'postgres', { ids: { type: 'number', value: ['1', '2'] } }, { lists: true });
    expect(bound.binds.map((b) => b.value)).toEqual(['1', '2']);
  });
});

describe('a Text value compared, on PostgreSQL and Redshift, binds untyped (D55): read as the literal Spotfire writes', () => {
  const pg = (sql: string, parameters: Record<string, SqlParameter>, dialect: 'postgres' | 'redshift' = 'postgres') => bindParameters(sql, dialect, parameters, { lists: true });

  test('beside a comparison, in BETWEEN … AND, in an IN list: untyped, a placeholder of its own each time', () => {
    for (const dialect of ['postgres', 'redshift'] as const) {
      const d55 = pg('SELECT * FROM runs p1 WHERE date(p1."run_start_timestamp") >= {{startdatetime}}', { startdatetime: text('12/30/2026 12:29:06 AM') }, dialect);
      expect(d55.sql).toBe('SELECT * FROM runs p1 WHERE date(p1."run_start_timestamp") >=  $1 ');
      expect(d55.binds).toEqual([{ id: '1', type: 'text', value: '12/30/2026 12:29:06 AM' }]);
    }
    expect(pg('SELECT 1 WHERE {{a}}<>x AND y!={{a}} AND z<{{a}} AND {{a}}>=w', { a: text('v') }).sql)
      .toBe('SELECT 1 WHERE  $1 <>x AND y!= $2  AND z< $3  AND  $4 >=w');
    expect(pg('SELECT 1 WHERE d NOT BETWEEN {{a}} AND {{b}}', { a: text('1/1/2026'), b: text('1/2/2026') }).sql)
      .toBe('SELECT 1 WHERE d NOT BETWEEN  $1  AND  $2 ');
    expect(pg("SELECT 1 WHERE d IN ({{a}}, 'x', {{b}})", { a: text('1/1/2026'), b: text('1/2/2026') }).sql)
      .toBe("SELECT 1 WHERE d IN ( $1 , 'x',  $2 )");
    expect(pg('SELECT 1 WHERE d IN ({{a}})', { a: { type: 'text', value: ['p', 'q'] } }).sql).toBe('SELECT 1 WHERE d IN ( $1 , $2 )');
  });

  test('elsewhere, and where an operator only ends in one, ::text as before, reused where it recurs', () => {
    const bound = pg('SELECT {{a}} AS v, upper({{a}}), j->>{{a}}, {{a}} || x, {{a}}::date WHERE ({{a}} IS NULL OR name = {{a}})', { a: text('v') });
    expect(bound.sql).toBe('SELECT  $1::text  AS v, upper( $1::text ), j->> $1::text ,  $1::text  || x,  $1::text ::date WHERE ( $1::text  IS NULL OR name =  $2 )');
    expect(bound.binds.map((b) => b.value)).toEqual(['v', 'v']);
  });

  test('Number, Date and Boolean values stay typed when compared; other dialects are as they were', () => {
    expect(pg('SELECT 1 WHERE n = {{n}} AND d >= {{d}}', { n: { type: 'number', value: '1' }, d: { type: 'date', value: '2026-12-30' } }).sql)
      .toBe('SELECT 1 WHERE n =  $1::numeric  AND d >=  $2::date ');
    expect(bindParameters('SELECT 1 WHERE d >= {{a}}', 'db2', { a: text('x') }).sql).toBe('SELECT 1 WHERE d >=  CAST(? AS VARCHAR(32672)) ');
    expect(bindParameters('SELECT 1 WHERE d >= {{a}}', 'duckdb', { a: text('x') }).sql).toBe('SELECT 1 WHERE d >=  $1 ');
  });
});
