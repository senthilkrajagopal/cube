/**
 * Procedure runs (wechart's X-1): a stored procedure, or a function that
 * returns rows, called on a stored connection by its name and its arguments'
 * values, never by SQL text from the client. xcube reads the routine's
 * arguments from the database's own catalogue (their order, modes, and which
 * is the result's cursor), writes the call itself with each value bound, and
 * streams the first result set as an export streams a table.
 *
 * Only a routine the connection allows by its exact name runs
 * (`procedures` on the connection, set by the client's data-source editors).
 * The run is a SQL run (`runs.ts`): its own connection, the database's
 * read-only transaction where it has one, a time cap, and a cancel.
 *
 * Here: the names, the arguments, and each database's catalogue query and
 * call, as pure functions; the sessions (`runner.ts`) run them.
 */
import { ParameterError } from './classify';
import { boundValue, type BoundDialect, type ParameterType, type SqlBind } from './parameters';

/** The argument types a call takes: the SQL runner's, and Spotfire's whole number and long text. */
export type ProcedureArgumentType = ParameterType | 'longinteger' | 'clob';

export const PROCEDURE_ARGUMENT_TYPES: ProcedureArgumentType[] = ['text', 'number', 'date', 'datetime', 'boolean', 'longinteger', 'clob'];

/** One argument as the client names it: `null` passes SQL NULL. */
export interface ProcedureArgument {
  name: string;
  type: ProcedureArgumentType;
  value: string | boolean | null;
}

/** A call as the client asks for it: the routine by its name as the connection allows it, and its arguments. */
export interface ProcedureCall {
  /** Exactly as the connection's `procedures` lists it: `schema.name`, or `catalog.schema.name` where the database takes one. */
  procedure: string;
  arguments: ProcedureArgument[];
}

/** The databases a procedure runs on. */
export type ProcedureDialect = 'postgres' | 'mysql' | 'mssql' | 'oracle' | 'tdv';

export const PROCEDURE_DIALECTS = new Set<string>(['postgres', 'mysql', 'mssql', 'oracle', 'tdv']);

/** Why a call can't be made: its code, and a reason for the client to word where one helps. */
export class ProcedureError extends Error {
  public constructor(
    public readonly code: 'procedure_not_allowed' | 'unknown_procedure' | 'procedure_unsupported' | 'invalid_arguments',
    message: string,
    public readonly reason: string | null = null,
  ) {
    super(message);
    this.name = 'ProcedureError';
  }
}

/** The most procedures one connection may allow, and the longest name. */
export const MAX_PROCEDURES = 10000;

export const MAX_PROCEDURE_NAME = 512;

/** The most arguments one call may name. */
export const MAX_ARGUMENTS = 1000;

/** What no part of a routine's name may hold: a quote, a bracket, a backslash, a control character. */
const UNQUOTABLE = /["'`[\]\\]/;

const hasControl = (name: string) => [...name].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/**
 * A routine's name, as a connection allows it or a call names it, in its
 * parts: `schema.name`, or with a catalog before them. Each part is 1 to 128
 * characters, quoted when the call is written, exactly as given (a database
 * that folds an unquoted name to upper case is named in the catalogue's case).
 * `null` when it can't be one.
 */
export function procedureParts(name: unknown): string[] | null {
  if (typeof name !== 'string' || name === '' || name.length > MAX_PROCEDURE_NAME || UNQUOTABLE.test(name) || hasControl(name)) {
    return null;
  }
  const parts = name.split('.');
  return parts.length >= 2 && parts.length <= 4 && parts.every((p) => p.length >= 1 && p.length <= 128 && p.trim() === p) ? parts : null;
}

/** A connection's allowed procedures, checked and without repeats, in the order given. */
export function checkProcedureList(list: unknown): string[] {
  if (list === undefined || list === null) {
    return [];
  }
  if (!Array.isArray(list) || list.length > MAX_PROCEDURES) {
    throw new ProcedureError('invalid_arguments', `procedures is a list of at most ${MAX_PROCEDURES} routine names`);
  }
  const bad = list.find((name) => !procedureParts(name));
  if (bad !== undefined) {
    throw new ProcedureError(
      'invalid_arguments',
      `${JSON.stringify(String(bad).slice(0, 64))} can't be a procedure's name: schema.name (or catalog.schema.name), each part 1 to 128 characters, no quote, bracket, backslash or control character`,
    );
  }
  return [...new Set(list as string[])];
}

/** How a dialect quotes one part of a name. */
function quotePart(dialect: ProcedureDialect, part: string): string {
  switch (dialect) {
    case 'mysql':
      return `\`${part}\``;
    case 'mssql':
      return `[${part}]`;
    default:
      return `"${part}"`;
  }
}

/** A routine's name, each part quoted for the database. */
export function quotedName(dialect: ProcedureDialect, parts: string[]): string {
  return parts.map((p) => quotePart(dialect, p)).join('.');
}

/**
 * The routine a call names, where the connection allows it: its parts.
 * Throws `procedure_not_allowed` when the connection doesn't list it.
 */
export function allowedParts(call: ProcedureCall, allowed: readonly string[]): string[] {
  const parts = procedureParts(call.procedure);
  if (!parts) {
    throw new ProcedureError('invalid_arguments', `${JSON.stringify(String(call.procedure).slice(0, 64))} can't be a procedure's name`);
  }
  if (!allowed.includes(call.procedure)) {
    throw new ProcedureError('procedure_not_allowed', `This connection doesn't allow procedure "${call.procedure}": its data source's procedures list it by its exact name`);
  }
  return parts;
}

/** How an argument's name is matched against the catalogue's: in any case, without SQL Server's `@`. */
export const argumentKey = (name: string) => name.replace(/^@/, '').toLowerCase();

/** The call's arguments by their key, refused where two name the same one. */
function argumentsByKey(call: ProcedureCall): Map<string, ProcedureArgument> {
  const byKey = new Map<string, ProcedureArgument>();
  for (const argument of call.arguments) {
    const key = argumentKey(argument.name);
    if (byKey.has(key)) {
      throw new ProcedureError('invalid_arguments', `Argument "${argument.name}" is given twice`, 'duplicate_argument');
    }
    byKey.set(key, argument);
  }
  return byKey;
}

/** An argument's value as the SQL runner binds it: Spotfire's whole number a decimal, its long text text. */
function asParameter(argument: ProcedureArgument): { type: ParameterType; value: string | boolean } {
  const { type, value } = argument;
  if (type === 'longinteger') {
    if (typeof value !== 'string' || !/^-?\d{1,38}$/.test(value)) {
      throw new ProcedureError('invalid_arguments', `"${argument.name}" is a Long integer: its value is a whole number's decimal string, such as "-12"`, 'invalid_value');
    }
    return { type: 'number', value };
  }
  return { type: type === 'clob' ? 'text' : type, value: value as string | boolean };
}

/** One value's typed placeholder and bind, `n`-th in the statement; a `ParameterError` as the call's own. */
function bindArgument(dialect: BoundDialect, n: number, argument: ProcedureArgument): { text: string; bind: SqlBind } {
  const { type, value } = asParameter(argument);
  try {
    return boundValue(dialect, n, argument.name, type, value);
  } catch (e) {
    if (e instanceof ParameterError) {
      throw new ProcedureError('invalid_arguments', e.message, 'invalid_value');
    }
    throw e;
  }
}

/** The arguments the catalogue doesn't have, refused by name. */
function refuseUnknown(byKey: Map<string, ProcedureArgument>, known: Set<string>, what: string) {
  const unknown = [...byKey.values()].filter((a) => !known.has(argumentKey(a.name)));
  if (unknown.length) {
    throw new ProcedureError(
      'invalid_arguments',
      `${what} has no argument${unknown.length === 1 ? '' : 's'} ${unknown.map((a) => `"${a.name}"`).join(', ')}`,
      'unknown_argument',
    );
  }
}

/** A plan: the statement the session runs, and its binds. */
export interface SqlPlan {
  sql: string;
  binds: SqlBind[];
}

// ---------------------------------------------------------------- PostgreSQL

/**
 * PostgreSQL's catalogue of a routine: every overload of the name in the
 * schema, each argument's name, mode and type as SQL writes it. `$3`, the
 * catalog, must be the database connected to, where the name has one.
 */
export const PG_CATALOGUE = `
SELECT p.prokind::text AS kind, p.proretset AS returns_set, format_type(p.prorettype, NULL) AS returns,
       p.pronargs::int AS inputs, p.pronargdefaults::int AS defaults,
       coalesce(p.proargnames, ARRAY[]::text[]) AS names,
       coalesce(p.proargmodes::text[], ARRAY[]::text[]) AS modes,
       ARRAY(SELECT format_type(t, NULL) FROM unnest(coalesce(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY AS u(t, i) ORDER BY i) AS types
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = $1 AND p.proname = $2 AND ($3::text IS NULL OR $3::text = current_database())`;

export interface PgRoutine {
  kind: string;
  returns_set: boolean;
  returns: string;
  inputs: number;
  defaults: number;
  names: string[];
  modes: string[];
  types: string[];
}

/** A type as `format_type` writes it, safe to write into a cast. */
const PG_TYPE = /^[A-Za-z0-9_ ."[\](),]+$/;

/** A Postgres call: rows from `SELECT * FROM fn(…)`, or a refcursor's name from `SELECT fn(…)`, then fetched. */
export interface PgPlan extends SqlPlan {
  refcursor: boolean;
}

/** Where the name's parts are: `[catalog.]schema.name`. */
function schemaAndName(parts: string[], dialect: string, catalogs: boolean): { catalog: string | null; schema: string; name: string } {
  if (parts.length === 2) {
    return { catalog: null, schema: parts[0], name: parts[1] };
  }
  if (parts.length === 3 && catalogs) {
    return { catalog: parts[0], schema: parts[1], name: parts[2] };
  }
  throw new ProcedureError(
    'procedure_unsupported',
    `${dialect} names a procedure ${catalogs ? 'schema.name or catalog.schema.name' : 'schema.name'}`,
    parts.length > 2 ? 'package_or_catalog' : 'name',
  );
}

export function pgName(parts: string[]) {
  return schemaAndName(parts, 'PostgreSQL', true);
}

/**
 * The call of a Postgres function: its arguments by name (positionally where
 * one has none), each cast to the type it is declared with; an argument not
 * given takes its default, where it has one. A procedure (`CALL`) or an
 * aggregate is refused: neither answers rows to a SELECT. A linked run's
 * step (`step`), called for what it changes, may be a procedure: `CALL`,
 * without OUT arguments.
 */
export function planPostgres(call: ProcedureCall, parts: string[], found: PgRoutine[], options: { step?: boolean } = {}): PgPlan {
  if (!found.length) {
    throw new ProcedureError('unknown_procedure', `No function "${call.procedure}" in this database`);
  }
  if (found.length > 1) {
    throw new ProcedureError('procedure_unsupported', `"${call.procedure}" names ${found.length} functions (overloads): xcube can't tell which to call`, 'overloaded');
  }
  const [routine] = found;
  const procedure = options.step === true && routine.kind === 'p';
  if (procedure && routine.modes.includes('o')) {
    throw new ProcedureError('procedure_unsupported', `"${call.procedure}" takes an OUT argument, which a step doesn't call`, 'out_argument');
  }
  if (routine.kind !== 'f' && !procedure) {
    throw new ProcedureError(
      'procedure_unsupported',
      routine.kind === 'p'
        ? `"${call.procedure}" is a PostgreSQL procedure, which answers no rows: call a function that returns a set, a table or a refcursor`
        : `"${call.procedure}" isn't a function that returns rows`,
      routine.kind === 'p' ? 'postgres_procedure' : 'not_a_function',
    );
  }
  const modes = routine.modes.length ? routine.modes : routine.types.map(() => 'i');
  const inputs: { name: string; type: string; index: number }[] = [];
  modes.forEach((mode, i) => {
    if (mode === 'v') {
      throw new ProcedureError('procedure_unsupported', `"${call.procedure}" takes a VARIADIC argument, which xcube doesn't call`, 'variadic_argument');
    }
    if (mode === 'i' || mode === 'b') {
      inputs.push({ name: routine.names[i] ?? '', type: routine.types[i], index: inputs.length });
    }
  });
  // An argument without a name is given by its place: `$1`, `$2`…
  const keyOf = (input: { name: string; index: number }) => (input.name ? argumentKey(input.name) : `$${input.index + 1}`);
  const byKey = argumentsByKey(call);
  refuseUnknown(byKey, new Set(inputs.map(keyOf)), `"${call.procedure}"`);
  const firstDefault = routine.inputs - routine.defaults;
  // By name where every argument has one; else by position, the defaults only at the end.
  const named = inputs.every((a) => a.name);
  const binds: SqlBind[] = [];
  const written: string[] = [];
  let defaulted: string | null = null;
  for (const input of inputs) {
    const argument = byKey.get(keyOf(input));
    const label = input.name ? `"${input.name}"` : `$${input.index + 1}`;
    if (!PG_TYPE.test(input.type)) {
      throw new ProcedureError('procedure_unsupported', `"${call.procedure}" takes an argument of a type xcube can't write`, 'argument_type');
    }
    if (!argument) {
      if (input.index < firstDefault) {
        throw new ProcedureError('invalid_arguments', `"${call.procedure}" takes ${label}, which has no default: give it a value, or null`, 'missing_value');
      }
      defaulted = defaulted ?? label;
    } else {
      if (defaulted && !named) {
        throw new ProcedureError(
          'invalid_arguments',
          `"${call.procedure}" takes its arguments by position: ${label} can't follow ${defaulted}, left to its default`,
          'missing_value',
        );
      }
      let value: string;
      if (argument.value === null) {
        value = `CAST(NULL AS ${input.type})`;
      } else {
        const { text, bind } = bindArgument('postgres', binds.length + 1, argument);
        binds.push(bind);
        value = `CAST(${text} AS ${input.type})`;
      }
      written.push(named ? `${quotePart('postgres', input.name)} => ${value}` : value);
    }
  }
  const fn = `${quotePart('postgres', parts[parts.length - 2])}.${quotePart('postgres', parts[parts.length - 1])}(${written.join(', ')})`;
  if (procedure) {
    return { sql: `CALL ${fn}`, binds, refcursor: false };
  }
  const refcursor = !routine.returns_set && routine.returns === 'refcursor';
  return { sql: refcursor ? `SELECT ${fn}` : `SELECT * FROM ${fn}`, binds, refcursor };
}

// ---------------------------------------------------------------- Oracle

/** Oracle's kind of a standalone routine: PROCEDURE or FUNCTION; none, it isn't one (a package's is refused before). */
export const ORACLE_KIND = `SELECT OBJECT_TYPE FROM ALL_PROCEDURES WHERE OWNER = :owner AND OBJECT_NAME = :name AND PROCEDURE_NAME IS NULL
  AND OBJECT_TYPE IN ('PROCEDURE', 'FUNCTION')`;

/** Its arguments, in order: position 0 is a function's result. */
export const ORACLE_ARGUMENTS = `SELECT ARGUMENT_NAME, POSITION, IN_OUT, DATA_TYPE, DEFAULTED, OVERLOAD FROM ALL_ARGUMENTS
 WHERE OWNER = :owner AND OBJECT_NAME = :name AND PACKAGE_NAME IS NULL AND DATA_LEVEL = 0
 ORDER BY SEQUENCE`;

export interface OracleArgument {
  ARGUMENT_NAME: string | null;
  POSITION: number;
  IN_OUT: string;
  DATA_TYPE: string | null;
  DEFAULTED?: string | null;
  OVERLOAD?: string | null;
}

/** An Oracle call: a PL/SQL block, its IN values bound by name (`:p1`…), and its OUT binds xcube adds. */
export interface OraclePlan {
  sql: string;
  binds: SqlBind[];
  /** Arguments to bind as LOBs (Spotfire's clob), by bind id. */
  lobs: Set<string>;
  /** Cursors the call fills, by bind name, the result's (a function's) first. */
  cursors: string[];
  /** Other OUT values, bound and dropped, by bind name. */
  outs: string[];
}

export function oracleName(parts: string[]) {
  if (parts.length !== 2) {
    throw new ProcedureError(
      'procedure_unsupported',
      'Oracle names a standalone procedure or function SCHEMA.NAME; a package\'s (SCHEMA.PACKAGE.NAME) isn\'t called',
      'package_or_catalog',
    );
  }
  return { owner: parts[0], name: parts[1] };
}

/**
 * The PL/SQL block calling an Oracle procedure or function, its arguments by
 * name. A REF CURSOR OUT (or IN OUT) argument, and a function's REF CURSOR
 * result, are bound as cursors xcube reads; other OUT arguments are bound and
 * dropped. An IN OUT argument of another type is refused: its value would
 * have to be a variable.
 */
export function planOracle(call: ProcedureCall, parts: string[], kind: string | null, found: OracleArgument[]): OraclePlan {
  oracleName(parts);
  if (!kind) {
    throw new ProcedureError('unknown_procedure', `No procedure or function "${call.procedure}" this login can see`);
  }
  if (found.some((a) => a.OVERLOAD)) {
    throw new ProcedureError('procedure_unsupported', `"${call.procedure}" is overloaded: xcube can't tell which to call`, 'overloaded');
  }
  const args = found.filter((a) => a.DATA_TYPE !== null && a.POSITION > 0);
  const result = found.find((a) => a.POSITION === 0);
  if (kind === 'FUNCTION' && result?.DATA_TYPE !== 'REF CURSOR') {
    throw new ProcedureError('procedure_unsupported', `"${call.procedure}" is a function returning ${result?.DATA_TYPE ?? 'no'} value, not a REF CURSOR: it answers no rows`, 'no_result_set');
  }
  const byKey = argumentsByKey(call);
  refuseUnknown(byKey, new Set(args.map((a) => argumentKey(a.ARGUMENT_NAME ?? ''))), `"${call.procedure}"`);
  const binds: SqlBind[] = [];
  const lobs = new Set<string>();
  const cursors: string[] = kind === 'FUNCTION' ? ['xc_ret'] : [];
  const outs: string[] = [];
  const written: string[] = [];
  for (const arg of args) {
    const name = arg.ARGUMENT_NAME ?? '';
    const given = byKey.get(argumentKey(name));
    // `null`: left to its default.
    let value: string | null = null;
    if (arg.DATA_TYPE === 'REF CURSOR' && arg.IN_OUT !== 'IN') {
      if (given) {
        throw new ProcedureError('invalid_arguments', `"${name}" is the cursor ${call.procedure} answers its rows in: xcube binds it, give it no value`, 'cursor_argument');
      }
      value = `:xc_c${cursors.length + 1}`;
      cursors.push(`xc_c${cursors.length + 1}`);
    } else if (arg.IN_OUT === 'OUT') {
      if (given) {
        throw new ProcedureError('invalid_arguments', `"${name}" is an OUT argument: it takes no value`, 'out_argument');
      }
      value = `:xc_o${outs.length + 1}`;
      outs.push(`xc_o${outs.length + 1}`);
    } else if (arg.IN_OUT === 'IN/OUT') {
      throw new ProcedureError('procedure_unsupported', `"${call.procedure}" takes "${name}" IN OUT, which xcube doesn't call`, 'in_out_argument');
    } else if (!given) {
      if (arg.DEFAULTED !== 'Y') {
        throw new ProcedureError('invalid_arguments', `"${call.procedure}" takes "${name}", which has no default: give it a value, or null`, 'missing_value');
      }
    } else if (given.value === null) {
      value = 'NULL';
    } else {
      const bound = bindArgument('oracle', binds.length + 1, given);
      binds.push(bound.bind);
      if (given.type === 'clob') {
        lobs.add(bound.bind.id);
      }
      value = bound.text;
    }
    if (value !== null) {
      written.push(`${quotePart('oracle', name)} => ${value}`);
    }
  }
  const target = `${quotedName('oracle', parts)}(${written.join(', ')})`;
  return {
    sql: kind === 'FUNCTION' ? `BEGIN :xc_ret := ${target}; END;` : `BEGIN ${target}; END;`,
    binds,
    lobs,
    cursors,
    outs,
  };
}

// ---------------------------------------------------------------- SQL Server

/**
 * SQL Server's catalogue of a routine: its kind, and each parameter in order
 * (0: a function's result). In the database a three-part name gives
 * (`[db].sys.objects`), as SQL Server runs `EXEC db.schema.name` there; in
 * the database connected to otherwise. A system type's id is the same in
 * every database, so `TYPE_NAME` reads it from any.
 */
export function mssqlCatalogue(catalog: string | null): string {
  const at = catalog === null ? '' : `${quotePart('mssql', catalog)}.`;
  return `SELECT RTRIM(o.type) AS object_type, p.name, p.parameter_id, p.is_output, TYPE_NAME(p.system_type_id) AS type_name
  FROM ${at}sys.objects o
  JOIN ${at}sys.schemas s ON s.schema_id = o.schema_id
  LEFT JOIN ${at}sys.parameters p ON p.object_id = o.object_id
 WHERE s.name = @schema AND o.name = @name AND o.type IN ('P', 'PC', 'IF', 'TF', 'FT', 'FN', 'FS')
 ORDER BY p.parameter_id`;
}

/** The connected database's catalogue: a two-part name's. */
export const MSSQL_CATALOGUE = mssqlCatalogue(null);

/**
 * A catalogue read in another database that SQL Server refused: one that
 * isn't there (208 on its `sys` views, which every database has; 911), or
 * that the login can't open (916, 4060). No routine of the name can be called
 * there either.
 */
export function mssqlCatalogueRefused(call: ProcedureCall, catalog: string | null, error: unknown): ProcedureError | null {
  const number = (error as { number?: unknown } | null)?.number;
  if (catalog === null || ![208, 911, 916, 4060].includes(Number(number))) {
    return null;
  }
  const said = String((error as { message?: unknown })?.message ?? error);
  return new ProcedureError('unknown_procedure', `No procedure or function "${call.procedure}": SQL Server can't read database "${catalog}" for this login (${said})`);
}

export interface MssqlParameter {
  object_type: string;
  name: string | null;
  parameter_id: number | null;
  is_output: boolean | null;
  type_name: string | null;
}

/** A procedure's run as an RPC (`request.execute`): each value as text the server converts to its parameter's type. */
export interface MssqlExecute {
  kind: 'execute';
  procedure: string;
  inputs: { name: string; value: string | boolean | null; bit: boolean }[];
  outputs: string[];
}

export type MssqlPlan = MssqlExecute | (SqlPlan & { kind: 'sql' });

export function mssqlName(parts: string[]) {
  return schemaAndName(parts, 'SQL Server', true);
}

/** A value as text SQL Server reads for a parameter of `type` whatever its language: `datetime` takes 3 digits after the second. */
function mssqlText(argument: ProcedureArgument, type: string): string | boolean {
  const { value } = asParameter(argument);
  const legacy = /^(datetime|smalldatetime)$/i.test(type);
  if (argument.type === 'date' && legacy) {
    return `${value}T00:00:00`;
  }
  if (argument.type === 'datetime' && legacy) {
    return String(value).replace(/(\.\d{3})\d*$/, '$1');
  }
  return value;
}

/**
 * A SQL Server procedure's run: an RPC of it, its arguments by name; one
 * not given takes its default, or fails as SQL Server says. A table-valued
 * function's: `SELECT * FROM f(…)`, every argument by position, `DEFAULT` for
 * one not given. A scalar function is refused.
 */
export function planMssql(call: ProcedureCall, parts: string[], found: MssqlParameter[]): MssqlPlan {
  if (!found.length) {
    const { catalog } = mssqlName(parts);
    throw new ProcedureError('unknown_procedure', `No procedure or function "${call.procedure}" in ${catalog === null ? 'this database' : `database "${catalog}"`}`);
  }
  const type = found[0].object_type;
  if (type === 'FN' || type === 'FS') {
    throw new ProcedureError('procedure_unsupported', `"${call.procedure}" is a scalar function: it answers no rows`, 'no_result_set');
  }
  const params = found.filter((p) => p.name && (p.parameter_id ?? 0) > 0);
  const byKey = argumentsByKey(call);
  refuseUnknown(byKey, new Set(params.map((p) => argumentKey(p.name!))), `"${call.procedure}"`);
  // By the name's own parts: a three-part name runs in its database, as `EXEC db.schema.name` does.
  const { catalog, schema, name } = mssqlName(parts);
  const target = quotedName('mssql', catalog === null ? [schema, name] : [catalog, schema, name]);
  if (type === 'P' || type === 'PC') {
    const inputs: MssqlExecute['inputs'] = [];
    const outputs: string[] = [];
    for (const p of params) {
      const key = argumentKey(p.name!);
      const given = byKey.get(key);
      if (p.is_output) {
        if (given) {
          throw new ProcedureError('invalid_arguments', `"${p.name}" is an OUTPUT parameter: xcube binds it, give it no value`, 'out_argument');
        }
        outputs.push(p.name!.replace(/^@/, ''));
      } else if (given) {
        const value = given.value === null ? null : mssqlText(given, p.type_name ?? '');
        if (value !== null) {
          // Checked as the SQL runner checks a value of its type.
          bindArgument('mssql', 1, given);
        }
        inputs.push({ name: p.name!.replace(/^@/, ''), value, bit: given.type === 'boolean' });
      }
    }
    return { kind: 'execute', procedure: target, inputs, outputs };
  }
  const binds: SqlBind[] = [];
  const written = params.map((p) => {
    const given = byKey.get(argumentKey(p.name!));
    if (!given) {
      return 'DEFAULT';
    }
    if (given.value === null) {
      return 'NULL';
    }
    const { text, bind } = bindArgument('mssql', binds.length + 1, given);
    binds.push(bind);
    return text;
  });
  return { kind: 'sql', sql: `SELECT * FROM ${target}(${written.join(', ')})`, binds };
}

// ---------------------------------------------------------------- MySQL

/** MySQL's (and MariaDB's) catalogue of a routine: its type, and each parameter in order. */
export const MYSQL_CATALOGUE = `SELECT r.ROUTINE_TYPE AS routine_type, p.ORDINAL_POSITION AS position, p.PARAMETER_MODE AS mode, p.PARAMETER_NAME AS name
  FROM information_schema.ROUTINES r
  LEFT JOIN information_schema.PARAMETERS p
    ON p.SPECIFIC_SCHEMA = r.ROUTINE_SCHEMA AND p.SPECIFIC_NAME = r.SPECIFIC_NAME AND p.ROUTINE_TYPE = r.ROUTINE_TYPE
 WHERE r.ROUTINE_SCHEMA = ? AND r.ROUTINE_NAME = ?
 ORDER BY p.ORDINAL_POSITION`;

export interface MysqlParameter {
  routine_type: string;
  position: number | null;
  mode: string | null;
  name: string | null;
}

export function mysqlName(parts: string[]) {
  return schemaAndName(parts, 'MySQL', false);
}

/**
 * A MySQL procedure's `CALL`, each IN value bound in its place, an OUT one
 * into a session variable of xcube's (dropped). MySQL has no defaults: every
 * IN argument is given, or null. A function (one value) is refused.
 */
export function planMysql(call: ProcedureCall, parts: string[], found: MysqlParameter[]): SqlPlan {
  if (!found.length) {
    throw new ProcedureError('unknown_procedure', `No procedure "${call.procedure}" in this database`);
  }
  if (found[0].routine_type !== 'PROCEDURE') {
    throw new ProcedureError('procedure_unsupported', `"${call.procedure}" is a function: it answers one value, no rows`, 'no_result_set');
  }
  const params = found.filter((p) => p.name && (p.position ?? 0) > 0);
  const byKey = argumentsByKey(call);
  refuseUnknown(byKey, new Set(params.map((p) => argumentKey(p.name!))), `"${call.procedure}"`);
  const binds: SqlBind[] = [];
  let outs = 0;
  const written = params.map((p) => {
    const given = byKey.get(argumentKey(p.name!));
    if (p.mode === 'OUT') {
      if (given) {
        throw new ProcedureError('invalid_arguments', `"${p.name}" is an OUT parameter: it takes no value`, 'out_argument');
      }
      outs += 1;
      return `@xcube_out_${outs}`;
    }
    if (p.mode === 'INOUT') {
      throw new ProcedureError('procedure_unsupported', `"${call.procedure}" takes "${p.name}" INOUT, which xcube doesn't call`, 'in_out_argument');
    }
    if (!given) {
      throw new ProcedureError('invalid_arguments', `"${call.procedure}" takes "${p.name}": MySQL has no defaults, give it a value or null`, 'missing_value');
    }
    if (given.value === null) {
      return 'NULL';
    }
    const { text, bind } = bindArgument('mysql', binds.length + 1, given);
    binds.push(bind);
    return text;
  });
  return { sql: `CALL ${quotedName('mysql', parts)}(${written.join(', ')})`, binds };
}

// ---------------------------------------------------------------- TDV

/**
 * A TDV procedure, called in a FROM as TDV takes one that returns a cursor:
 * `SELECT * FROM "path"."to"."proc"(?, …)`, its arguments in the order the
 * call gives them (xcube reads no TDV catalogue).
 */
export function planTdv(call: ProcedureCall, parts: string[]): SqlPlan {
  argumentsByKey(call);
  const binds: SqlBind[] = [];
  const written = call.arguments.map((argument) => {
    if (argument.value === null) {
      return 'NULL';
    }
    const { text, bind } = bindArgument('tdv', binds.length + 1, argument);
    binds.push(bind);
    return text;
  });
  return { sql: `SELECT * FROM ${quotedName('tdv', parts)}(${written.join(', ')})`, binds };
}

/** What a run logs and answers of a call: its routine, never its values. */
export function redactedCall(call: ProcedureCall): string {
  return `CALL ${call.procedure}(${call.arguments.map(() => '?').join(', ')})`;
}
