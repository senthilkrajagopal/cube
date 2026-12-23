import { queryFailedReason } from '../../src/sql/runner';
import {
  allowedParts, checkProcedureList, MSSQL_CATALOGUE, mssqlCatalogue, mssqlCatalogueRefused, planMssql, planMysql, planOracle, planPostgres, planTdv, procedureParts, ProcedureError, redactedCall,
  type MssqlParameter, type MysqlParameter, type OracleArgument, type PgRoutine, type ProcedureCall,
} from '../../src/sql/procedures';

const call = (procedure: string, args: ProcedureCall['arguments'] = []): ProcedureCall => ({ procedure, arguments: args });

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ProcedureError) {
      return { code: e.code, reason: e.reason, message: e.message };
    }
    throw e;
  }
  throw new Error('not refused');
};

describe('procedure names and the allow-list', () => {
  test('a name is schema.name, or with a catalog, each part quotable', () => {
    expect(procedureParts('SALES.GET_ORDERS')).toEqual(['SALES', 'GET_ORDERS']);
    expect(procedureParts('db.dbo.get orders')).toEqual(['db', 'dbo', 'get orders']);
    expect(procedureParts('alone')).toBeNull();
    expect(procedureParts('a..b')).toBeNull();
    expect(procedureParts('a.b"; DROP TABLE x; --')).toBeNull();
    expect(procedureParts('a.[b]')).toBeNull();
    expect(procedureParts('a.b\nc')).toBeNull();
    expect(procedureParts('a. b')).toBeNull();
  });

  test('a connection\'s list is checked, and its repeats dropped', () => {
    expect(checkProcedureList(undefined)).toEqual([]);
    expect(checkProcedureList(['s.a', 's.b', 's.a'])).toEqual(['s.a', 's.b']);
    expect(refusal(() => checkProcedureList(['s.a', 'nope']))).toMatchObject({ code: 'invalid_arguments' });
  });

  test('only a procedure the connection lists, by its exact name, is called', () => {
    expect(allowedParts(call('SALES.GET_ORDERS'), ['SALES.GET_ORDERS'])).toEqual(['SALES', 'GET_ORDERS']);
    expect(refusal(() => allowedParts(call('sales.get_orders'), ['SALES.GET_ORDERS']))).toMatchObject({ code: 'procedure_not_allowed' });
    expect(refusal(() => allowedParts(call('SALES.OTHER'), []))).toMatchObject({ code: 'procedure_not_allowed' });
  });

  test('a call is logged and answered by its routine, never its values', () => {
    expect(redactedCall(call('s.p', [{ name: 'a', type: 'text', value: 'secret' }, { name: 'b', type: 'number', value: '1' }])))
      .toBe('CALL s.p(?, ?)');
  });
});

describe('PostgreSQL: a function that returns rows', () => {
  const fn = (over: Partial<PgRoutine> = {}): PgRoutine => ({
    kind: 'f',
    returns_set: true,
    returns: 'record',
    inputs: 2,
    defaults: 1,
    names: ['region', 'since', 'id', 'total'],
    modes: ['i', 'i', 't', 't'],
    types: ['text', 'integer', 'integer', 'numeric'],
    ...over,
  });

  test('by name, each value bound and cast to its declared type; a default left out', () => {
    expect(planPostgres(call('public.orders_of', [{ name: 'Region', type: 'text', value: 'EU' }]), ['public', 'orders_of'], [fn()])).toEqual({
      sql: 'SELECT * FROM "public"."orders_of"("region" => CAST($1::text AS text))',
      binds: [{ id: '1', type: 'text', value: 'EU' }],
      refcursor: false,
    });
    const both = planPostgres(
      call('cat.public.orders_of', [{ name: 'since', type: 'longinteger', value: '2024' }, { name: 'region', type: 'text', value: null }]),
      ['cat', 'public', 'orders_of'],
      [fn()],
    );
    expect(both.sql).toBe('SELECT * FROM "public"."orders_of"("region" => CAST(NULL AS text), "since" => CAST($1::numeric AS integer))');
    expect(both.binds).toEqual([{ id: '1', type: 'number', value: '2024' }]);
  });

  test('without names, by position: $1, $2…, the defaults only at the end', () => {
    const unnamed = fn({ names: [], modes: [], types: ['text', 'integer'] });
    expect(planPostgres(call('s.f', [{ name: '$1', type: 'text', value: 'x' }]), ['s', 'f'], [unnamed]).sql)
      .toBe('SELECT * FROM "s"."f"(CAST($1::text AS text))');
    expect(refusal(() => planPostgres(call('s.f', [{ name: '$2', type: 'number', value: '1' }]), ['s', 'f'], [unnamed])))
      .toMatchObject({ code: 'invalid_arguments', reason: 'missing_value' });
  });

  test('a refcursor function is called, then its cursor fetched', () => {
    const plan = planPostgres(call('s.f', [{ name: 'region', type: 'text', value: 'EU' }]), ['s', 'f'], [fn({ returns_set: false, returns: 'refcursor' })]);
    expect(plan).toMatchObject({ sql: 'SELECT "s"."f"("region" => CAST($1::text AS text))', refcursor: true });
  });

  test('refused: none, an overload, a procedure, a VARIADIC, a missing value, an unknown or repeated name, a value of the wrong type', () => {
    const p = ['s', 'f'];
    expect(refusal(() => planPostgres(call('s.f'), p, []))).toMatchObject({ code: 'unknown_procedure' });
    expect(refusal(() => planPostgres(call('s.f'), p, [fn(), fn()]))).toMatchObject({ code: 'procedure_unsupported', reason: 'overloaded' });
    expect(refusal(() => planPostgres(call('s.f'), p, [fn({ kind: 'p' })]))).toMatchObject({ reason: 'postgres_procedure' });
    expect(refusal(() => planPostgres(call('s.f'), p, [fn({ modes: ['v', 'i', 't', 't'] })]))).toMatchObject({ reason: 'variadic_argument' });
    expect(refusal(() => planPostgres(call('s.f'), p, [fn()]))).toMatchObject({ code: 'invalid_arguments', reason: 'missing_value' });
    expect(refusal(() => planPostgres(call('s.f', [{ name: 'region', type: 'text', value: 'x' }, { name: 'nope', type: 'text', value: 'y' }]), p, [fn()])))
      .toMatchObject({ reason: 'unknown_argument' });
    expect(refusal(() => planPostgres(call('s.f', [{ name: 'region', type: 'text', value: 'x' }, { name: 'REGION', type: 'text', value: 'y' }]), p, [fn()])))
      .toMatchObject({ reason: 'duplicate_argument' });
    expect(refusal(() => planPostgres(call('s.f', [{ name: 'region', type: 'number', value: '1; DROP' }]), p, [fn()])))
      .toMatchObject({ code: 'invalid_arguments', reason: 'invalid_value' });
    expect(refusal(() => planPostgres(call('s.f', [{ name: 'region', type: 'longinteger', value: '1.5' }]), p, [fn()])))
      .toMatchObject({ reason: 'invalid_value' });
  });
});

describe('Oracle: a procedure with a REF CURSOR, or a function returning one', () => {
  const arg = (name: string | null, position: number, inOut: string, type: string | null, defaulted = 'N'): OracleArgument => ({
    ARGUMENT_NAME: name, POSITION: position, IN_OUT: inOut, DATA_TYPE: type, DEFAULTED: defaulted, OVERLOAD: null,
  });
  const procedure = [
    arg('P_REGION', 1, 'IN', 'VARCHAR2'),
    arg('P_YEAR', 2, 'IN', 'NUMBER'),
    arg('P_NOTE', 3, 'IN', 'CLOB', 'Y'),
    arg('P_ROWS', 4, 'OUT', 'REF CURSOR'),
    arg('P_COUNT', 5, 'OUT', 'NUMBER'),
  ];

  test('a procedure: its arguments by name, the cursor and other OUTs bound by xcube', () => {
    const plan = planOracle(
      call('SALES.GET_ORDERS', [{ name: 'p_region', type: 'text', value: 'EU' }, { name: 'P_YEAR', type: 'longinteger', value: '2024' }]),
      ['SALES', 'GET_ORDERS'],
      'PROCEDURE',
      procedure,
    );
    expect(plan.sql).toBe(
      'BEGIN "SALES"."GET_ORDERS"("P_REGION" => :p1, "P_YEAR" => TO_NUMBER(:p2, \'9999\', \'NLS_NUMERIC_CHARACTERS=\'\'.,\'\'\'), '
        + '"P_ROWS" => :xc_c1, "P_COUNT" => :xc_o1); END;',
    );
    expect(plan).toMatchObject({ cursors: ['xc_c1'], outs: ['xc_o1'], lobs: new Set() });
  });

  test('Spotfire\'s clob binds as a LOB', () => {
    const plan = planOracle(
      call('SALES.GET_ORDERS', [
        { name: 'P_REGION', type: 'text', value: 'EU' }, { name: 'P_YEAR', type: 'number', value: '1' }, { name: 'P_NOTE', type: 'clob', value: 'long' },
      ]),
      ['SALES', 'GET_ORDERS'],
      'PROCEDURE',
      procedure,
    );
    expect([...plan.lobs]).toEqual(['p3']);
  });

  test('a function returning a REF CURSOR', () => {
    const plan = planOracle(call('S.F', [{ name: 'A', type: 'date', value: '2024-01-02' }]), ['S', 'F'], 'FUNCTION', [
      arg(null, 0, 'OUT', 'REF CURSOR'), arg('A', 1, 'IN', 'DATE'),
    ]);
    expect(plan.sql).toBe('BEGIN :xc_ret := "S"."F"("A" => TO_DATE(:p1, \'YYYY-MM-DD\')); END;');
    expect(plan.cursors).toEqual(['xc_ret']);
  });

  test('a procedure without arguments', () => {
    expect(planOracle(call('S.P'), ['S', 'P'], 'PROCEDURE', [arg(null, 1, 'IN', null)]).sql).toBe('BEGIN "S"."P"(); END;');
  });

  test('refused: a package\'s, none, an overload, a scalar function, IN OUT, a value for the cursor or an OUT, a missing value', () => {
    expect(refusal(() => planOracle(call('S.PKG.P'), ['S', 'PKG', 'P'], 'PROCEDURE', []))).toBeDefined();
    expect(refusal(() => planOracle(call('S.P'), ['S', 'P'], null, []))).toMatchObject({ code: 'unknown_procedure' });
    expect(refusal(() => planOracle(call('S.P'), ['S', 'P'], 'PROCEDURE', [{ ...arg('A', 1, 'IN', 'NUMBER'), OVERLOAD: '1' }])))
      .toMatchObject({ reason: 'overloaded' });
    expect(refusal(() => planOracle(call('S.F'), ['S', 'F'], 'FUNCTION', [arg(null, 0, 'OUT', 'NUMBER')]))).toMatchObject({ reason: 'no_result_set' });
    expect(refusal(() => planOracle(call('S.P'), ['S', 'P'], 'PROCEDURE', [arg('A', 1, 'IN/OUT', 'NUMBER')]))).toMatchObject({ reason: 'in_out_argument' });
    const given = [{ name: 'P_REGION', type: 'text' as const, value: 'EU' }, { name: 'P_YEAR', type: 'number' as const, value: '1' }];
    expect(refusal(() => planOracle(call('S.P', [...given, { name: 'P_ROWS', type: 'text', value: 'x' }]), ['S', 'P'], 'PROCEDURE', procedure)))
      .toMatchObject({ reason: 'cursor_argument' });
    expect(refusal(() => planOracle(call('S.P', [...given, { name: 'P_COUNT', type: 'number', value: '1' }]), ['S', 'P'], 'PROCEDURE', procedure)))
      .toMatchObject({ reason: 'out_argument' });
    expect(refusal(() => planOracle(call('S.P', [{ name: 'P_REGION', type: 'text', value: 'EU' }]), ['S', 'P'], 'PROCEDURE', procedure)))
      .toMatchObject({ reason: 'missing_value' });
  });
});

describe('SQL Server: a procedure as an RPC, or a table-valued function', () => {
  const param = (over: Partial<MssqlParameter>): MssqlParameter => ({
    object_type: 'P', name: '@region', parameter_id: 1, is_output: false, type_name: 'nvarchar', ...over,
  });

  test('a procedure: its values as text the server converts, OUTPUT parameters bound by xcube', () => {
    const plan = planMssql(
      call('dbo.get_orders', [
        { name: 'region', type: 'text', value: 'EU' },
        { name: '@at', type: 'datetime', value: '2024-01-02T03:04:05.123456' },
        { name: 'on', type: 'date', value: '2024-01-02' },
        { name: 'flag', type: 'boolean', value: true },
      ]),
      ['dbo', 'get_orders'],
      [
        param({}),
        param({ name: '@at', parameter_id: 2, type_name: 'datetime' }),
        param({ name: '@on', parameter_id: 3, type_name: 'datetime2' }),
        param({ name: '@flag', parameter_id: 4, type_name: 'bit' }),
        param({ name: '@total', parameter_id: 5, is_output: true, type_name: 'int' }),
      ],
    );
    expect(plan).toEqual({
      kind: 'execute',
      procedure: '[dbo].[get_orders]',
      inputs: [
        { name: 'region', value: 'EU', bit: false },
        // datetime keeps 3 digits after the second.
        { name: 'at', value: '2024-01-02T03:04:05.123', bit: false },
        { name: 'on', value: '2024-01-02', bit: false },
        { name: 'flag', value: true, bit: true },
      ],
      outputs: ['total'],
    });
  });

  test('a table-valued function: every argument by position, DEFAULT for one not given', () => {
    const plan = planMssql(call('dbo.f', [{ name: 'b', type: 'number', value: '2.5' }]), ['dbo', 'f'], [
      param({ object_type: 'IF', name: '@a', parameter_id: 1 }),
      param({ object_type: 'IF', name: '@b', parameter_id: 2, type_name: 'decimal' }),
    ]);
    expect(plan).toEqual({
      kind: 'sql', sql: 'SELECT * FROM [dbo].[f](DEFAULT, CAST(@p1 AS DECIMAL(38, 1)))', binds: [{ id: 'p1', type: 'number', value: '2.5' }],
    });
  });

  test('a three-part name: read from its database\'s catalogue, run by all three parts', () => {
    expect(MSSQL_CATALOGUE).toContain('FROM sys.objects o');
    expect(MSSQL_CATALOGUE).not.toContain('DB_NAME');
    const other = mssqlCatalogue('M8PR');
    expect(other).toContain('FROM [M8PR].sys.objects o');
    expect(other).toContain('JOIN [M8PR].sys.schemas s');
    expect(other).toContain('LEFT JOIN [M8PR].sys.parameters p');
    expect(planMssql(call('M8PR.MIS.TLSTNamedModel', [{ name: 'model', type: 'text', value: 'A' }]), ['M8PR', 'MIS', 'TLSTNamedModel'], [
      param({ name: '@model' }),
    ])).toEqual({ kind: 'execute', procedure: '[M8PR].[MIS].[TLSTNamedModel]', inputs: [{ name: 'model', value: 'A', bit: false }], outputs: [] });
    expect(planMssql(call('db.dbo.f'), ['db', 'dbo', 'f'], [param({ object_type: 'TF', name: '@a', parameter_id: 1 })]))
      .toEqual({ kind: 'sql', sql: 'SELECT * FROM [db].[dbo].[f](DEFAULT)', binds: [] });
    expect(refusal(() => planMssql(call('M8PR.MIS.p'), ['M8PR', 'MIS', 'p'], []))).toMatchObject({ code: 'unknown_procedure', message: expect.stringContaining('database "M8PR"') });
  });

  test('a database SQL Server won\'t open for the login: unknown_procedure; other errors, and a two-part name\'s, as they are', () => {
    for (const number of [208, 911, 916, 4060]) {
      expect(mssqlCatalogueRefused(call('X.dbo.p'), 'X', { number, message: 'no' })).toMatchObject({ code: 'unknown_procedure' });
    }
    expect(mssqlCatalogueRefused(call('X.dbo.p'), 'X', { number: 1205, message: 'deadlock' })).toBeNull();
    expect(mssqlCatalogueRefused(call('dbo.p'), null, { number: 916, message: 'no' })).toBeNull();
  });

  test('refused: none, a scalar function, a value for an OUTPUT, an unknown argument', () => {
    expect(refusal(() => planMssql(call('dbo.p'), ['dbo', 'p'], []))).toMatchObject({ code: 'unknown_procedure' });
    expect(refusal(() => planMssql(call('dbo.f'), ['dbo', 'f'], [param({ object_type: 'FN', name: '', parameter_id: 0 })])))
      .toMatchObject({ reason: 'no_result_set' });
    expect(refusal(() => planMssql(call('dbo.p', [{ name: 'total', type: 'number', value: '1' }]), ['dbo', 'p'], [param({ name: '@total', is_output: true })])))
      .toMatchObject({ reason: 'out_argument' });
    expect(refusal(() => planMssql(call('dbo.p', [{ name: 'x', type: 'text', value: '1' }]), ['dbo', 'p'], [param({})])))
      .toMatchObject({ reason: 'unknown_argument' });
  });
});

describe('MySQL: a procedure\'s CALL', () => {
  const p = (position: number, mode: string, name: string): MysqlParameter => ({ routine_type: 'PROCEDURE', position, mode, name });

  test('IN values bound and cast, an OUT into xcube\'s session variable', () => {
    expect(planMysql(
      call('shop.orders', [{ name: 'region', type: 'text', value: 'EU' }, { name: 'since', type: 'date', value: '2024-01-02' }]),
      ['shop', 'orders'],
      [p(1, 'IN', 'region'), p(2, 'IN', 'since'), p(3, 'OUT', 'total')],
    )).toEqual({
      sql: 'CALL `shop`.`orders`(?, CAST(? AS DATE), @xcube_out_1)',
      binds: [{ id: '1', type: 'text', value: 'EU' }, { id: '2', type: 'date', value: '2024-01-02' }],
    });
    expect(planMysql(call('shop.none'), ['shop', 'none'], [{ routine_type: 'PROCEDURE', position: null, mode: null, name: null }]).sql)
      .toBe('CALL `shop`.`none`()');
  });

  test('refused: a function, a missing value (MySQL has no defaults), INOUT, a catalog', () => {
    expect(refusal(() => planMysql(call('s.f'), ['s', 'f'], [{ routine_type: 'FUNCTION', position: 0, mode: null, name: null }])))
      .toMatchObject({ reason: 'no_result_set' });
    expect(refusal(() => planMysql(call('s.p'), ['s', 'p'], [p(1, 'IN', 'a')]))).toMatchObject({ reason: 'missing_value' });
    expect(refusal(() => planMysql(call('s.p'), ['s', 'p'], [p(1, 'INOUT', 'a')]))).toMatchObject({ reason: 'in_out_argument' });
  });
});

describe('TDV: a procedure in a FROM, its arguments in the order given', () => {
  test('each value bound and cast', () => {
    expect(planTdv(
      call('shared.sales.orders', [{ name: 'a', type: 'text', value: 'EU' }, { name: 'b', type: 'number', value: '12' }, { name: 'c', type: 'text', value: null }]),
      ['shared', 'sales', 'orders'],
    )).toEqual({
      sql: 'SELECT * FROM "shared"."sales"."orders"(?, CAST(? AS DECIMAL(38, 0)), NULL)',
      binds: [{ id: '1', type: 'text', value: 'EU' }, { id: '2', type: 'number', value: '12' }],
    });
  });
});

describe('a write the read-only transaction refused has its own reason', () => {
  test('by each database\'s own code, not its words', () => {
    expect(queryFailedReason('postgres', { code: '25006', message: 'cannot execute INSERT in a read-only transaction' })).toBe('read_only_violation');
    expect(queryFailedReason('redshift', { code: '25006' })).toBe('read_only_violation');
    expect(queryFailedReason('mysql', { errno: 1792, code: 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION' })).toBe('read_only_violation');
    expect(queryFailedReason('oracle', { message: 'ORA-01456: may not perform insert/delete/update operation inside a READ ONLY transaction' }))
      .toBe('read_only_violation');
    expect(queryFailedReason('postgres', { code: '42P01', message: 'relation does not exist in a read-only transaction' })).toBeNull();
    expect(queryFailedReason('mssql', { message: 'read-only' })).toBeNull();
  });
});
