/**
 * Procedure runs end to end (wechart's X-1): a routine the connection allows,
 * called by its name and its arguments' values, its first result set streamed
 * as an export's NDJSON; and describes (X-3), a statement's columns without
 * its rows. The PostgreSQL data source is the test database
 * itself; each other server runs its part when given:
 *
 *   XCUBE_TEST_DATABASE_URL        xcube's store (Postgres), always needed
 *   INTROSPECTION_TEST_MYSQL       a MySQL as host:port (user root, password test, database test)
 *   XCUBE_TEST_MSSQL               a SQL Server as host:port (user sa, password Xcube-test-Pass1)
 *   XCUBE_TEST_ORACLE              an Oracle as host:port (gvenzl/oracle-free: PDB FREEPDB1, user xcube, password xcube_test_pass1)
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import bodyParser from 'body-parser';
import express from 'express';
import request from 'supertest';
import { Client } from 'pg';

import {
  DEFAULT_TOKENS, generateCredentialKey, sealSecretV1, XcubeRuntime, type XcubeSettings,
} from '../../src';
import { initAdminRoutes } from '../../src/admin/routes';

const DATABASE_URL = process.env.XCUBE_TEST_DATABASE_URL;
const describeWithDatabase = DATABASE_URL ? describe : describe.skip;
const MYSQL = process.env.INTROSPECTION_TEST_MYSQL;
const MSSQL = process.env.XCUBE_TEST_MSSQL;
const ORACLE = process.env.XCUBE_TEST_ORACLE;

jest.setTimeout(180 * 1000);

const ADMIN_TOKEN = 'admin-token-0123456789abcdef-procedures';

/** An NDJSON answer's lines. */
const linesOf = (text: string) => text.trim().split('\n').map((line) => JSON.parse(line));

describeWithDatabase('procedure runs: a routine the connection allows, its first result set streamed', () => {
  const suffix = crypto.randomBytes(4).toString('hex');
  const schema = `xcube_p_${suffix}`;
  const warehouse = `proc_w_${suffix}`;
  const model = `proc-${suffix}`;
  const url = new URL(DATABASE_URL ?? 'postgres://x@localhost/x');
  const target = { host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1), ssl: false };
  let keysDir: string;
  let key: ReturnType<typeof generateCredentialKey>;
  let runtime: XcubeRuntime;
  let server: http.Server;

  const sql = async (text: string) => {
    const client = new Client({ connectionString: DATABASE_URL });
    await client.connect();
    try {
      return (await client.query(text)).rows;
    } finally {
      await client.end();
    }
  };

  beforeAll(async () => {
    await sql(`CREATE SCHEMA ${warehouse};
      CREATE TABLE ${warehouse}.orders (id int PRIMARY KEY, region text, amount numeric(10, 2));
      INSERT INTO ${warehouse}.orders SELECT n, CASE WHEN n % 2 = 0 THEN 'EU' ELSE 'US' END, n * 1.5 FROM generate_series(1, 10) n;
      CREATE TABLE ${warehouse}.audit (n int);
      CREATE FUNCTION ${warehouse}.orders_of(region text, above int DEFAULT 0) RETURNS TABLE (id int, region text, amount numeric)
        LANGUAGE sql STABLE AS $$ SELECT o.id, o.region, o.amount FROM ${warehouse}.orders o WHERE o.region = $1 AND o.id > $2 ORDER BY o.id $$;
      CREATE FUNCTION ${warehouse}.cursor_of(region text) RETURNS refcursor LANGUAGE plpgsql AS $$
        DECLARE c refcursor; BEGIN OPEN c FOR SELECT o.id, o.amount FROM ${warehouse}.orders o WHERE o.region = cursor_of.region ORDER BY o.id; RETURN c; END $$;
      CREATE FUNCTION ${warehouse}.writes() RETURNS SETOF int LANGUAGE sql VOLATILE AS $$ INSERT INTO ${warehouse}.audit VALUES (1) RETURNING n $$;
      CREATE PROCEDURE ${warehouse}.a_procedure() LANGUAGE sql AS $$ SELECT 1 $$;`);

    keysDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcube-credential-keys-'));
    key = generateCredentialKey();
    fs.writeFileSync(path.join(keysDir, `${key.kid}.pem`), key.pem);
    fs.writeFileSync(path.join(keysDir, `${key.kid}.check`), key.check);
    const settings: XcubeSettings = {
      databaseUrl: DATABASE_URL!,
      schema,
      migrate: true,
      pollIntervalMs: 60000,
      pollIntervalDownMs: 1000,
      retireGraceMs: 60000,
      keepRevisions: 10,
      limits: { maxBytes: 1024 * 1024, maxFileBytes: 256 * 1024, maxFiles: 100, fileTypes: 'yaml' },
      compileQueue: 4,
      compileWaitMs: 60000,
      catchUpMs: 10000,
      adminTokens: [ADMIN_TOKEN],
      maxModels: 100,
      modules: { packMin: 1, packMax: 300 },
      credentials: { dir: keysDir, kids: [key.kid], activeKid: key.kid },
      tokens: { ...DEFAULT_TOKENS },
    };
    runtime = new XcubeRuntime(settings, { logger: () => undefined });
    await runtime.start();
    const app = express();
    app.use(bodyParser.json({ limit: '50mb' }));
    initAdminRoutes(app, '/cubejs-api', runtime, () => undefined);
    server = app.listen(0);
  });

  afterAll(async () => {
    server?.close();
    await runtime?.stop();
    fs.rmSync(keysDir, { recursive: true, force: true });
    await sql(`DROP SCHEMA IF EXISTS ${schema} CASCADE; DROP SCHEMA IF EXISTS ${warehouse} CASCADE;`).catch(() => undefined);
  });

  const base = `/cubejs-api/v1/semantic/models/${model}`;
  const admin = (method: 'put' | 'post' | 'get', route: string, body?: object) => {
    const req = request(server)[method](`${base}${route}`).set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    return body ? req.send(body) : req;
  };
  const seal = (secret: string, fields: object, driver: any, field = 'password') => sealSecretV1(key.jwk.x, key.kid, driver, field, fields as any, secret);
  const call = (connection: string, procedure: string, args: object[] = []) => admin('post', `/connections/${connection}/procedure`, {
    runId: crypto.randomUUID(), procedure, arguments: args,
  }).buffer(true).parse((res, done) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      text += chunk;
    });
    res.on('end', () => done(null, text));
  });
  const streamed = async (connection: string, procedure: string, args: object[] = []) => {
    const res = await call(connection, procedure, args);
    expect(res.status).toBe(200);
    return linesOf(res.body);
  };

  test('PostgreSQL: the allow-list, a set-returning function by its arguments\' names, a refcursor, and the refusals', async () => {
    const allowed = [`${warehouse}.orders_of`, `${warehouse}.cursor_of`, `${warehouse}.writes`, `${warehouse}.a_procedure`, `${warehouse}.missing`];
    const stored = await admin('put', '/connections/default', {
      baseVersion: null,
      folderId: 'froot',
      driver: 'postgres',
      authMethod: 'password',
      fields: { ...target, user: url.username },
      sealed: { password: seal(decodeURIComponent(url.password), target, 'postgres') },
      procedures: allowed,
    }).expect(200);
    expect(stored.body.procedures).toEqual(allowed);
    expect((await admin('get', '/connections').expect(200)).body.connections[0].procedures).toEqual(allowed);

    // A default left out; a value that would be SQL is a value.
    expect(await streamed('default', `${warehouse}.orders_of`, [{ name: 'region', type: 'text', value: 'EU' }])).toEqual([
      { columns: [{ name: 'id', type: 'int4' }, { name: 'region', type: 'text' }, { name: 'amount', type: 'numeric' }] },
      [2, 'EU', '3.00'], [4, 'EU', '6.00'], [6, 'EU', '9.00'], [8, 'EU', '12.00'], [10, 'EU', '15.00'],
      { end: expect.objectContaining({ rows: 5, ignoredResultSets: 0 }) },
    ]);
    const twice = await streamed('default', `${warehouse}.orders_of`, [
      { name: 'above', type: 'longinteger', value: '6' }, { name: 'REGION', type: 'text', value: 'EU' },
    ]);
    expect(twice.slice(1, -1)).toEqual([[8, 'EU', '12.00'], [10, 'EU', '15.00']]);
    const injected = await streamed('default', `${warehouse}.orders_of`, [{ name: 'region', type: 'text', value: 'EU\'; DROP TABLE x; --' }]);
    expect(injected[injected.length - 1]).toEqual({ end: expect.objectContaining({ rows: 0 }) });
    // A refcursor, fetched in the run's transaction.
    expect((await streamed('default', `${warehouse}.cursor_of`, [{ name: 'region', type: 'text', value: 'US' }])).slice(0, 3)).toEqual([
      { columns: [{ name: 'id', type: 'int4' }, { name: 'amount', type: 'numeric' }] }, [1, '1.50'], [3, '4.50'],
    ]);

    const refused = async (procedure: string, args: object[], status: number) => (await call('default', procedure, args).expect(status)).body;
    expect(JSON.parse(await refused(`${warehouse}.other`, [], 403))).toMatchObject({ code: 'procedure_not_allowed', statement: 'call' });
    expect(JSON.parse(await refused(`${warehouse}.missing`, [], 404))).toMatchObject({ code: 'unknown_procedure' });
    expect(JSON.parse(await refused(`${warehouse}.a_procedure`, [], 400))).toMatchObject({ code: 'procedure_unsupported', reason: 'postgres_procedure' });
    expect(JSON.parse(await refused(`${warehouse}.orders_of`, [], 400))).toMatchObject({ code: 'invalid_arguments', reason: 'missing_value' });
    const badValue = JSON.parse(await refused(`${warehouse}.orders_of`, [{ name: 'region', type: 'text', value: 'EU' }, { name: 'above', type: 'number', value: 'many' }], 400));
    expect(badValue).toMatchObject({ code: 'invalid_arguments', reason: 'invalid_value', redactedSql: `CALL ${warehouse}.orders_of(?, ?)` });
    expect(JSON.stringify(badValue)).not.toContain('EU');
    // Read-only: a function that writes fails, and wrote nothing. Its columns came first: the failure is the last line.
    const writes = await streamed('default', `${warehouse}.writes`);
    expect(writes[writes.length - 1]).toMatchObject({ error: { code: 'query_failed', reason: 'read_only_violation' } });
    expect(await sql(`SELECT count(*)::int AS n FROM ${warehouse}.audit`)).toEqual([{ n: 0 }]);

    // A list naming no procedure clears it.
    await admin('put', '/connections/default', {
      baseVersion: stored.body.version,
      folderId: 'froot',
      driver: 'postgres',
      authMethod: 'password',
      fields: { ...target, user: url.username },
      sealed: { password: seal(decodeURIComponent(url.password), target, 'postgres') },
    }).expect(200);
    expect(JSON.parse((await call('default', `${warehouse}.orders_of`, [{ name: 'region', type: 'text', value: 'EU' }]).expect(403)).body).code)
      .toBe('procedure_not_allowed');
    const badList = await admin('put', '/connections/bad', {
      baseVersion: null, folderId: 'froot', driver: 'postgres', authMethod: 'password', fields: { ...target, user: url.username }, sealed: {}, procedures: ['no-schema'],
    });
    expect(badList.status).toBe(400);
  });

  (MYSQL ? test : test.skip)('MySQL: a CALL\'s first result set, an OUT into a session variable, the others counted', async () => {
    const [host, port] = MYSQL!.split(':');
    const mysql = (await import('mysql2/promise')).default;
    const conn = await mysql.createConnection({ host, port: Number(port || 3306), user: 'root', password: 'test', database: 'test', multipleStatements: true });
    const name = `proc_${suffix}`;
    try {
      await conn.query(`CREATE PROCEDURE ${name}(IN p_region VARCHAR(8), IN p_since DATE, OUT p_total INT)
        BEGIN
          SELECT p_region AS region, p_since AS since, 1 AS n UNION ALL SELECT p_region, p_since, 2;
          SELECT 'second' AS other;
          SET p_total = 2;
        END`);
      await conn.query(`CREATE TABLE ${name}_t (n int)`);
      await conn.query(`CREATE PROCEDURE ${name}_w() BEGIN INSERT INTO ${name}_t VALUES (1); SELECT 1 AS n; END`);
      const fields = { host, port: Number(port || 3306), database: 'test', ssl: false };
      await admin('put', '/connections/mysql', {
        baseVersion: null,
        folderId: 'froot',
        driver: 'mysql',
        authMethod: 'password',
        fields: { ...fields, user: 'root' },
        sealed: { password: seal('test', fields, 'mysql') },
        procedures: [`test.${name}`, `test.${name}_w`],
      }).expect(200);
      const lines = await streamed('mysql', `test.${name}`, [
        { name: 'p_region', type: 'text', value: 'EU' }, { name: 'p_since', type: 'date', value: '2024-01-02' },
      ]);
      expect(lines[0].columns.map((c: any) => c.name)).toEqual(['region', 'since', 'n']);
      expect(lines.slice(1, -1).map((row: any[]) => [row[0], row[2]])).toEqual([['EU', '1'], ['EU', '2']]);
      expect(lines[lines.length - 1]).toEqual({ end: expect.objectContaining({ rows: 2, ignoredResultSets: 1 }) });
      expect(JSON.parse((await call('mysql', `test.${name}`, [{ name: 'p_region', type: 'text', value: 'EU' }]).expect(400)).body))
        .toMatchObject({ code: 'invalid_arguments', reason: 'missing_value' });
      // A write the read-only transaction refuses: its own reason.
      expect(JSON.parse((await call('mysql', `test.${name}_w`).expect(422)).body)).toMatchObject({ code: 'query_failed', reason: 'read_only_violation' });
    } finally {
      await conn.query(`DROP PROCEDURE IF EXISTS ${name}_w`).catch(() => undefined);
      await conn.query(`DROP TABLE IF EXISTS ${name}_t`).catch(() => undefined);
      await conn.query(`DROP PROCEDURE IF EXISTS ${name}`).catch(() => undefined);
      await conn.end();
    }
  });

  (MSSQL ? test : test.skip)('SQL Server: a procedure as an RPC (OUTPUT bound, its later result sets counted), and a table-valued function', async () => {
    const [host, port] = MSSQL!.split(':');
    const fields = { host, port: Number(port || 1433), database: 'master', encrypt: false, trustServerCertificate: true };
    await admin('put', '/connections/mssql', {
      baseVersion: null,
      folderId: 'froot',
      driver: 'mssql',
      authMethod: 'sql-login',
      fields: { ...fields, user: 'sa' },
      sealed: { password: seal('Xcube-test-Pass1', fields, 'mssql') },
      procedures: [`dbo.proc_${suffix}`, `dbo.tvf_${suffix}`, `dbo.scalar_${suffix}`, `dbo.writes_${suffix}`],
    }).expect(200);
    // eslint-disable-next-line global-require
    const mssql = require('mssql');
    const pool = await new mssql.ConnectionPool({
      server: host, port: Number(port || 1433), user: 'sa', password: 'Xcube-test-Pass1', database: 'master', options: { encrypt: false, trustServerCertificate: true },
    }).connect();
    try {
      await pool.request().batch(`CREATE PROCEDURE dbo.proc_${suffix} @region nvarchar(8), @n int, @at datetime, @total int OUTPUT AS
        BEGIN
          SET NOCOUNT ON;
          SELECT @region AS region, @n * 2 AS doubled, @at AS at;
          SELECT 'second' AS other;
          SET @total = 1;
        END`);
      await pool.request().batch(`CREATE FUNCTION dbo.tvf_${suffix}(@a int, @b nvarchar(8) = N'dflt') RETURNS TABLE AS RETURN (SELECT @a + 1 AS a, @b AS b)`);
      await pool.request().batch(`CREATE FUNCTION dbo.scalar_${suffix}(@a int) RETURNS int AS BEGIN RETURN @a END`);
      await pool.request().batch(`CREATE TABLE dbo.written_${suffix} (n int)`);
      await pool.request().batch(`CREATE PROCEDURE dbo.writes_${suffix} AS BEGIN SET NOCOUNT ON; INSERT INTO dbo.written_${suffix} VALUES (1); SELECT 1 AS n; END`);

      const lines = await streamed('mssql', `dbo.proc_${suffix}`, [
        { name: '@region', type: 'text', value: 'EU' },
        { name: 'n', type: 'longinteger', value: '21' },
        { name: 'at', type: 'datetime', value: '2024-01-02T03:04:05.123456' },
      ]);
      expect(lines[0]).toEqual({ columns: [{ name: 'region', type: 'nvarchar' }, { name: 'doubled', type: 'int' }, { name: 'at', type: 'datetime' }] });
      expect(lines[1].slice(0, 2)).toEqual(['EU', '42']);
      expect(lines[lines.length - 1]).toEqual({ end: expect.objectContaining({ rows: 1, ignoredResultSets: 1 }) });
      expect((await streamed('mssql', `dbo.tvf_${suffix}`, [{ name: 'a', type: 'number', value: '1' }])).slice(1, -1)).toEqual([['2', 'dflt']]);
      expect(JSON.parse((await call('mssql', `dbo.scalar_${suffix}`, [{ name: 'a', type: 'number', value: '1' }]).expect(400)).body))
        .toMatchObject({ code: 'procedure_unsupported', reason: 'no_result_set' });
      // No read-only transaction on SQL Server: the write succeeds, and is rolled back with the run.
      expect((await streamed('mssql', `dbo.writes_${suffix}`)).slice(1, -1)).toEqual([['1']]);
      expect(Number((await pool.request().query(`SELECT COUNT(*) AS n FROM dbo.written_${suffix}`)).recordset[0].n)).toBe(0);
    } finally {
      for (const drop of [
        `PROCEDURE dbo.proc_${suffix}`, `FUNCTION dbo.tvf_${suffix}`, `FUNCTION dbo.scalar_${suffix}`, `PROCEDURE dbo.writes_${suffix}`, `TABLE dbo.written_${suffix}`,
      ]) {
        await pool.request().batch(`DROP ${drop}`).catch(() => undefined);
      }
      await pool.close();
    }
  });

  (MSSQL ? test : test.skip)('SQL Server: a procedure in another database on the server, by its three-part name', async () => {
    const [host, port] = MSSQL!.split(':');
    const fields = { host, port: Number(port || 1433), database: 'master', encrypt: false, trustServerCertificate: true };
    const other = `xc_other_${suffix}`;
    await admin('put', '/connections/mssql3', {
      baseVersion: null,
      folderId: 'froot',
      driver: 'mssql',
      authMethod: 'sql-login',
      fields: { ...fields, user: 'sa' },
      sealed: { password: seal('Xcube-test-Pass1', fields, 'mssql') },
      procedures: [`${other}.MIS.named_model`, `${other}.MIS.tvf`, `${other}.MIS.missing`, `xc_nowhere_${suffix}.dbo.p`, 'dbo.named_model'],
    }).expect(200);
    // eslint-disable-next-line global-require
    const mssql = require('mssql');
    const pool = await new mssql.ConnectionPool({
      server: host, port: Number(port || 1433), user: 'sa', password: 'Xcube-test-Pass1', database: 'master', options: { encrypt: false, trustServerCertificate: true },
    }).connect();
    try {
      await pool.request().batch(`CREATE DATABASE [${other}]`);
      await pool.request().batch(`USE [${other}]; EXEC('CREATE SCHEMA MIS');
        EXEC('CREATE PROCEDURE MIS.named_model @model nvarchar(16), @n int = 2 AS BEGIN SET NOCOUNT ON; SELECT @model AS model, @n AS n, DB_NAME() AS db; END');
        EXEC('CREATE FUNCTION MIS.tvf(@a int) RETURNS TABLE AS RETURN (SELECT @a + 1 AS a, DB_NAME() AS db)');`);

      // Connected to master; the procedure is found in, and runs in, its own database.
      const lines = await streamed('mssql3', `${other}.MIS.named_model`, [{ name: 'model', type: 'text', value: 'TLST' }]);
      expect(lines[0]).toEqual({ columns: [{ name: 'model', type: 'nvarchar' }, { name: 'n', type: 'int' }, { name: 'db', type: 'nvarchar' }] });
      expect(lines.slice(1, -1)).toEqual([['TLST', '2', other]]);
      expect((await streamed('mssql3', `${other}.MIS.tvf`, [{ name: 'a', type: 'number', value: '1' }])).slice(1, -1)).toEqual([['2', other]]);
      // Not there: in that database, in a database that doesn't exist, and a two-part name still in master only.
      expect(JSON.parse((await call('mssql3', `${other}.MIS.missing`).expect(404)).body)).toMatchObject({ code: 'unknown_procedure' });
      expect(JSON.parse((await call('mssql3', `xc_nowhere_${suffix}.dbo.p`).expect(404)).body)).toMatchObject({ code: 'unknown_procedure' });
      expect(JSON.parse((await call('mssql3', 'dbo.named_model').expect(404)).body)).toMatchObject({ code: 'unknown_procedure' });
    } finally {
      await pool.request().batch(`IF DB_ID(N'${other}') IS NOT NULL BEGIN ALTER DATABASE [${other}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${other}]; END`)
        .catch(() => undefined);
      await pool.close();
    }
  });

  (ORACLE ? test : test.skip)('Oracle: a REF CURSOR OUT, a function returning one, an implicit result, and an OUT dropped', async () => {
    const [host, port] = ORACLE!.split(':');
    const fields = { host, port: Number(port || 1521), database: 'FREEPDB1' };
    const tag = `P_${suffix}`.toUpperCase();
    await admin('put', '/connections/oracle', {
      baseVersion: null,
      folderId: 'froot',
      driver: 'oracle',
      authMethod: 'password',
      fields: { ...fields, user: 'xcube' },
      sealed: { password: seal('xcube_test_pass1', fields, 'oracle') },
      procedures: [`XCUBE.${tag}_P`, `XCUBE.${tag}_F`, `XCUBE.${tag}_I`, `XCUBE.${tag}_W`],
    }).expect(200);
    // eslint-disable-next-line global-require
    const oracledb = require('oracledb');
    const conn = await oracledb.getConnection({ user: 'xcube', password: 'xcube_test_pass1', connectString: `${host}:${port}/FREEPDB1` });
    try {
      await conn.execute(`CREATE TABLE ${tag}_T (n NUMBER)`);
      await conn.execute(`CREATE OR REPLACE PROCEDURE ${tag}_P(p_region IN VARCHAR2, p_year IN NUMBER, p_note IN CLOB DEFAULT NULL,
          p_rows OUT SYS_REFCURSOR, p_count OUT NUMBER) AS
        BEGIN
          OPEN p_rows FOR SELECT p_region AS region, p_year + level AS year FROM dual CONNECT BY level <= 3;
          p_count := 3;
        END;`);
      await conn.execute(`CREATE OR REPLACE FUNCTION ${tag}_F(p_on IN DATE) RETURN SYS_REFCURSOR AS c SYS_REFCURSOR;
        BEGIN OPEN c FOR SELECT TO_CHAR(p_on, 'YYYY-MM-DD') AS on_day FROM dual; RETURN c; END;`);
      await conn.execute(`CREATE OR REPLACE PROCEDURE ${tag}_I AS c SYS_REFCURSOR;
        BEGIN OPEN c FOR SELECT 'implicit' AS how FROM dual; DBMS_SQL.RETURN_RESULT(c); END;`);
      await conn.execute(`CREATE OR REPLACE PROCEDURE ${tag}_W(p_rows OUT SYS_REFCURSOR) AS
        BEGIN INSERT INTO ${tag}_T VALUES (1); OPEN p_rows FOR SELECT 1 AS n FROM dual; END;`);

      expect(await streamed('oracle', `XCUBE.${tag}_P`, [
        { name: 'P_REGION', type: 'text', value: 'EU' }, { name: 'p_year', type: 'longinteger', value: '2020' },
      ])).toEqual([
        { columns: [{ name: 'REGION', type: 'VARCHAR2' }, { name: 'YEAR', type: 'NUMBER' }] },
        ['EU', 2021], ['EU', 2022], ['EU', 2023],
        { end: expect.objectContaining({ rows: 3, ignoredResultSets: 0 }) },
      ]);
      expect((await streamed('oracle', `XCUBE.${tag}_P`, [
        { name: 'P_REGION', type: 'text', value: 'EU' }, { name: 'P_YEAR', type: 'number', value: '1' }, { name: 'P_NOTE', type: 'clob', value: 'x'.repeat(100000) },
      ])).length).toBe(5);
      expect((await streamed('oracle', `XCUBE.${tag}_F`, [{ name: 'P_ON', type: 'date', value: '2024-02-29' }])).slice(1, -1)).toEqual([['2024-02-29']]);
      expect((await streamed('oracle', `XCUBE.${tag}_I`)).slice(1, -1)).toEqual([['implicit']]);
      // Read-only: a procedure that writes fails.
      expect(JSON.parse((await call('oracle', `XCUBE.${tag}_W`).expect(422)).body)).toMatchObject({ code: 'query_failed', reason: 'read_only_violation' });
      expect(JSON.parse((await call('oracle', `XCUBE.${tag}_P`, [{ name: 'P_ROWS', type: 'text', value: 'x' }]).expect(400)).body))
        .toMatchObject({ code: 'invalid_arguments' });
    } finally {
      for (const drop of [`PROCEDURE ${tag}_P`, `FUNCTION ${tag}_F`, `PROCEDURE ${tag}_I`, `PROCEDURE ${tag}_W`, `TABLE ${tag}_T`]) {
        await conn.execute(`DROP ${drop}`).catch(() => undefined);
      }
      await conn.close();
    }
  });

  describe('describe: a statement\'s columns and types without its rows, named as a run names them', () => {
    const describe = (connection: string, body: object) => admin('post', `/connections/${connection}/describe`, { runId: crypto.randomUUID(), ...body });
    const ran = async (connection: string, body: object) => (await admin('post', `/connections/${connection}/sql`, { runId: crypto.randomUUID(), ...body })
      .expect(200)).body.columns;

    test('PostgreSQL: the statement run wrapped to answer no row; its values bound; a SELECT only', async () => {
      const statement = { sql: `SELECT id, region, amount * 2 AS twice FROM ${warehouse}.orders WHERE region = {{r}}`, parameters: { r: { type: 'text', value: 'EU' } } };
      const res = await describe('default', statement).expect(200);
      expect(res.body).toMatchObject({ method: 'wrap', statement: 'select' });
      expect(res.body.columns).toEqual([{ name: 'id', type: 'int4' }, { name: 'region', type: 'text' }, { name: 'twice', type: 'numeric' }]);
      expect(res.body.columns).toEqual(await ran('default', statement));
      expect(res.body.rows).toBeUndefined();
      expect((await describe('default', { sql: `EXPLAIN SELECT 1` }).expect(400)).body.code).toBe('not_select');
      expect((await describe('default', { sql: `DELETE FROM ${warehouse}.orders` }).expect(400)).body.code).toBe('not_read_only');
    });

    (MYSQL ? test : test.skip)('MySQL: a prepared statement\'s columns, nothing run', async () => {
      const statement = { sql: 'SELECT n, \'x\' AS b, CAST(n AS DECIMAL(10, 2)) AS d FROM (SELECT 1 AS n) t WHERE n = {{v}}', parameters: { v: { type: 'number', value: '1' } } };
      const res = await describe('mysql', statement).expect(200);
      expect(res.body.method).toBe('describe');
      expect(res.body.columns.map((c: any) => c.name)).toEqual(['n', 'b', 'd']);
      expect(res.body.columns).toEqual(await ran('mysql', statement));
    });

    (MSSQL ? test : test.skip)('SQL Server: sp_describe_first_result_set, a CTE and an ORDER BY included; a temp table can\'t be', async () => {
      const statement = {
        sql: 'WITH c AS (SELECT CAST(1 AS int) AS a, N\'x\' AS b, CAST(2.5 AS decimal(10, 2)) AS d) SELECT a, b, d FROM c WHERE b = {{v}} ORDER BY a',
        parameters: { v: { type: 'text', value: 'x' } },
      };
      const res = await describe('mssql', statement).expect(200);
      expect(res.body).toMatchObject({ method: 'describe', columns: [{ name: 'a', type: 'int' }, { name: 'b', type: 'nvarchar' }, { name: 'd', type: 'decimal' }] });
      expect(res.body.columns).toEqual(await ran('mssql', statement));
      expect((await describe('mssql', { sql: 'SELECT * FROM #nowhere' }).expect(422)).body.code).toBe('describe_unsupported');
    });

    (ORACLE ? test : test.skip)('Oracle: the statement parsed, never executed', async () => {
      const statement = { sql: 'SELECT 1 AS a, \'x\' AS b, SYSDATE AS c FROM dual WHERE 1 = {{v}}', parameters: { v: { type: 'number', value: '1' } } };
      const res = await describe('oracle', statement).expect(200);
      expect(res.body.method).toBe('describe');
      expect(res.body.columns).toEqual(await ran('oracle', statement));
    });
  });
});
