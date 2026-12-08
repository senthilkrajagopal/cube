/**
 * Linked runs end to end (wechart's C13): a connection that allows updates
 * runs steps before its read and after it, and the read streamed as an
 * export's, in one transaction, committed only after the last step. The
 * PostgreSQL data source is the test database itself; each other server runs
 * its part when given:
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
import { stepHash } from '../../src/sql/linked';

const DATABASE_URL = process.env.XCUBE_TEST_DATABASE_URL;
const describeWithDatabase = DATABASE_URL ? describe : describe.skip;
const MYSQL = process.env.INTROSPECTION_TEST_MYSQL;
const MSSQL = process.env.XCUBE_TEST_MSSQL;
const ORACLE = process.env.XCUBE_TEST_ORACLE;

jest.setTimeout(180 * 1000);

const ADMIN_TOKEN = 'admin-token-0123456789abcdef-linked-runs';

/** An NDJSON answer's lines. */
const linesOf = (text: string) => text.trim().split('\n').map((line) => JSON.parse(line));

describeWithDatabase('linked runs: steps before and after a read, in one transaction, committed at the end', () => {
  const suffix = crypto.randomBytes(4).toString('hex');
  const schema = `xcube_l_${suffix}`;
  const warehouse = `linked_w_${suffix}`;
  const model = `linked-${suffix}`;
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
      CREATE TABLE ${warehouse}.orders (id int PRIMARY KEY, region text);
      INSERT INTO ${warehouse}.orders SELECT n, CASE WHEN n % 2 = 0 THEN 'EU' ELSE 'US' END FROM generate_series(1, 6) n;
      CREATE TABLE ${warehouse}.audit (n int, note text);
      CREATE PROCEDURE ${warehouse}.note(p_n int, p_note text) LANGUAGE sql AS $$ INSERT INTO ${warehouse}.audit VALUES (p_n, p_note) $$;
      CREATE FUNCTION ${warehouse}.writes() RETURNS SETOF int LANGUAGE sql VOLATILE AS $$ INSERT INTO ${warehouse}.audit VALUES (99, 'fn') RETURNING n $$;`);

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
  const linked = (connection: string, body: object) => admin('post', `/connections/${connection}/linked-run`, { runId: crypto.randomUUID(), ...body })
    .buffer(true)
    .parse((res, done) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        text += chunk;
      });
      res.on('end', () => done(null, text));
    });
  const streamed = async (connection: string, body: object) => {
    const res = await linked(connection, body);
    expect({ status: res.status, body: res.status === 200 ? '' : res.body }).toEqual({ status: 200, body: '' });
    return linesOf(res.body);
  };
  const refused = async (connection: string, body: object, status: number) => {
    const res = await linked(connection, body);
    expect({ status: res.status, body: res.status === status ? '' : res.body }).toEqual({ status, body: '' });
    return JSON.parse(res.body);
  };

  describe('PostgreSQL', () => {
    const fields = { ...target, user: url.username };
    const sealed = () => ({ password: seal(decodeURIComponent(url.password), target, 'postgres') });
    const steps = {
      temp: `CREATE TEMP TABLE picked ON COMMIT DROP AS SELECT id FROM ${warehouse}.orders WHERE region = {{region}}`,
      note: `INSERT INTO ${warehouse}.audit SELECT id, {{note}} FROM picked`,
      cleanup: `DELETE FROM ${warehouse}.audit WHERE n IN ({{ids}})`,
      fails: `INSERT INTO ${warehouse}.audit VALUES ('not a number', 'x')`,
      // Several statements, sent whole without values.
      whole: `INSERT INTO ${warehouse}.audit VALUES (50, 'a'); INSERT INTO ${warehouse}.audit VALUES (51, 'b')`,
      sleeps: 'SELECT pg_sleep(30)',
    };
    const read = { sql: 'SELECT id FROM picked ORDER BY id' };
    let version: number;
    const put = (body: object) => admin('put', '/connections/default', {
      baseVersion: version ?? null, folderId: 'froot', driver: 'postgres', authMethod: 'password', fields, sealed: sealed(), ...body,
    });
    const audit = async () => (await sql(`SELECT n, note FROM ${warehouse}.audit ORDER BY n, note`)).map((r) => [r.n, r.note]);

    beforeAll(async () => {
      const stored = await put({}).expect(200);
      version = stored.body.version;
      expect(stored.body).toMatchObject({ allowUpdates: false, updates: [] });
    });

    afterEach(async () => {
      await sql(`DELETE FROM ${warehouse}.audit`);
    });

    test('refused before anything connects: updates off, then each step by its list, the part and index named', async () => {
      const body = {
        before: [{ sql: steps.temp, parameters: { region: { type: 'text', value: 'EU' } } }],
        read,
        after: [],
      };
      expect(await refused('default', body, 403)).toMatchObject({ code: 'updates_off' });

      const updates = [steps.temp, steps.note, steps.cleanup, steps.fails, steps.whole, steps.sleeps].map(stepHash);
      const stored = await put({ allowUpdates: true, updates, procedures: [`${warehouse}.note`, `${warehouse}.writes`] }).expect(200);
      version = stored.body.version;
      expect(stored.body).toMatchObject({ allowUpdates: true, updates });
      expect((await admin('get', '/connections').expect(200)).body.connections[0]).toMatchObject({ allowUpdates: true, updates });

      // A step whose text isn't on the list, after one that is: refused, naming it, and nothing ran.
      const off = await refused('default', { ...body, after: [{ sql: steps.cleanup, parameters: { ids: { type: 'number', value: ['1'] } } }, { sql: 'DELETE FROM x' }] }, 403);
      expect(off).toMatchObject({ code: 'update_not_allowed', part: 'after', index: 1 });
      expect(await refused('default', { ...body, before: [{ procedure: `${warehouse}.other` }] }, 403))
        .toMatchObject({ code: 'procedure_not_allowed', part: 'before', index: 0 });
      // The read keeps the SQL runner's check.
      expect(await refused('default', { ...body, read: { sql: `DELETE FROM ${warehouse}.orders` } }, 400)).toMatchObject({ code: 'not_read_only', part: 'read', index: 0 });
      expect(await refused('default', { ...body, before: [{ sql: steps.temp }] }, 400)).toMatchObject({ code: 'invalid_parameters', part: 'before', index: 0 });
      expect(await audit()).toEqual([]);
    });

    test('one connection and one transaction: a temp table of a step is the read\'s; the rows each step changed; committed at the end', async () => {
      const lines = await streamed('default', {
        before: [
          { sql: steps.temp, parameters: { region: { type: 'text', value: 'EU' } } },
          { sql: steps.note, parameters: { note: { type: 'text', value: 'picked\'; DROP TABLE x; --' } } },
          { procedure: `${warehouse}.note`, arguments: [{ name: 'p_n', type: 'number', value: ['7', '8'] }, { name: 'p_note', type: 'text', value: ['proc'] }], each: ['p_n', 'p_note'] },
        ],
        read,
        after: [{ sql: steps.whole }, { sql: steps.cleanup, parameters: { ids: { type: 'number', value: ['2', '50'] } } }],
      });
      expect(lines).toEqual([
        { columns: [{ name: 'id', type: 'int4' }] },
        [2], [4], [6],
        {
          end: expect.objectContaining({
            rows: 3,
            steps: [
              // CREATE TABLE AS is tagged SELECT: rows read, not changed.
              { part: 'before', index: 0, rowsAffected: null },
              { part: 'before', index: 1, rowsAffected: 3 },
              { part: 'before', index: 2, rowsAffected: null },
              { part: 'after', index: 0, rowsAffected: 2 },
              { part: 'after', index: 1, rowsAffected: 2 },
            ],
          }),
        },
      ]);
      expect(await audit()).toEqual([[4, 'picked\'; DROP TABLE x; --'], [6, 'picked\'; DROP TABLE x; --'], [7, 'proc'], [8, 'proc'], [51, 'b']]);
    });

    test('a failed after step rolls back what every step did, after the rows came; a failed before step runs nothing more', async () => {
      const lines = await streamed('default', {
        before: [{ sql: steps.temp, parameters: { region: { type: 'text', value: 'US' } } }, { sql: steps.note, parameters: { note: { type: 'text', value: 'x' } } }],
        read,
        after: [{ sql: steps.whole }, { sql: steps.fails }],
      });
      expect(lines.slice(0, 4)).toEqual([{ columns: [{ name: 'id', type: 'int4' }] }, [1], [3], [5]]);
      expect(lines[lines.length - 1]).toMatchObject({ error: { code: 'query_failed', part: 'after', index: 1, rows: 3 } });
      expect(lines.some((l) => l.end)).toBe(false);
      expect(await audit()).toEqual([]);

      const before = await refused('default', {
        before: [{ sql: steps.whole }, { sql: steps.fails }, { sql: steps.whole }],
        read: { sql: 'SELECT 1 AS n' },
        after: [{ sql: steps.whole }],
      }, 422);
      expect(before).toMatchObject({ code: 'query_failed', part: 'before', index: 1 });
      expect(await audit()).toEqual([]);
    });

    test('a failed read runs no after step, and rolls back the before steps', async () => {
      const failed = await refused('default', {
        before: [{ sql: steps.whole }],
        read: { sql: 'SELECT 1 / 0 AS n' },
        after: [{ sql: steps.cleanup, parameters: { ids: { type: 'number', value: ['50'] } } }],
      }, 422);
      expect(failed).toMatchObject({ code: 'query_failed', part: 'read', index: 0 });
      expect(await audit()).toEqual([]);
    });

    test('a cancel by run id stops the running step and rolls back', async () => {
      const runId = crypto.randomUUID();
      const running = admin('post', '/connections/default/linked-run', {
        runId, before: [{ sql: steps.whole }, { sql: steps.sleeps }], read: { sql: 'SELECT 1 AS n' }, after: [],
      }).then((r) => r);
      for (let i = 0; i < 50; i++) {
        const state = await admin('get', `/sql/runs/${runId}`).expect(200);
        if (state.body.state === 'running') {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 500));
      expect((await admin('post', '/sql/cancel', { runId }).expect(200)).body.found).toBe(true);
      const res = await running;
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({ code: 'cancelled', part: 'before', index: 1 });
      expect(await audit()).toEqual([]);
    });

    test('allowing updates changes nothing for the other runs: each keeps its read-only layers', async () => {
      const write = `INSERT INTO ${warehouse}.audit VALUES (1, 'x')`;
      expect((await admin('post', '/connections/default/sql', { runId: crypto.randomUUID(), sql: write }).expect(400)).body.code).toBe('not_read_only');
      expect((await admin('post', '/connections/default/export', { runId: crypto.randomUUID(), sql: write }).expect(400)).body.code).toBe('not_read_only');
      expect((await admin('post', '/connections/default/describe', { runId: crypto.randomUUID(), sql: write }).expect(400)).body.code).toBe('not_read_only');
      const procedure = await admin('post', '/connections/default/procedure', { runId: crypto.randomUUID(), procedure: `${warehouse}.writes`, arguments: [] });
      expect(linesOf(procedure.text).pop()).toMatchObject({ error: { code: 'query_failed', reason: 'read_only_violation' } });
      expect(await audit()).toEqual([]);
    });

    test('a driver without a linked run: no switch, and no run', async () => {
      const ch = { host: 'clickhouse.invalid', port: 8123, database: 'default', ssl: false };
      const res = await admin('put', '/connections/ch', {
        baseVersion: null, folderId: 'froot', driver: 'clickhouse', authMethod: 'password', fields: { ...ch, user: 'u' }, sealed: { password: seal('p', ch, 'clickhouse') }, allowUpdates: true,
      }).expect(400);
      expect(res.body).toMatchObject({ code: 'invalid_connection' });
      expect(JSON.stringify(res.body)).toContain('allowUpdates');
      await admin('put', '/connections/ch', {
        baseVersion: null, folderId: 'froot', driver: 'clickhouse', authMethod: 'password', fields: { ...ch, user: 'u' }, sealed: { password: seal('p', ch, 'clickhouse') },
      }).expect(200);
      expect(await refused('ch', { read: { sql: 'SELECT 1' } }, 400)).toMatchObject({ code: 'linked_run_unsupported', reason: 'clickhouse' });
    });
  });

  (MYSQL ? test : test.skip)('MySQL: steps and a CALL in one transaction, committed at the end; a failure rolls back', async () => {
    const [host, port] = MYSQL!.split(':');
    const mysql = (await import('mysql2/promise')).default;
    const conn = await mysql.createConnection({ host, port: Number(port || 3306), user: 'root', password: 'test', database: 'test' });
    const t = `lr_${suffix}`;
    try {
      await conn.query(`CREATE TABLE ${t} (n int, note varchar(32)) ENGINE=InnoDB`);
      await conn.query(`CREATE PROCEDURE ${t}_p(IN p_n INT) BEGIN INSERT INTO ${t} VALUES (p_n, 'proc'); END`);
      const insert = `INSERT INTO ${t} VALUES ({{n}}, {{note}})`;
      const remove = `DELETE FROM ${t} WHERE n IN ({{ns}})`;
      const fails = `INSERT INTO ${t} VALUES ('x', 'y', 'z')`;
      const fields = { host, port: Number(port || 3306), database: 'test', ssl: false };
      await admin('put', '/connections/mysql', {
        baseVersion: null,
        folderId: 'froot',
        driver: 'mysql',
        authMethod: 'password',
        fields: { ...fields, user: 'root' },
        sealed: { password: seal('test', fields, 'mysql') },
        allowUpdates: true,
        updates: [insert, remove, fails].map(stepHash),
        procedures: [`test.${t}_p`],
      }).expect(200);
      const rows = async () => (await conn.query(`SELECT n, note FROM ${t} ORDER BY n`))[0];
      const lines = await streamed('mysql', {
        before: [
          { sql: insert, parameters: { n: { type: 'number', value: '1' }, note: { type: 'text', value: 'one' } } },
          { procedure: `test.${t}_p`, arguments: [{ name: 'p_n', type: 'number', value: ['2', '3'] }], each: ['p_n'] },
        ],
        read: { sql: `SELECT n, note FROM ${t} ORDER BY n` },
        after: [{ sql: remove, parameters: { ns: { type: 'number', value: ['3'] } } }],
      });
      expect(lines.slice(1, -1).map((r: any[]) => [Number(r[0]), r[1]])).toEqual([[1, 'one'], [2, 'proc'], [3, 'proc']]);
      expect(lines[lines.length - 1]).toEqual({
        end: expect.objectContaining({
          rows: 3,
          steps: [{ part: 'before', index: 0, rowsAffected: 1 }, { part: 'before', index: 1, rowsAffected: null }, { part: 'after', index: 0, rowsAffected: 1 }],
        }),
      });
      expect((await rows() as any[]).map((r) => r.n)).toEqual([1, 2]);

      const failed = await streamed('mysql', {
        before: [{ sql: insert, parameters: { n: { type: 'number', value: '9' }, note: { type: 'text', value: 'nine' } } }],
        read: { sql: `SELECT n FROM ${t} ORDER BY n` },
        after: [{ sql: fails }],
      });
      expect(failed[failed.length - 1]).toMatchObject({ error: { code: 'query_failed', part: 'after', index: 0 } });
      expect((await rows() as any[]).map((r) => r.n)).toEqual([1, 2]);
    } finally {
      await conn.query(`DROP PROCEDURE IF EXISTS ${t}_p`).catch(() => undefined);
      await conn.query(`DROP TABLE IF EXISTS ${t}`).catch(() => undefined);
      await conn.end();
    }
  });

  (MSSQL ? test : test.skip)('SQL Server: a BEGIN TRAN in one step, its COMMIT TRAN in the next, values bound; a #temp table the read sees; a failure rolls back', async () => {
    const [host, port] = MSSQL!.split(':');
    const fields = { host, port: Number(port || 1433), database: 'master', encrypt: false, trustServerCertificate: true };
    const t = `dbo.lr_${suffix}`;
    // The guarded form Spotfire's samples hold: a transaction opened in one step and committed in the next.
    const open = `BEGIN TRAN; INSERT INTO ${t} VALUES ({{n}}, {{note}})`;
    const close = `UPDATE ${t} SET note = {{note}} WHERE n = {{n}}; COMMIT TRAN`;
    // Without values, a batch: a #temp table made inside sp_executesql (a step with values) is dropped as it ends.
    const temp = `SELECT n INTO #picked FROM ${t} WHERE n >= 1`;
    const unguarded = `INSERT INTO ${t} VALUES (100, N'after')`;
    const fails = `INSERT INTO ${t} VALUES ('x', 'y')`;
    // eslint-disable-next-line global-require
    const mssql = require('mssql');
    const pool = await new mssql.ConnectionPool({
      server: host, port: Number(port || 1433), user: 'sa', password: 'Xcube-test-Pass1', database: 'master', options: { encrypt: false, trustServerCertificate: true },
    }).connect();
    try {
      await pool.request().batch(`CREATE TABLE ${t} (n int, note nvarchar(32))`);
      await pool.request().batch(`CREATE PROCEDURE ${t}_p @n int AS BEGIN SET NOCOUNT ON; INSERT INTO ${t} VALUES (@n, N'proc'); SELECT 1 AS dropped; END`);
      await admin('put', '/connections/mssql', {
        baseVersion: null,
        folderId: 'froot',
        driver: 'mssql',
        authMethod: 'sql-login',
        fields: { ...fields, user: 'sa' },
        sealed: { password: seal('Xcube-test-Pass1', fields, 'mssql') },
        allowUpdates: true,
        updates: [open, close, temp, unguarded, fails].map(stepHash),
        procedures: [`${t}_p`],
      }).expect(200);
      const rows = async () => (await pool.request().query(`SELECT n, note FROM ${t} ORDER BY n`)).recordset.map((r: any) => [Number(r.n), r.note]);
      const lines = await streamed('mssql', {
        before: [
          { sql: open, parameters: { n: { type: 'number', value: '1' }, note: { type: 'text', value: 'opened' } } },
          { sql: close, parameters: { n: { type: 'number', value: '1' }, note: { type: 'text', value: 'closed' } } },
          { procedure: `${t}_p`, arguments: [{ name: 'n', type: 'number', value: '2' }] },
          { sql: temp },
        ],
        read: { sql: 'SELECT n FROM #picked ORDER BY n' },
        after: [{ sql: unguarded }],
      });
      expect(lines.slice(1, -1)).toEqual([['1'], ['2']]);
      expect(lines[lines.length - 1]).toEqual({
        end: expect.objectContaining({
          rows: 2,
          steps: [
            { part: 'before', index: 0, rowsAffected: 1 },
            { part: 'before', index: 1, rowsAffected: 1 },
            { part: 'before', index: 2, rowsAffected: null },
            { part: 'before', index: 3, rowsAffected: 2 },
            { part: 'after', index: 0, rowsAffected: 1 },
          ],
        }),
      });
      expect(await rows()).toEqual([[1, 'closed'], [2, 'proc'], [100, 'after']]);

      // A failure rolls back the unguarded forms; what a step committed itself stays committed (the database's rule).
      const failed = await streamed('mssql', {
        before: [{ sql: unguarded }, { sql: temp }],
        read: { sql: 'SELECT n FROM #picked ORDER BY n' },
        after: [{ sql: fails }],
      });
      expect(failed[failed.length - 1]).toMatchObject({ error: { code: 'query_failed', part: 'after', index: 0 } });
      expect(await rows()).toEqual([[1, 'closed'], [2, 'proc'], [100, 'after']]);
    } finally {
      await pool.request().batch(`DROP PROCEDURE IF EXISTS ${t}_p`).catch(() => undefined);
      await pool.request().batch(`DROP TABLE IF EXISTS ${t}`).catch(() => undefined);
      await pool.close();
    }
  });

  (ORACLE ? test : test.skip)('Oracle: a statement and a PL/SQL block as steps, a procedure called per value; a failure rolls back', async () => {
    const [host, port] = ORACLE!.split(':');
    const fields = { host, port: Number(port || 1521), database: 'FREEPDB1' };
    const tag = `L_${suffix}`.toUpperCase();
    const insert = `INSERT INTO ${tag}_T VALUES ({{n}}, {{note}})`;
    const block = `BEGIN UPDATE ${tag}_T SET NOTE = 'block' WHERE N = 1; END;`;
    const fails = `INSERT INTO ${tag}_T VALUES ('x', 'y')`;
    // eslint-disable-next-line global-require
    const oracledb = require('oracledb');
    const conn = await oracledb.getConnection({ user: 'xcube', password: 'xcube_test_pass1', connectString: `${host}:${port}/FREEPDB1` });
    try {
      await conn.execute(`CREATE TABLE ${tag}_T (n NUMBER, note VARCHAR2(32))`);
      await conn.execute(`CREATE OR REPLACE PROCEDURE ${tag}_P(p_n IN NUMBER) AS BEGIN INSERT INTO ${tag}_T VALUES (p_n, 'proc'); END;`);
      await admin('put', '/connections/oracle', {
        baseVersion: null,
        folderId: 'froot',
        driver: 'oracle',
        authMethod: 'password',
        fields: { ...fields, user: 'xcube' },
        sealed: { password: seal('xcube_test_pass1', fields, 'oracle') },
        allowUpdates: true,
        updates: [insert, block, fails].map(stepHash),
        procedures: [`XCUBE.${tag}_P`],
      }).expect(200);
      const rows = async () => ((await conn.execute(`SELECT N, NOTE FROM ${tag}_T ORDER BY N`, [], { outFormat: oracledb.OUT_FORMAT_ARRAY })).rows as unknown[][]);
      const lines = await streamed('oracle', {
        before: [
          { sql: insert, parameters: { n: { type: 'number', value: '1' }, note: { type: 'text', value: 'one' } } },
          { sql: block },
          { procedure: `XCUBE.${tag}_P`, arguments: [{ name: 'P_N', type: 'number', value: ['2', '3'] }], each: ['P_N'] },
        ],
        read: { table: `${tag}_T`, schema: 'XCUBE', columns: ['N', 'NOTE'] },
        after: [],
      });
      expect(lines.slice(1, -1)).toEqual([[1, 'block'], [2, 'proc'], [3, 'proc']]);
      expect(lines[lines.length - 1]).toEqual({
        end: expect.objectContaining({ rows: 3, steps: [{ part: 'before', index: 0, rowsAffected: 1 }, { part: 'before', index: 1, rowsAffected: null }, { part: 'before', index: 2, rowsAffected: null }] }),
      });
      expect(await rows()).toEqual([[1, 'block'], [2, 'proc'], [3, 'proc']]);

      const failed = await streamed('oracle', {
        before: [{ sql: insert, parameters: { n: { type: 'number', value: '9' }, note: { type: 'text', value: 'nine' } } }],
        read: { sql: 'SELECT 1 AS N FROM dual' },
        after: [{ sql: fails }],
      });
      expect(failed[failed.length - 1]).toMatchObject({ error: { code: 'query_failed', part: 'after', index: 0 } });
      expect(await rows()).toEqual([[1, 'block'], [2, 'proc'], [3, 'proc']]);
    } finally {
      for (const drop of [`PROCEDURE ${tag}_P`, `TABLE ${tag}_T`]) {
        await conn.execute(`DROP ${drop}`).catch(() => undefined);
      }
      await conn.close();
    }
  });
});
