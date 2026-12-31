/**
 * The SQL runner end to end: read-only SQL on a model's connection, on one an
 * overlay brings, and on Cube Store, under the admin credential. The
 * PostgreSQL data source is the test database itself. Each other server runs
 * its part when given:
 *
 *   XCUBE_TEST_DATABASE_URL        xcube's store (Postgres), always needed
 *   INTROSPECTION_TEST_MYSQL       a MySQL as host:port (user root, password test, database test)
 *   XCUBE_TEST_DREMIO_URL          a Dremio Software, its first user made by connection-drivers.test.ts or here
 *   XCUBE_TEST_CUBESTORE           a Cube Store as host:port (docker run cubejs/cubestore)
 *   XCUBE_TEST_CUBESTORE_QUERY_TIMEOUT  its CUBESTORE_QUERY_TIMEOUT in seconds; at most 30 runs the run-on case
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

import jwt from 'jsonwebtoken';

import {
  createConfig, DEFAULT_TOKENS, generateCredentialKey, sealSecretV1, XcubeRuntime, XcubeServerCore, type XcubeSettings,
} from '../../src';
import { initAdminRoutes } from '../../src/admin/routes';

const DATABASE_URL = process.env.XCUBE_TEST_DATABASE_URL;
const describeWithDatabase = DATABASE_URL ? describe : describe.skip;
const MYSQL = process.env.INTROSPECTION_TEST_MYSQL;
const DREMIO_URL = process.env.XCUBE_TEST_DREMIO_URL;
const CUBESTORE = process.env.XCUBE_TEST_CUBESTORE;
/** The Cube Store's own CUBESTORE_QUERY_TIMEOUT in seconds: a short one (at most 30) runs the run-on case. */
const CUBESTORE_TIMEOUT = Number(process.env.XCUBE_TEST_CUBESTORE_QUERY_TIMEOUT ?? 120);
const MSSQL = process.env.XCUBE_TEST_MSSQL;
const ORACLE = process.env.XCUBE_TEST_ORACLE;

jest.setTimeout(180 * 1000);

const ADMIN_TOKEN = 'admin-token-0123456789abcdef-sql-runner';
const service = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceJwk = { ...service.publicKey.export({ format: 'jwk' }), kid: 'svc' };
const PASSWORD_MARK = 'sql-runner-wrong-password-4711';

describeWithDatabase('the SQL runner: read-only SQL on a model\'s data sources and Cube Store', () => {
  const suffix = crypto.randomBytes(4).toString('hex');
  const schema = `xcube_t_${suffix}`;
  const warehouse = `sqlr_w_${suffix}`;
  const workspaceDb = `sqlr_ws_${suffix}`;
  const model = `sqlr-${suffix}`;
  const url = new URL(DATABASE_URL ?? 'postgres://x@localhost/x');
  const target = { host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1), ssl: false };
  const logs: { message: string; params: any }[] = [];
  let keysDir: string;
  let key: ReturnType<typeof generateCredentialKey>;
  let modelDir: string;
  let runtime: XcubeRuntime;
  let other: XcubeRuntime;
  let core: XcubeServerCore;
  let server: http.Server;
  let otherServer: http.Server;
  let cubeStore: any;
  let runtimeSettings: XcubeSettings;
  /** The model's own rollup schema in Cube Store. */
  let cs: string;

  const sql = async (text: string, database?: string) => {
    const at = new URL(DATABASE_URL!);
    if (database) {
      at.pathname = `/${database}`;
    }
    const client = new Client({ connectionString: at.toString() });
    await client.connect();
    try {
      return (await client.query(text)).rows;
    } finally {
      await client.end();
    }
  };

  const settingsOf = (): XcubeSettings => ({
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
    tokens: { ...DEFAULT_TOKENS, serviceKeys: JSON.stringify({ keys: [serviceJwk] }) },
    cubeStoreQueryTimeoutMs: CUBESTORE_TIMEOUT * 1000,
  });

  beforeAll(async () => {
    await sql(`CREATE SCHEMA ${warehouse};
      CREATE TABLE ${warehouse}.orders (id int PRIMARY KEY, customer text, amount numeric(10, 2), placed_at timestamptz);
      INSERT INTO ${warehouse}.orders SELECT n, 'c' || (n % 7), n * 1.5, timestamptz '2024-01-01' + n * interval '1 day' FROM generate_series(1, 50) n;
      CREATE TABLE ${warehouse}.audit (n int);
      CREATE SEQUENCE ${warehouse}.seq;
      CREATE FUNCTION ${warehouse}.writes() RETURNS int LANGUAGE sql VOLATILE AS $$ INSERT INTO ${warehouse}.audit VALUES (1) RETURNING 1 $$;`);
    await sql(`CREATE DATABASE ${workspaceDb}`);
    await sql('CREATE TABLE notes (id int, body text); INSERT INTO notes VALUES (1, \'from the workspace\');', workspaceDb);

    keysDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcube-credential-keys-'));
    key = generateCredentialKey();
    fs.writeFileSync(path.join(keysDir, `${key.kid}.pem`), key.pem);
    fs.writeFileSync(path.join(keysDir, `${key.kid}.check`), key.check);
    modelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcube-sql-runner-'));

    runtimeSettings = settingsOf();
    runtime = new XcubeRuntime(runtimeSettings, { logger: () => undefined });
    await runtime.start();
    const nodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const [csHost, csPort] = (CUBESTORE ?? '').split(':');
    // eslint-disable-next-line global-require
    const { CubeStoreDriver } = require('@cubejs-backend/cubestore-driver');
    const options = createConfig(runtime, { modelClaim: 'wechartModel', revisionClaim: 'wechartRevision' }, {
      apiSecret: 'sql-runner-test-secret',
      schemaPath: path.relative(process.cwd(), modelDir),
      cacheAndQueueDriver: 'memory',
      devServer: false,
      telemetry: false,
      logger: (message: string, params: any) => logs.push({ message, params }),
      ...(CUBESTORE ? {
        externalDbType: 'cubestore',
        externalDriverFactory: () => new CubeStoreDriver({ host: csHost, port: Number(csPort) }),
      } : {}),
    });
    core = new XcubeServerCore(options);
    process.env.NODE_ENV = nodeEnv;
    await runtime.attach(core);
    const app = express();
    app.use(bodyParser.json({ limit: '50mb' }));
    await core.initApp(app);
    server = app.listen(0);

    // A second instance, sharing xcube's database: its admin routes alone.
    other = new XcubeRuntime(settingsOf(), { logger: () => undefined });
    await other.start();
    const otherApp = express();
    initAdminRoutes(otherApp, '/cubejs-api', other, () => undefined);
    otherServer = otherApp.listen(0);

    // The model's own rollup schema: the only one its Cube Store runs read.
    cs = await runtime.rollupSchemaOf(model);
    if (CUBESTORE) {
      cubeStore = new CubeStoreDriver({ host: csHost, port: Number(csPort) });
      await cubeStore.query(`CREATE SCHEMA IF NOT EXISTS ${cs}`, []);
      await cubeStore.query(`CREATE TABLE ${cs}.t (a int, b text)`, []);
      await cubeStore.query(`INSERT INTO ${cs}.t (a, b) VALUES (1, 'x'), (3, 'y'), (2, 'z')`, []);
      // Another model's rollups, as Cube Store holds every model's.
      await cubeStore.query(`CREATE SCHEMA IF NOT EXISTS sqlr_other_${suffix}`, []);
      await cubeStore.query(`CREATE TABLE sqlr_other_${suffix}.secret (a int)`, []);
      await cubeStore.query(`INSERT INTO sqlr_other_${suffix}.secret (a) VALUES (42)`, []);
    }
  });

  afterAll(async () => {
    server?.close();
    otherServer?.close();
    await other?.stop();
    await runtime?.stop();
    await core?.shutdown();
    if (cubeStore) {
      await cubeStore.query(`DROP TABLE ${cs}.t`, []).catch(() => undefined);
      await cubeStore.query(`DROP TABLE sqlr_other_${suffix}.secret`, []).catch(() => undefined);
      await cubeStore.release();
    }
    fs.rmSync(modelDir, { recursive: true, force: true });
    fs.rmSync(keysDir, { recursive: true, force: true });
    await sql(`DROP DATABASE IF EXISTS ${workspaceDb} WITH (FORCE)`).catch(() => undefined);
    await sql(`DROP SCHEMA IF EXISTS ${schema} CASCADE; DROP SCHEMA IF EXISTS ${warehouse} CASCADE;`).catch(() => undefined);
  });

  const base = `/cubejs-api/v1/semantic/models/${model}`;
  const admin = (method: 'put' | 'post' | 'get' | 'delete', route: string, body?: object, at: http.Server = server) => {
    const req = request(at)[method](`${base}${route}`).set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    return body ? req.send(body) : req;
  };
  const seal = (secret: string, fields: object, driver: any = 'postgres', field = 'password') => sealSecretV1(key.jwk.x, key.kid, driver, field, fields as any, secret);
  const pgConnection = (password = decodeURIComponent(url.password), fields: object = target) => ({
    folderId: 'froot',
    driver: 'postgres',
    authMethod: 'password',
    fields: { ...fields, user: url.username },
    sealed: { password: seal(password, fields) },
  });
  const cubeStoreQuery = (text: string) => cubeStore.query(text, []);
  const run = (name: string, body: object, query = '') => admin('post', `/connections/${name}/sql${query}`, { runId: crypto.randomUUID(), ...body });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test('the model, its data source, and a second one whose password is wrong', async () => {
    await admin('put', '/connections/default', { ...pgConnection(), baseVersion: null }).expect(200);
    await admin('put', '/connections/broken', { ...pgConnection(PASSWORD_MARK), baseVersion: null }).expect(200);
    const published = await admin('put', '/snapshot', {
      baseRevision: null,
      folders: [{ id: 'froot', parentId: null }, { id: 'fsales', parentId: 'froot' }],
      items: [{
        folderId: 'froot',
        name: 'orders',
        kind: 'cube',
        yaml: `cubes:\n  - name: orders\n    sql_table: ${warehouse}.orders\n    measures:\n      - name: count\n        type: count\n`,
      }],
    });
    expect({ status: published.status, body: published.status === 201 ? null : published.body }).toEqual({ status: 201, body: null });
  });

  test('a SELECT answers its columns with the database\'s types, its rows as arrays, and its SQL redacted', async () => {
    const res = await run('default', {
      sql: `SELECT id, customer, amount, placed_at, id AS id FROM ${warehouse}.orders WHERE customer = 'c3' ORDER BY id LIMIT 2`,
    }).expect(200);
    expect(res.body).toEqual({
      columns: [
        { name: 'id', type: 'int4' }, { name: 'customer', type: 'text' }, { name: 'amount', type: 'numeric' },
        { name: 'placed_at', type: 'timestamptz' }, { name: 'id', type: 'int4' },
      ],
      rows: [[3, 'c3', '4.50', '2024-01-04T00:00:00.000', 3], [10, 'c3', '15.00', '2024-01-11T00:00:00.000', 10]],
      rowCount: 2,
      truncated: null,
      durationMs: expect.any(Number),
      statement: 'select',
      redactedSql: `SELECT id, customer, amount, placed_at, id AS id FROM ${warehouse}.orders WHERE customer = ? ORDER BY id LIMIT ?`,
    });
    const explained = await run('default', { sql: `EXPLAIN SELECT * FROM ${warehouse}.orders` }).expect(200);
    expect(explained.body).toMatchObject({ statement: 'explain', columns: [{ name: 'QUERY PLAN', type: 'text' }] });
    expect(explained.body.rows[0][0]).toMatch(/Seq Scan/);
  });

  test('rows stop at the row cap, or at the byte cap, and say which', async () => {
    const capped = await run('default', { sql: `SELECT * FROM ${warehouse}.orders ORDER BY id`, maxRows: 10 }).expect(200);
    expect(capped.body).toMatchObject({ rowCount: 10, truncated: 'rows' });
    expect(capped.body.rows.map((r: any[]) => r[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const exact = await run('default', { sql: `SELECT * FROM ${warehouse}.orders`, maxRows: 50 }).expect(200);
    expect(exact.body).toMatchObject({ rowCount: 50, truncated: null });
    const small = await run('default', { sql: `SELECT * FROM ${warehouse}.orders ORDER BY id`, maxBytes: 1024 }).expect(200);
    expect(small.body.truncated).toBe('bytes');
    expect(small.body.rowCount).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(small.body.rows))).toBeLessThan(1024);
  });

  test('read-only in layers: the check refuses what isn\'t one read; the read-only transaction what calls a write', async () => {
    const del = await run('default', { sql: `DELETE FROM ${warehouse}.orders WHERE customer = 'c1'` }).expect(400);
    expect(del.body).toMatchObject({
      code: 'not_read_only', statement: 'delete', redactedSql: `DELETE FROM ${warehouse}.orders WHERE customer = ?`,
    });
    const two = await run('default', { sql: 'SELECT 1; DROP TABLE x' }).expect(400);
    expect(two.body).toMatchObject({ code: 'several_statements' });
    const cte = await run('default', { sql: `WITH d AS (DELETE FROM ${warehouse}.orders RETURNING *) SELECT * FROM d` }).expect(400);
    expect(cte.body.code).toBe('not_read_only');
    const terminate = await run('default', { sql: 'SELECT pg_terminate_backend(pg_backend_pid())' }).expect(400);
    expect(terminate.body.error).toMatch(/pg_terminate_backend/);
    // Past the check: the database refuses the write the function makes.
    const viaFunction = await run('default', { sql: `SELECT ${warehouse}.writes()` }).expect(422);
    expect(viaFunction.body).toMatchObject({ code: 'query_failed', error: expect.stringMatching(/read-only transaction/) });
    const sequence = await run('default', { sql: `SELECT nextval('${warehouse}.seq')` }).expect(422);
    expect(sequence.body.error).toMatch(/read-only transaction/);
    expect(await sql(`SELECT count(*)::int AS n FROM ${warehouse}.audit`)).toEqual([{ n: 0 }]);
    expect(await sql(`SELECT count(*)::int AS n FROM ${warehouse}.orders`)).toEqual([{ n: 50 }]);
  });

  test('the time cap stops the statement on the database', async () => {
    const started = Date.now();
    const res = await run('default', { sql: 'SELECT pg_sleep(10)', timeoutMs: 1000 }).expect(422);
    expect(res.body).toMatchObject({ code: 'timeout', statement: 'select', redactedSql: 'SELECT pg_sleep(?)' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test('a run stopped at its time cap answers the rows read before, marked stopped', async () => {
    const res = await run('default', {
      sql: 'SELECT g, CASE WHEN g > 3 THEN pg_sleep(3)::text END AS slept FROM generate_series(1, 10) g', timeoutMs: 2000,
    }).expect(422);
    expect(res.body).toMatchObject({
      code: 'timeout',
      columns: [{ name: 'g', type: 'int4' }, { name: 'slept', type: 'text' }],
      rows: [[1, null], [2, null], [3, null]],
      rowCount: 3,
      truncated: 'stopped',
    });
    // Stopped before a row: none, but the columns the server described.
    const none = await run('default', { sql: 'SELECT pg_sleep(5)::text AS slept', timeoutMs: 1000 }).expect(422);
    expect(none.body).toMatchObject({
      code: 'timeout', columns: [{ name: 'slept', type: 'text' }], rows: [], rowCount: 0, truncated: 'stopped',
    });
  });

  test('a run is cancelled by its id, here or from another instance, and stops on the database', async () => {
    const cancelFrom = async (at: http.Server) => {
      const runId = crypto.randomUUID();
      const slow = 'SELECT g, CASE WHEN g > 2 THEN pg_sleep(20)::text END AS slept FROM generate_series(1, 5) g';
      const running = admin('post', '/connections/default/sql', { runId, sql: slow }).then((r) => r);
      for (let i = 0; i < 50 && !(await sql(`SELECT 1 FROM pg_stat_activity WHERE query = '${slow}'`)).length; i++) {
        await sleep(100);
      }
      const started = Date.now();
      const cancelled = await admin('post', '/sql/cancel', { runId }, at).expect(200);
      expect(cancelled.body).toEqual({ model, runId, found: true });
      const res = await running;
      expect(res.status).toBe(422);
      // The rows read before the cancel come back with it, from either instance.
      expect(res.body).toMatchObject({ code: 'cancelled', rows: [[1, null], [2, null]], rowCount: 2, truncated: 'stopped' });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(await sql(`SELECT 1 FROM pg_stat_activity WHERE query = '${slow}'`)).toEqual([]);
    };
    await cancelFrom(server);
    await cancelFrom(otherServer);
    expect((await admin('post', '/sql/cancel', { runId: 'no-such-run' }).expect(200)).body).toEqual({ model, runId: 'no-such-run', found: false });
  });

  test('one run per id at a time', async () => {
    const runId = crypto.randomUUID();
    const first = admin('post', '/connections/default/sql', { runId, sql: 'SELECT pg_sleep(1)' }).then((r) => r);
    await sleep(300);
    const second = await admin('post', '/connections/default/sql', { runId, sql: 'SELECT 1' }).expect(409);
    expect(second.body.code).toBe('run_in_progress');
    expect((await first).status).toBe(200);
    await admin('post', '/connections/default/sql', { runId, sql: 'SELECT 1' }).expect(200);
  });

  test('connecting fails with the password never shown; what isn\'t there is 404; bad requests 400', async () => {
    const res = await run('broken', { sql: 'SELECT 1' }).expect(502);
    expect(res.body).toMatchObject({ code: 'connect_failed', error: expect.stringMatching(/password authentication failed/) });
    expect(JSON.stringify(res.body)).not.toContain(PASSWORD_MARK);
    expect((await run('nothing', { sql: 'SELECT 1' }).expect(404)).body.code).toBe('unknown_connection');
    await request(server).post('/cubejs-api/v1/semantic/models/no-such-model/connections/default/sql')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({ runId: 'r1', sql: 'SELECT 1' })
      .expect(404);
    expect((await run('default', { sql: 'SELECT 1' }, '?overlay=bad id').expect(400)).body.code).toBe('invalid_overlay_id');
    expect((await admin('post', '/connections/default/sql', { sql: 'SELECT 1' }).expect(400)).body.code).toBe('bad_request');
    expect((await run('default', { sql: 'SELECT 1', maxRows: 1000000 }).expect(400)).body.code).toBe('bad_request');
    await request(server).post(`${base}/connections/default/sql`).send({ runId: 'r2', sql: 'SELECT 1' }).expect(401);
  });

  test('an overlay\'s own data source, addressed by the overlay and the name its previews use', async () => {
    const fields = { ...target, database: workspaceDb };
    await admin('put', '/overlays/ws-1', {
      connections: [{ ...pgConnection(undefined, fields), folderId: 'fsales', name: 'scratch' }],
    }).expect(201);
    const res = await run('scratch', { sql: 'SELECT body FROM notes' }, '?overlay=ws-1').expect(200);
    expect(res.body.rows).toEqual([['from the workspace']]);
    expect((await run('scratch', { sql: 'SELECT 1' }).expect(404)).body.code).toBe('unknown_connection');
    expect((await run('default', { sql: 'SELECT 1' }, '?overlay=ws-1').expect(404)).body.code).toBe('unknown_connection');
    expect((await run('scratch', { sql: 'SELECT 1' }, '?overlay=ws-2').expect(404)).body.code).toBe('unknown_overlay');
  });

  test('introspection browses an overlay\'s own data source with ?overlay=, never a published one of its name', async () => {
    const now = () => Math.floor(Date.now() / 1000);
    const token = (claims: object = { wechartModel: model }) => jwt.sign(
      { aud: 'xcube-admin', role: 'service', iat: now(), exp: now() + 120, ...claims },
      service.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string,
      { algorithm: 'RS256', keyid: 'svc' },
    );
    const introspect = (route: string, body?: object, bearer = token()) => {
      const req = body
        ? request(server).post(`/cubejs-api/v1/introspection/data-sources/${route}`).send(body)
        : request(server).get(`/cubejs-api/v1/introspection/data-sources/${route}`);
      return req.set('Authorization', bearer);
    };
    const schemas = await introspect('scratch/schemas?overlay=ws-1').expect(200);
    expect(schemas.body.schemas).toContainEqual({ name: 'public' });
    const tables = await introspect('scratch/tables?overlay=ws-1&schema=public').expect(200);
    expect(tables.body.tables.map((t: any) => t.name)).toEqual(['notes']);
    const columns = await introspect('scratch/columns?overlay=ws-1', { tables: [{ schema: 'public', table: 'notes' }] }).expect(200);
    expect(columns.body.tables[0].columns.map((c: any) => [c.name, c.rawType])).toEqual([['id', 'integer'], ['body', 'text']]);
    const scaffolded = await introspect('scratch/scaffold?overlay=ws-1', { tables: [{ schema: 'public', table: 'notes' }] }).expect(200);
    expect(scaffolded.body.cubes).toHaveLength(1);

    // An overlay bringing a `default` of its own, on another database: its own, never the published one.
    const fields = { ...target, database: workspaceDb };
    await admin('put', '/overlays/ws-3', { connections: [{ ...pgConnection(undefined, fields), folderId: 'froot', name: 'default' }] }).expect(201);
    const own = await introspect('default/tables?overlay=ws-3&schema=public').expect(200);
    expect(own.body.tables.map((t: any) => t.name)).toEqual(['notes']);
    const published = await introspect(`default/tables?schema=${warehouse}`).expect(200);
    expect(published.body.tables.map((t: any) => t.name)).toContain('orders');

    // Refused as the SQL route refuses.
    expect((await introspect('scratch/schemas').expect(404)).body.error).toMatch(/Unknown data source/);
    expect((await introspect('default/schemas?overlay=ws-1').expect(404)).body).toMatchObject({ code: 'unknown_connection' });
    expect((await introspect('scratch/schemas?overlay=ws-9').expect(404)).body).toMatchObject({ code: 'unknown_overlay' });
    expect((await introspect('scratch/schemas?overlay=bad%20id').expect(400)).body).toMatchObject({ code: 'invalid_overlay_id' });
    expect((await introspect('scratch/schemas?overlay=ws-1', undefined, token({}))).body).toMatchObject({ code: 'bad_request' });
  });

  describe('exports: a whole table streamed as NDJSON, through the connection\'s own credentials', () => {
    const exportOf = (body: object, encoding?: string) => {
      const req = request(server).post(`${base}/connections/default/export`)
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
        });
      if (encoding) {
        req.set('Accept-Encoding', encoding);
      }
      return req.send({ runId: crypto.randomUUID(), ...body });
    };
    const lines = (text: string) => text.trim().split('\n').map((l) => JSON.parse(l));

    test('the columns, each row as the SQL runner gives it, then the end with the row count', async () => {
      const res = await exportOf({ schema: warehouse, table: 'orders', columns: ['id', 'customer', 'amount', 'placed_at'] });
      expect({ status: res.status, body: res.status === 200 ? undefined : res.body }).toEqual({ status: 200, body: undefined });
      expect(res.headers['content-type']).toMatch(/application\/x-ndjson/);
      const [head, ...rest] = lines(res.body);
      expect(head.columns.map((c: any) => c.name)).toEqual(['id', 'customer', 'amount', 'placed_at']);
      expect(rest.at(-1)).toEqual({ end: { rows: 50, durationMs: expect.any(Number) } });
      const rows = rest.slice(0, -1);
      expect(rows).toHaveLength(50);
      // As the SQL runner gives them: Cube's Postgres driver reads a timestamptz as UTC, with no zone.
      expect(rows[0]).toEqual([1, 'c1', '1.50', '2024-01-02T00:00:00.000']);
      const ended = logs.filter((l) => l.message === 'xcube: export' && l.params?.source === `${warehouse}.orders`).at(-1);
      expect(ended?.params).toMatchObject({ outcome: 'ok', rows: 50, durationMs: expect.any(Number) });
      expect(ended?.params.error).toBeUndefined();
    });

    test('every column, gzipped where the client takes it', async () => {
      const res = await exportOf({ schema: warehouse, table: 'orders' }, 'gzip').expect(200);
      expect(res.headers['content-encoding']).toBe('gzip');
      const all = lines(res.body);
      expect(all[0].columns).toHaveLength(4);
      expect(all.at(-1).end.rows).toBe(50);
    });

    test('a big table streams in full, with no row or byte cap', async () => {
      await sql(`CREATE TABLE ${warehouse}.big AS SELECT n, repeat('x', 50) AS pad FROM generate_series(1, 300000) n`);
      const res = await exportOf({ schema: warehouse, table: 'big' }, 'gzip').expect(200);
      const all = lines(res.body);
      expect(all.at(-1).end.rows).toBe(300000);
      expect(all).toHaveLength(300002);
    });

    test('written several lines at a time or one by one, gzipped or not, the answer is the same', async () => {
      await sql(`CREATE TABLE ${warehouse}.lines AS SELECT n, 'é' || n AS name FROM generate_series(1, 20000) n`);
      const http1 = http.ServerResponse.prototype;
      const original = http1.write;
      let writes = 0;
      http1.write = function write(this: any, ...args: any[]) {
        writes += 1;
        return (original as any).apply(this, args);
      } as any;
      try {
        const answers: { body: string; writes: number }[] = [];
        for (const env of [{}, { XCUBE_EXPORT_WRITE_BYTES: '4096' }, { XCUBE_EXPORT_WRITE_BATCHING: 'false' }]) {
          Object.assign(process.env, env);
          for (const encoding of ['identity', 'gzip']) {
            writes = 0;
            const res = await exportOf({ sql: `SELECT n, name FROM ${warehouse}.lines ORDER BY n` }, encoding).expect(200);
            answers.push({ body: res.body.replace(/"durationMs":\d+/, '"durationMs":0'), writes });
          }
        }
        expect(lines(answers[0].body).at(-1)).toEqual({ end: { rows: 20000, durationMs: 0 } });
        answers.forEach((a) => expect(a.body === answers[0].body).toBe(true));
        const [batched, , small, , single] = answers.map((a) => a.writes);
        expect(batched).toBeLessThan(20);
        expect(small).toBeGreaterThan(batched);
        expect(small).toBeLessThan(200);
        expect(single).toBeGreaterThan(20000);
      } finally {
        http1.write = original;
        delete process.env.XCUBE_EXPORT_WRITE_BYTES;
        delete process.env.XCUBE_EXPORT_WRITE_BATCHING;
      }
    });

    test('an export reads a batch sized by bytes per round trip; a SQL run still reads 500', async () => {
      // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
      const Cursor = require('pg-cursor');
      const reads: number[] = [];
      const original = Cursor.prototype.read;
      Cursor.prototype.read = function read(this: any, n: number, cb: any) {
        reads.push(n);
        return original.call(this, n, cb);
      };
      try {
        await sql(`CREATE TABLE IF NOT EXISTS ${warehouse}.wide AS SELECT n, repeat('y', 200) AS pad FROM generate_series(1, 200000) n`);
        const res = await exportOf({ schema: warehouse, table: 'wide' }, 'gzip').expect(200);
        expect(lines(res.body).at(-1).end.rows).toBe(200000);
        // The first 1,000 rows, then about 16 MiB of rows (about 215 bytes each), at most 50,000.
        expect(reads[0]).toBe(1000);
        expect(Math.max(...reads)).toBe(50000);
        expect(reads.length).toBeLessThan(10);

        reads.length = 0;
        process.env.XCUBE_EXPORT_FETCH_BYTES = String(1024 * 1024);
        process.env.XCUBE_EXPORT_FETCH_ROWS = '3000';
        await exportOf({ schema: warehouse, table: 'wide' }).expect(200);
        expect(reads[0]).toBe(1000);
        expect(Math.max(...reads.slice(1))).toBe(3000);

        reads.length = 0;
        await admin('post', '/connections/default/sql', { runId: crypto.randomUUID(), sql: `SELECT n FROM ${warehouse}.wide` }).expect(200);
        expect(reads[0]).toBe(500);
      } finally {
        Cursor.prototype.read = original;
        delete process.env.XCUBE_EXPORT_FETCH_BYTES;
        delete process.env.XCUBE_EXPORT_FETCH_ROWS;
      }
    });

    test('a client that stops reading pauses the reads; once it reads on, every row comes', async () => {
      // eslint-disable-next-line global-require, @typescript-eslint/no-var-requires
      const Cursor = require('pg-cursor');
      let reads = 0;
      const original = Cursor.prototype.read;
      Cursor.prototype.read = function read(this: any, n: number, cb: any) {
        reads += 1;
        return original.call(this, n, cb);
      };
      process.env.XCUBE_EXPORT_FETCH_BYTES = String(256 * 1024);
      try {
        await sql(`CREATE TABLE IF NOT EXISTS ${warehouse}.wide AS SELECT n, repeat('y', 200) AS pad FROM generate_series(1, 200000) n`);
        const { port } = server.address() as any;
        const body = JSON.stringify({ runId: crypto.randomUUID(), schema: warehouse, table: 'wide' });
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
          const req = http.request({
            port,
            method: 'POST',
            path: `${base}/connections/default/export`,
            headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
          }, resolve);
          req.on('error', reject);
          req.end(body);
        });
        expect(response.statusCode).toBe(200);
        response.pause();
        // The socket's buffers fill, and the reads stop short of the table's 43 MB (about 165 reads of 256 KiB).
        await sleep(3000);
        const paused = reads;
        await sleep(2000);
        expect(reads).toBe(paused);
        expect(paused).toBeLessThan(120);
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        await new Promise((resolve) => { response.on('end', resolve); response.resume(); });
        const all = lines(Buffer.concat(chunks).toString('utf8'));
        expect(all.at(-1)).toEqual({ end: { rows: 200000, durationMs: expect.any(Number) } });
        expect(all).toHaveLength(200002);
      } finally {
        Cursor.prototype.read = original;
        delete process.env.XCUBE_EXPORT_FETCH_BYTES;
      }
    });

    test('a name it can\'t quote is refused; a table that isn\'t there fails as a SQL run does, before any line', async () => {
      const quoted = await exportOf({ schema: warehouse, table: 'orders"; DROP TABLE x; --' }).expect(400);
      expect(JSON.parse(quoted.body).code).toBe('invalid_export');
      const missingRun = crypto.randomUUID();
      const missing = await request(server).post(`${base}/connections/default/export`)
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
        .send({ runId: missingRun, schema: warehouse, table: 'nope' })
        .expect(422);
      expect(missing.body).toMatchObject({ code: 'query_failed' });
      // Logged as it starts and as it fails, with the database's own words at error level.
      const logged = logs.filter((l) => l.params?.runId === missingRun);
      expect(logged.map((l) => [l.message, l.params.source, l.params.outcome])).toEqual([
        ['xcube: export started', `${warehouse}.nope`, undefined],
        ['xcube: export', `${warehouse}.nope`, 'query_failed'],
      ]);
      expect(logged[1].params.error).toMatch(/does not exist/);
      await exportOf({ table: 'orders', limit: 5 }).expect(400);
    });

    test('a cancel by its run id stops it on the database, and its last line says so', async () => {
      const runId = crypto.randomUUID();
      const slow = `${warehouse}.slow`;
      await sql(`CREATE VIEW ${slow} AS SELECT n, length(pg_sleep(0.001)::text) AS z FROM generate_series(1, 100000) n`);
      const running = request(server).post(`${base}/connections/default/export`)
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
        })
        .send({ runId, schema: warehouse, table: 'slow' })
        .then((r) => r);
      await sleep(1500);
      await admin('post', '/sql/cancel', { runId }).expect(200);
      const res = await running;
      const last = lines(res.body).at(-1);
      expect(last.error).toMatchObject({ code: 'cancelled' });
    });
  });

  describe('export tickets: one export, run once by whoever holds its ticket (AC-8975)', () => {
    const collect = (req: any) => req.buffer(true).parse((res: any, done: any) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
    });
    const mint = (body: object, at: http.Server = server) => admin('post', '/connections/default/export-tickets', body, at);
    const redeem = (ticket: string | null, at: http.Server = server, encoding?: string) => {
      const req = request(at).post('/cubejs-api/v1/semantic/export-tickets/redeem');
      if (ticket !== null) {
        req.set('Authorization', `Bearer ${ticket}`);
      }
      if (encoding) {
        req.set('Accept-Encoding', encoding);
      }
      return collect(req).send();
    };
    const lines = (text: string) => text.trim().split('\n').map((l) => JSON.parse(l));
    const stored = async (runId: string) => (await sql(`SELECT * FROM ${schema}.export_tickets WHERE run_id = '${runId}'`))[0];
    const tableTicket = async (runId = crypto.randomUUID(), extra: object = {}) => (await mint({
      route: 'export', request: { runId, schema: warehouse, table: 'orders', columns: ['id', 'customer'] }, ...extra,
    }).expect(201)).body;

    test('minted for a table, it streams what the export does, on another instance, once; the store holds it sealed', async () => {
      const runId = crypto.randomUUID();
      const minted = await tableTicket(runId);
      expect(minted).toEqual({
        ticket: expect.stringMatching(/^xct_[A-Za-z0-9_-]{43}$/), expiresAt: expect.any(String), model, connection: 'default', route: 'export', runId,
      });
      const lives = Date.parse(minted.expiresAt) - Date.now();
      expect(lives).toBeGreaterThan(100 * 1000);
      expect(lives).toBeLessThanOrEqual(121 * 1000);
      const row = await stored(runId);
      expect(row).toMatchObject({ model, connection: 'default', route: 'export', claimed_at: null, spent_at: null });
      expect(row.request.toString('latin1')).not.toContain(warehouse);
      expect(row.id.toString('base64url')).not.toBe(minted.ticket.slice(4));

      const res = await redeem(minted.ticket, otherServer, 'gzip');
      expect({ status: res.status, body: res.status === 200 ? undefined : res.body }).toEqual({ status: 200, body: undefined });
      expect(res.headers['content-type']).toMatch(/application\/x-ndjson/);
      expect(res.headers['content-encoding']).toBe('gzip');
      const all = lines(res.body);
      expect(all[0].columns.map((c: any) => c.name)).toEqual(['id', 'customer']);
      expect(all[1]).toEqual([1, 'c1']);
      expect(all.at(-1)).toEqual({ end: { rows: 50, durationMs: expect.any(Number) } });

      await sleep(300);
      const spent = await stored(runId);
      expect(spent.spent_at).not.toBeNull();
      expect(spent.request).toBeNull();
      const again = await redeem(minted.ticket).expect(401);
      expect(JSON.parse(again.body)).toMatchObject({ code: 'ticket_used' });
      expect(again.headers['www-authenticate']).toMatch(/Bearer/);
    });

    test('a statement, its parameters bound, answered as its export is; its ticket logged by its ref alone', async () => {
      const runId = crypto.randomUUID();
      const minted = (await mint({
        route: 'export',
        request: {
          runId,
          sql: `SELECT id FROM ${warehouse}.orders WHERE customer IN ({{who}}) ORDER BY id`,
          parameters: { who: { type: 'text', value: ['c3', 'c5'] } },
        },
        ttlSeconds: 30,
      }).expect(201)).body;
      expect(Date.parse(minted.expiresAt) - Date.now()).toBeLessThanOrEqual(31 * 1000);
      const res = await redeem(minted.ticket).expect(200);
      const expected = await sql(`SELECT id FROM ${warehouse}.orders WHERE customer IN ('c3', 'c5') ORDER BY id`);
      expect(lines(res.body).slice(1, -1)).toEqual(expected.map((r: any) => [r.id]));
      const logged = logs.filter((l) => l.params?.runId === runId);
      expect(logged.map((l) => l.message)).toEqual(['xcube: export ticket minted', 'xcube: export started', 'xcube: export']);
      expect(logged[1].params).toMatchObject({ ticket: expect.stringMatching(/^[0-9a-f]{12}$/), route: 'export', source: 'statement' });
      expect(JSON.stringify(logged)).not.toContain(minted.ticket);
      expect(JSON.stringify(logged)).not.toContain('c5');
    });

    test('refused: no ticket, another credential, one xcube never minted, an expired one', async () => {
      expect(JSON.parse((await redeem(null).expect(401)).body)).toMatchObject({ code: 'ticket_required' });
      expect(JSON.parse((await redeem(ADMIN_TOKEN).expect(401)).body)).toMatchObject({ code: 'ticket_required' });
      expect(JSON.parse((await redeem(`xct_${crypto.randomBytes(32).toString('base64url')}`).expect(401)).body)).toMatchObject({ code: 'invalid_ticket' });
      const runId = crypto.randomUUID();
      const minted = await tableTicket(runId);
      await sql(`UPDATE ${schema}.export_tickets SET expires_at = now() - interval '1 second' WHERE run_id = '${runId}'`);
      expect(JSON.parse((await redeem(minted.ticket).expect(401)).body)).toMatchObject({ code: 'ticket_expired' });
    });

    test('a mint is checked as its export is, under the service credential, for a model xcube holds', async () => {
      const runId = crypto.randomUUID();
      expect((await mint({ route: 'export', request: { runId, table: 'orders', sql: 'SELECT 1' } }).expect(400)).body).toMatchObject({ code: 'bad_request' });
      expect((await mint({ route: 'export', request: { table: 'orders' } }).expect(400)).body).toMatchObject({ code: 'bad_request' });
      expect((await mint({ route: 'procedure', request: { runId } }).expect(400)).body).toMatchObject({ code: 'bad_request' });
      expect((await mint({ route: 'linked-run', request: { runId } }).expect(400)).body).toMatchObject({ code: 'bad_request' });
      await mint({ route: 'export', request: { runId, table: 'orders' }, ttlSeconds: 901 }).expect(400);
      await mint({ route: 'export', request: { runId, table: 'orders' }, ttlSeconds: 4 }).expect(400);
      await request(server).post(`${base}/connections/default/export-tickets`).send({ route: 'export', request: { runId, table: 'orders' } }).expect(401);
      await request(server).post('/cubejs-api/v1/semantic/models/sqlr-nope/connections/default/export-tickets')
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`).send({ route: 'export', request: { runId, table: 'orders' } }).expect(404);
    });

    test('an export that fails before its first line answers as the export does, and spends its ticket', async () => {
      const runId = crypto.randomUUID();
      const minted = (await mint({ route: 'export', request: { runId, schema: warehouse, table: 'nope' } }).expect(201)).body;
      expect(JSON.parse((await redeem(minted.ticket).expect(422)).body)).toMatchObject({ code: 'query_failed' });
      await sleep(300);
      expect(JSON.parse((await redeem(minted.ticket).expect(401)).body)).toMatchObject({ code: 'ticket_used' });
    });

    test('a busy instance answers 503 with Retry-After and gives the ticket back; it runs once the instance has room', async () => {
      const busy = new XcubeRuntime({ ...settingsOf(), maxSqlRuns: 1 }, { logger: () => undefined });
      await busy.start();
      const busyApp = express();
      initAdminRoutes(busyApp, '/cubejs-api', busy, () => undefined);
      const busyServer = busyApp.listen(0);
      try {
        const hold = collect(request(busyServer).post(`${base}/connections/default/export`).set('Authorization', `Bearer ${ADMIN_TOKEN}`))
          .send({ runId: crypto.randomUUID(), sql: 'SELECT pg_sleep(3) AS z' })
          .then((r: any) => r);
        await sleep(1000);
        const minted = await tableTicket();
        const refused = await redeem(minted.ticket, busyServer);
        expect(refused.status).toBe(503);
        expect(refused.headers['retry-after']).toBe('5');
        expect(JSON.parse(refused.body)).toMatchObject({ code: 'busy' });
        expect((await hold).status).toBe(200);
        await sleep(300);
        const ran = await redeem(minted.ticket, busyServer).expect(200);
        expect(lines(ran.body).at(-1).end.rows).toBe(50);
      } finally {
        busyServer.close();
        await busy.stop();
      }
    });

    test('two redeems at once: one runs, the other is refused', async () => {
      const minted = await tableTicket();
      const both = await Promise.all([redeem(minted.ticket), redeem(minted.ticket, otherServer)]);
      expect(both.map((r: any) => r.status).sort()).toEqual([200, 401]);
    });
  });

  describe('exports of a statement: a caller\'s SELECT, its parameters bound, lists among them (X1)', () => {
    const exportOf = (body: object, connection = 'default') => request(server).post(`${base}/connections/${connection}/export`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
      })
      .send({ runId: crypto.randomUUID(), ...body });
    const lines = (text: string) => text.trim().split('\n').map((l) => JSON.parse(l));
    const MARK = 'c3-list-value-never-logged';

    test('a scalar and a list bound: the rows the statement gives in the database, then the end', async () => {
      const statement = `SELECT id, customer, amount FROM ${warehouse}.orders WHERE amount > {{min}} AND customer IN ({{who}}) ORDER BY id`;
      const res = await exportOf({
        sql: statement,
        parameters: { min: { type: 'number', value: '10' }, who: { type: 'text', value: ['c3', 'c5', MARK] } },
      }, 'default');
      expect({ status: res.status, body: res.status === 200 ? undefined : res.body }).toEqual({ status: 200, body: undefined });
      const [head, ...rest] = lines(res.body);
      expect(head.columns.map((c: any) => c.name)).toEqual(['id', 'customer', 'amount']);
      const expected = await sql(`SELECT id, customer, amount::text AS amount FROM ${warehouse}.orders WHERE amount > 10 AND customer IN ('c3', 'c5') ORDER BY id`);
      expect(rest.slice(0, -1)).toEqual(expected.map((r: any) => [r.id, r.customer, r.amount]));
      expect(rest.at(-1)).toEqual({ end: { rows: expected.length, durationMs: expect.any(Number) } });
    });

    test('a list of 10,000 values; no rows gives the columns line and an end of 0', async () => {
      const ids = Array.from({ length: 10000 }, (_v, i) => String(i + 1));
      const res = await exportOf({ sql: `SELECT id FROM ${warehouse}.orders WHERE id IN ({{ids}})`, parameters: { ids: { type: 'number', value: ids } } }).expect(200);
      const all = lines(res.body);
      expect(all.at(-1).end.rows).toBe(50);
      const none = await exportOf({ sql: `SELECT id, customer FROM ${warehouse}.orders WHERE customer IN ({{who}})`, parameters: { who: { type: 'text', value: ['nobody'] } } })
        .expect(200);
      expect(lines(none.body)).toEqual([
        { columns: [{ name: 'id', type: expect.any(String) }, { name: 'customer', type: expect.any(String) }] },
        { end: { rows: 0, durationMs: expect.any(Number) } },
      ]);
    });

    test('refused before any line, as a SQL run is: an empty list, a list out of a parenthesis, too many values, an EXPLAIN, a write', async () => {
      const at = `SELECT id FROM ${warehouse}.orders WHERE id IN ({{ids}})`;
      const empty = await exportOf({ sql: at, parameters: { ids: { type: 'number', value: [] } } }).expect(400);
      expect(JSON.parse(empty.body)).toMatchObject({ code: 'invalid_parameters', reason: 'empty_list', statement: null });
      const outside = await exportOf({ sql: `SELECT id FROM ${warehouse}.orders WHERE id = {{ids}}`, parameters: { ids: { type: 'number', value: ['1'] } } }).expect(400);
      expect(JSON.parse(outside.body)).toMatchObject({ code: 'invalid_parameters', reason: 'list_outside_parentheses' });
      const many = await exportOf({ sql: at, parameters: { ids: { type: 'number', value: Array.from({ length: 32768 }, (_v, i) => String(i)) } } }).expect(400);
      expect(JSON.parse(many.body)).toMatchObject({ code: 'invalid_parameters', reason: 'too_many_values', error: expect.stringContaining('at most 32767') });
      const explain = await exportOf({ sql: `EXPLAIN SELECT id FROM ${warehouse}.orders` }).expect(400);
      expect(JSON.parse(explain.body)).toMatchObject({ code: 'not_select', statement: 'explain', redactedSql: expect.any(String) });
      expect(JSON.parse((await exportOf({ sql: `DELETE FROM ${warehouse}.orders` }).expect(400)).body).code).toBe('not_read_only');
      // A table and a statement at once, or a table's parameters, aren't an export.
      await exportOf({ table: 'orders', sql: 'SELECT 1' }).expect(400);
      await exportOf({ table: 'orders', parameters: {} }).expect(400);
      expect((await sql(`SELECT count(*)::int AS n FROM ${warehouse}.orders`))[0].n).toBe(50);
    });

    test('a cancel by its run id stops it on the database', async () => {
      const runId = crypto.randomUUID();
      const running = request(server).post(`${base}/connections/default/export`)
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
        })
        .send({
          runId,
          sql: 'SELECT n, length(pg_sleep(0.001)::text) AS z FROM generate_series(1, 100000) n WHERE n NOT IN ({{skip}})',
          parameters: { skip: { type: 'number', value: ['0', '-1'] } },
        })
        .then((r) => r);
      await sleep(1500);
      await admin('post', '/sql/cancel', { runId }).expect(200);
      const res = await running;
      expect(lines(res.body).at(-1).error).toMatchObject({ code: 'cancelled' });
      await sleep(500);
      const left = await sql('SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE \'%pg_sleep(0.001)%\' AND state = \'active\' AND pid <> pg_backend_pid()');
      expect(left[0].n).toBe(0);
    });

    test('a caller tells the statement form is there: a probe on no connection is 404, where an older image says 400', async () => {
      const probe = await exportOf({ sql: 'SELECT 1' }, 'xcube_probe');
      expect({ status: probe.status, code: JSON.parse(probe.body).code }).toEqual({ status: 404, code: 'unknown_connection' });
    });

    test('its values are never logged', () => {
      expect(JSON.stringify(logs)).not.toContain(MARK);
    });
  });

  test('the logs name the run and how it ended, never its SQL', () => {
    const runs = logs.filter((l) => l.message === 'xcube: SQL run');
    expect(runs.length).toBeGreaterThan(5);
    expect(runs.find((l) => l.params.outcome === 'not_read_only')?.params).toMatchObject({ model, target: 'default' });
    const text = JSON.stringify(logs);
    expect(text).not.toContain('customer = \'c3\'');
    expect(text).not.toContain('DELETE FROM');
    expect(text).not.toContain(PASSWORD_MARK);
  });

  (MYSQL ? test : test.skip)('MySQL: a read-only transaction, its own quoting, the caps, and a cancel', async () => {
    const [host, port] = MYSQL!.split(':');
    const fields = { host, port: Number(port || 3306), database: 'test', ssl: false };
    await admin('put', '/connections/mysql', {
      baseVersion: null,
      folderId: 'froot',
      driver: 'mysql',
      authMethod: 'password',
      fields: { ...fields, user: 'root' },
      sealed: { password: seal('test', fields, 'mysql') },
    }).expect(200);
    const res = await run('mysql', { sql: 'SELECT 1 AS a, \'it\\\'s\' AS b, "x" AS c UNION ALL SELECT 2, \'y\', "z"' }).expect(200);
    expect(res.body).toMatchObject({
      // A 64-bit integer as a string, as PostgreSQL's int8: no precision lost.
      columns: [{ name: 'a', type: 'LONGLONG' }, { name: 'b', type: 'VAR_STRING' }, { name: 'c', type: 'VAR_STRING' }],
      rows: [['1', 'it\'s', 'x'], ['2', 'y', 'z']],
      truncated: null,
    });
    const capped = await run('mysql', { sql: 'SELECT * FROM information_schema.columns', maxRows: 5 }).expect(200);
    expect(capped.body).toMatchObject({ rowCount: 5, truncated: 'rows' });
    const table = `sqlr_${suffix}`;
    const mysql = (await import('mysql2/promise')).default;
    const conn = await mysql.createConnection({ host, port: Number(port || 3306), user: 'root', password: 'test', database: 'test' });
    try {
      await conn.query(`CREATE TABLE ${table} (n int)`);
      await conn.query('SET GLOBAL log_bin_trust_function_creators = 1');
      await conn.query(`CREATE FUNCTION ${table}_w() RETURNS int MODIFIES SQL DATA BEGIN INSERT INTO ${table} VALUES (1); RETURN 1; END`);
      const viaFunction = await run('mysql', { sql: `SELECT ${table}_w()` }).expect(422);
      expect(viaFunction.body.error).toMatch(/READ ONLY transaction/);
      const [[{ n }]]: any = await conn.query(`SELECT COUNT(*) AS n FROM ${table}`);
      expect(Number(n)).toBe(0);
      expect((await run('mysql', { sql: `SELECT * FROM ${table} INTO OUTFILE '/tmp/x'` }).expect(400)).body.code).toBe('not_read_only');

      const runId = crypto.randomUUID();
      const running = admin('post', '/connections/mysql/sql', { runId, sql: 'SELECT SLEEP(20)' }).then((r) => r);
      await sleep(700);
      expect((await admin('post', '/sql/cancel', { runId }).expect(200)).body.found).toBe(true);
      expect((await running).body.code).toBe('cancelled');
      // MAX_EXECUTION_TIME stops a SELECT on the server (SLEEP() would only return 1).
      const started = Date.now();
      const timed = await run('mysql', {
        sql: 'SELECT COUNT(*) FROM information_schema.columns a, information_schema.columns b, information_schema.columns c',
        timeoutMs: 1000,
      }).expect(422);
      expect(timed.body.code).toBe('timeout');
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      await conn.query(`DROP FUNCTION IF EXISTS ${table}_w`).catch(() => undefined);
      await conn.query(`DROP TABLE IF EXISTS ${table}`).catch(() => undefined);
      await conn.end();
    }
  });

  (DREMIO_URL ? test : test.skip)('Dremio: rows read a page at a time to the cap; EXPLAIN PLAN', async () => {
    const at = new URL(DREMIO_URL!);
    const user = 'xcube';
    const password = 'xcube-dremio-pass1';
    await fetch(`${DREMIO_URL}/apiv2/bootstrap/firstuser`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: '_dremionull' },
      body: JSON.stringify({ userName: user, firstName: 'x', lastName: 'cube', email: 'xcube@example.com', createdAt: Date.now(), password }),
    });
    const fields = { host: at.hostname, port: Number(at.port || 9047), ssl: false };
    await admin('put', '/connections/dremio', {
      baseVersion: null,
      folderId: 'froot',
      driver: 'dremio',
      authMethod: 'password',
      fields: { ...fields, user },
      sealed: { password: seal(password, fields, 'dremio') },
    }).expect(200);
    const res = await run('dremio', { sql: 'SELECT * FROM (VALUES (1, \'a\'), (2, \'b\'), (3, \'c\')) AS t(id, name)', maxRows: 2 }).expect(200);
    expect(res.body).toMatchObject({
      columns: [{ name: 'id', type: 'INTEGER' }, { name: 'name', type: 'VARCHAR' }],
      rows: [[1, 'a'], [2, 'b']],
      truncated: 'rows',
    });
    const explained = await run('dremio', { sql: 'EXPLAIN PLAN FOR SELECT 1' }).expect(200);
    expect(explained.body.statement).toBe('explain');
    expect((await run('dremio', { sql: 'CREATE TABLE $scratch.x AS SELECT 1' }).expect(400)).body.code).toBe('not_read_only');
  });

  (CUBESTORE ? test : test.skip)('Cube Store: a SELECT capped by its own LIMIT, its order kept; its cache, queue and SHOW refused', async () => {
    const res = await admin('post', '/cubestore/sql', { runId: crypto.randomUUID(), sql: `SELECT a, b FROM ${cs}.t ORDER BY a DESC`, maxRows: 2 }).expect(200);
    expect(res.body).toMatchObject({
      columns: [{ name: 'a', type: null }, { name: 'b', type: null }],
      rows: [['3', 'y'], ['2', 'z']],
      rowCount: 2,
      truncated: 'rows',
      statement: 'select',
    });
    const all = await admin('post', '/cubestore/sql', { runId: crypto.randomUUID(), sql: `SELECT a FROM ${cs}.t ORDER BY a LIMIT 10` }).expect(200);
    expect(all.body).toMatchObject({ rows: [['1'], ['2'], ['3']], truncated: null });
    const explained = await admin('post', '/cubestore/sql', { runId: crypto.randomUUID(), sql: `EXPLAIN SELECT * FROM ${cs}.t` }).expect(200);
    expect(explained.body.statement).toBe('explain');
    for (const refused of ['SELECT * FROM system.cache', 'CACHE GET \'k\'', 'SHOW TABLES', `DROP TABLE ${cs}.t`]) {
      const answer = await admin('post', '/cubestore/sql', { runId: crypto.randomUUID(), sql: refused }).expect(400);
      expect(answer.body.code).toBe('not_read_only');
    }
    // A join on its router (here, of its catalog) is refused; one catalog table, or a join of its tables, runs.
    const catalogJoin = await admin('post', '/cubestore/sql', {
      runId: crypto.randomUUID(), sql: 'SELECT count(*) AS n FROM system.tables a CROSS JOIN system.tables b',
    }).expect(400);
    expect(catalogJoin.body).toMatchObject({ code: 'not_read_only', reason: 'cubestore_router_join' });
    await admin('post', '/cubestore/sql', { runId: crypto.randomUUID(), sql: 'SELECT table_name FROM information_schema.tables' }).expect(200);
    const tableJoin = await admin('post', '/cubestore/sql', {
      runId: crypto.randomUUID(), sql: `SELECT count(*) AS n FROM ${cs}.t a CROSS JOIN ${cs}.t b`,
    }).expect(200);
    expect(tableJoin.body.rows).toEqual([['9']]);
    expect((await cubeStore.query(`SELECT count(*) AS n FROM ${cs}.t`, []))[0].n).toBe('3');
  });

  (CUBESTORE ? test : test.skip)('Cube Store: a model\'s runs read only its own rollups; its catalog only where the deployment allows; its tables listed', async () => {
    const cubeStoreRun = (statement: string) => admin('post', '/cubestore/sql', { runId: crypto.randomUUID(), sql: statement });
    // Another model's table, read alone, joined, in a union, in a subquery, or explained: refused before it runs.
    for (const beyond of [
      `SELECT a FROM sqlr_other_${suffix}.secret`,
      `SELECT t.a FROM ${cs}.t t JOIN sqlr_other_${suffix}.secret s ON t.a = s.a`,
      `SELECT a FROM ${cs}.t UNION ALL SELECT a FROM sqlr_other_${suffix}.secret`,
      `SELECT * FROM (SELECT a FROM sqlr_other_${suffix}.secret) x`,
      `EXPLAIN SELECT a FROM sqlr_other_${suffix}.secret`,
    ]) {
      const answer = await cubeStoreRun(beyond).expect(403);
      expect(answer.body).toMatchObject({ code: 'outside_model', reason: 'cubestore_outside_model' });
      // Refused before it ran: no rows, nor any column of the other model's.
      expect(answer.body.rows).toBeUndefined();
      expect(answer.body.columns).toBeUndefined();
    }
    // Iceberg tables (Cube Store 1.8.49): a plan that reads one is written another way, its Cube Store
    // tables too, so another model's rollup beside one is refused as it is alone.
    await cubeStoreQuery(`CREATE EXTERNAL TABLE ${cs}.ice (a INT)`);
    await cubeStoreQuery(`CREATE EXTERNAL TABLE sqlr_other_${suffix}.ice (a INT)`);
    try {
      await cubeStoreQuery(`INSERT INTO ${cs}.ice VALUES (7)`);
      await cubeStoreQuery(`INSERT INTO sqlr_other_${suffix}.ice VALUES (42)`);
      for (const beyond of [
        `SELECT a FROM ${cs}.ice UNION ALL SELECT a FROM sqlr_other_${suffix}.secret`,
        `SELECT i.a FROM ${cs}.ice i WHERE i.a IN (SELECT a FROM sqlr_other_${suffix}.secret)`,
        `SELECT a FROM sqlr_other_${suffix}.ice`,
        `SELECT a FROM cubestore.sqlr_other_${suffix}.ice`,
        `SELECT * FROM sqlr_other_${suffix}."ice$snapshots"`,
        `EXPLAIN SELECT a FROM sqlr_other_${suffix}.ice`,
      ]) {
        const answer = await cubeStoreRun(beyond).expect(403);
        expect([beyond, answer.body]).toMatchObject([beyond, { code: 'outside_model', reason: 'cubestore_outside_model' }]);
        expect(answer.body.rows).toBeUndefined();
      }
      // Its own Iceberg tables, by either name.
      expect((await cubeStoreRun(`SELECT a FROM ${cs}.ice`).expect(200)).body.rows).toEqual([['7']]);
      expect((await cubeStoreRun(`SELECT a FROM cubestore.${cs}.ice`).expect(200)).body.rows).toEqual([['7']]);
    } finally {
      await cubeStoreQuery(`DROP TABLE ${cs}.ice`).catch(() => undefined);
      await cubeStoreQuery(`DROP TABLE sqlr_other_${suffix}.ice`).catch(() => undefined);
    }
    // Its own, and (by default, XCUBE_CUBESTORE_CATALOG=all) the catalog.
    expect((await cubeStoreRun(`SELECT a FROM ${cs}.t ORDER BY a LIMIT 1`).expect(200)).body.rows).toEqual([['1']]);
    await cubeStoreRun('SELECT table_name FROM information_schema.tables').expect(200);
    // With XCUBE_CUBESTORE_CATALOG=own, the catalog, which names every model's tables, is refused too.
    runtimeSettings.cubeStoreCatalog = 'own';
    try {
      for (const catalog of ['SELECT table_name FROM information_schema.tables', 'SELECT table_name FROM system.tables']) {
        expect((await cubeStoreRun(catalog).expect(403)).body).toMatchObject({ code: 'outside_model' });
      }
      expect((await cubeStoreRun(`SELECT count(*) AS n FROM ${cs}.t`).expect(200)).body.rows).toEqual([['3']]);
    } finally {
      runtimeSettings.cubeStoreCatalog = 'all';
    }
    // Its own tables, listed without the catalog of every model.
    const listed = await admin('get', '/cubestore/tables').expect(200);
    expect(listed.body).toMatchObject({ model, schema: cs });
    expect(listed.body.tables.map((t: any) => t.name)).toContain('t');
    expect(JSON.stringify(listed.body)).not.toContain('secret');
  });
  /** Runs a slow statement with a run id, and cancels it once the database is on it. */
  const cancelled = async (name: string, slow: string) => {
    const runId = crypto.randomUUID();
    const running = admin('post', `/connections/${name}/sql`, { runId, sql: slow }).then((r) => r);
    await sleep(1500);
    const started = Date.now();
    expect((await admin('post', '/sql/cancel', { runId }).expect(200)).body.found).toBe(true);
    const res = await running;
    return { code: res.body.code, ms: Date.now() - started };
  };

  (CUBESTORE && CUBESTORE_TIMEOUT <= 30 ? test : test.skip)('Cube Store runs a stopped query on: stopping until it ends, as both instances see', async () => {
    await cubeStoreQuery(`CREATE TABLE ${cs}.big (a int)`);
    await cubeStoreQuery(`INSERT INTO ${cs}.big (a) VALUES ${Array.from({ length: 4000 }, (_x, i) => `(${i})`).join(', ')}`);
    // 4000 rows: Cube Store 1.8.49 counts 2000 three ways in about 6 s, inside the timeout this needs it to
    // outlast; a fourth way runs its select worker out of memory instead.
    const slow = `SELECT count(*) AS n FROM ${cs}.big a CROSS JOIN ${cs}.big b CROSS JOIN ${cs}.big c WHERE a.a + b.a + c.a = 7`;
    const state = async (runId: string, at: http.Server = server) => (await admin('get', `/sql/runs/${runId}`, undefined, at).expect(200)).body;
    const untilEnded = async (runId: string) => {
      for (let i = 0; i < CUBESTORE_TIMEOUT * 10 + 900 && (await state(runId)).state !== 'ended'; i++) {
        await sleep(100);
      }
      return Date.now();
    };
    try {
      // At the time cap: answered at once, and stopping until Cube Store's own timeout ends it.
      const runId = crypto.randomUUID();
      const started = Date.now();
      const res = await admin('post', '/cubestore/sql', { runId, sql: slow, timeoutMs: 1000 }).expect(422);
      expect(res.body).toMatchObject({ code: 'timeout', rows: [], truncated: 'stopped', stillRunning: true });
      expect(Date.now() - started).toBeLessThan(5000);
      const endsBy = new Date(res.body.endsBy).getTime();
      expect(endsBy - started).toBeGreaterThan(CUBESTORE_TIMEOUT * 1000 - 2000);
      expect(await state(runId)).toEqual({ model, runId, state: 'stopping', endsBy: res.body.endsBy });
      expect(await state(runId, otherServer)).toEqual({ model, runId, state: 'stopping', endsBy: res.body.endsBy });
      await admin('post', '/cubestore/sql', { runId, sql: 'SELECT 1' }).expect(409);
      const ended = await untilEnded(runId);
      expect(ended).toBeLessThan(endsBy + 6000);
      expect(ended - started).toBeGreaterThan(CUBESTORE_TIMEOUT * 1000 - 2000);
      expect(await state(runId, otherServer)).toEqual({ model, runId, state: 'ended' });

      // Cancelled: the same.
      const cancelId = crypto.randomUUID();
      const running = admin('post', '/cubestore/sql', { runId: cancelId, sql: slow }).then((r) => r);
      await sleep(1000);
      expect((await admin('post', '/sql/cancel', { runId: cancelId }, otherServer).expect(200)).body.found).toBe(true);
      const answer = await running;
      expect(answer.status).toBe(422);
      expect(answer.body).toMatchObject({ code: 'cancelled', stillRunning: true });
      expect((await state(cancelId)).state).toBe('stopping');
      await untilEnded(cancelId);
      // A join its router would run (VALUES alone): nothing would stop it, so it is refused before it runs.
      const routerId = crypto.randomUUID();
      const letters = 'abcdefgh'.split('');
      const routed = `WITH t(x) AS (VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10)) SELECT sum(${letters.map((l) => `${l}.x`).join(' + ')}) AS n FROM ${letters.map((l) => `t ${l}`).join(', ')}`;
      const routerStarted = Date.now();
      const refused = await admin('post', '/cubestore/sql', { runId: routerId, sql: routed, timeoutMs: 1000 }).expect(400);
      expect(refused.body).toMatchObject({ code: 'not_read_only', reason: 'cubestore_router_join', statement: 'select', error: expect.stringMatching(/router/) });
      expect(Date.now() - routerStarted).toBeLessThan(2000);
      expect(await state(routerId)).toEqual({ model, runId: routerId, state: 'ended' });
      // A run that answers is ended at once.
      const quick = crypto.randomUUID();
      await admin('post', '/cubestore/sql', { runId: quick, sql: 'SELECT 1 AS n' }).expect(200);
      expect(await state(quick)).toEqual({ model, runId: quick, state: 'ended' });
    } finally {
      await cubeStoreQuery(`DROP TABLE ${cs}.big`).catch(() => undefined);
    }
  });

  (MSSQL ? test : test.skip)('SQL Server: a batch stays one statement; the caps, the time cap and a cancel', async () => {
    const [host, port] = MSSQL!.split(':');
    const fields = { host, port: Number(port || 1433), database: 'master', encrypt: false, trustServerCertificate: true };
    await admin('put', '/connections/mssql', {
      baseVersion: null,
      folderId: 'froot',
      driver: 'mssql',
      authMethod: 'sql-login',
      fields: { ...fields, user: 'sa' },
      sealed: { password: seal('Xcube-test-Pass1', fields, 'mssql') },
    }).expect(200);
    const res = await run('mssql', { sql: 'SELECT TOP 2 CAST(1 AS int) AS a, N\'x\' AS b FROM sys.objects UNION ALL SELECT 2, N\'y\'' }).expect(200);
    // Cube's SQL Server driver gives every number as a string.
    expect(res.body).toMatchObject({ columns: [{ name: 'a', type: 'int' }, { name: 'b', type: 'nvarchar' }], rows: [['1', 'x'], ['1', 'x'], ['2', 'y']] });
    const capped = await run('mssql', { sql: 'SELECT name FROM sys.all_objects', maxRows: 5 }).expect(200);
    expect(capped.body).toMatchObject({ rowCount: 5, truncated: 'rows' });
    expect((await run('mssql', { sql: 'SELECT 1 SELECT 2' }).expect(400)).body.code).toBe('several_statements');
    expect((await run('mssql', { sql: 'SELECT 1 AS a INTO #t' }).expect(400)).body.code).toBe('not_read_only');
    expect((await run('mssql', { sql: 'SELECT 1 EXEC sp_who' }).expect(400)).body.code).toBe('not_read_only');
    const heavy = 'SELECT COUNT_BIG(*) FROM sys.all_objects a CROSS JOIN sys.all_objects b CROSS JOIN sys.all_objects c WHERE CAST(a.object_id AS bigint) + b.object_id + c.object_id = 7';
    const started = Date.now();
    expect((await run('mssql', { sql: heavy, timeoutMs: 1000 }).expect(422)).body.code).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(6000);
    const stop = await cancelled('mssql', heavy);
    expect(stop.code).toBe('cancelled');
    expect(stop.ms).toBeLessThan(5000);
  });

  (MSSQL ? test : test.skip)('SQL Server: an export of a table in another database, by its catalog', async () => {
    const [host, port] = MSSQL!.split(':');
    const fields = { host, port: Number(port || 1433), database: 'master', encrypt: false, trustServerCertificate: true };
    await admin('put', '/connections/mssqlcat', {
      baseVersion: null,
      folderId: 'froot',
      driver: 'mssql',
      authMethod: 'sql-login',
      fields: { ...fields, user: 'sa' },
      sealed: { password: seal('Xcube-test-Pass1', fields, 'mssql') },
    }).expect(200);
    const other = `xc_export_${crypto.randomUUID().slice(0, 8)}`;
    // eslint-disable-next-line global-require
    const mssql = require('mssql');
    const pool = await new mssql.ConnectionPool({
      server: host, port: Number(port || 1433), user: 'sa', password: 'Xcube-test-Pass1', database: 'master', options: { encrypt: false, trustServerCertificate: true },
    }).connect();
    const exported = (body: object) => request(server).post(`${base}/connections/mssqlcat/export`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
      })
      .send({ runId: crypto.randomUUID(), ...body });
    try {
      await pool.request().batch(`CREATE DATABASE [${other}]`);
      await pool.request().batch(`USE [${other}]; CREATE TABLE dbo.WaferStatus_Snap (lot nvarchar(8), n int); INSERT INTO dbo.WaferStatus_Snap VALUES (N'L1', 1), (N'L2', 2);`);
      // Connected to master: the catalog names the table's own database.
      const res = await exported({ catalog: other, schema: 'dbo', table: 'WaferStatus_Snap' });
      expect({ status: res.status, body: res.status === 200 ? undefined : res.body }).toEqual({ status: 200, body: undefined });
      const lines = res.body.trim().split('\n').map((l: string) => JSON.parse(l));
      expect(lines[0]).toEqual({ columns: [{ name: 'lot', type: 'nvarchar' }, { name: 'n', type: 'int' }] });
      expect(lines.slice(1, -1)).toEqual([['L1', '1'], ['L2', '2']]);
      expect(lines.at(-1)).toEqual({ end: expect.objectContaining({ rows: 2 }) });
      // Without it, the two-part name reads master, as before; and a catalog needs its schema.
      const without = await exported({ schema: 'dbo', table: 'WaferStatus_Snap' });
      expect(without.body).toMatch(/Invalid object name 'dbo\.WaferStatus_Snap'/);
      const bare = await exported({ catalog: other, table: 'WaferStatus_Snap' });
      expect({ status: bare.status, code: JSON.parse(bare.body).code }).toEqual({ status: 400, code: 'invalid_export' });
    } finally {
      await pool.request().batch(`IF DB_ID(N'${other}') IS NOT NULL BEGIN ALTER DATABASE [${other}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${other}]; END`)
        .catch(() => undefined);
      await pool.close();
    }
  });

  (ORACLE ? test : test.skip)('Oracle: a read-only transaction; the caps, the time cap and a cancel', async () => {
    const [host, port] = ORACLE!.split(':');
    const fields = { host, port: Number(port || 1521), database: 'FREEPDB1' };
    await admin('put', '/connections/oracle', {
      baseVersion: null,
      folderId: 'froot',
      driver: 'oracle',
      authMethod: 'password',
      fields: { ...fields, user: 'xcube' },
      sealed: { password: seal('xcube_test_pass1', fields, 'oracle') },
    }).expect(200);
    const res = await run('oracle', { sql: 'SELECT 1 AS a, \'x\' AS b FROM dual;' }).expect(200);
    expect(res.body).toMatchObject({ columns: [{ name: 'A', type: 'NUMBER' }, { name: 'B', type: 'CHAR' }], rows: [[1, 'x']] });
    const capped = await run('oracle', { sql: 'SELECT level FROM dual CONNECT BY level <= 100', maxRows: 5 }).expect(200);
    expect(capped.body).toMatchObject({ rowCount: 5, truncated: 'rows' });
    expect((await run('oracle', { sql: 'EXPLAIN PLAN FOR SELECT 1 FROM dual' }).expect(400)).body.code).toBe('not_read_only');
    expect((await run('oracle', { sql: 'SELECT DBMS_PIPE.RECEIVE_MESSAGE(\'a\', 10) FROM dual' }).expect(400)).body.code).toBe('not_read_only');

    // eslint-disable-next-line global-require
    const oracledb = require('oracledb');
    const conn = await oracledb.getConnection({ user: 'xcube', password: 'xcube_test_pass1', connectString: `${host}:${port}/FREEPDB1` });
    const table = `SQLR_${suffix}`.toUpperCase();
    try {
      await conn.execute(`CREATE TABLE ${table} (n NUMBER)`);
      await conn.execute(`CREATE OR REPLACE FUNCTION ${table}_W RETURN NUMBER IS BEGIN INSERT INTO ${table} VALUES (1); RETURN 1; END;`);
      await conn.execute(`CREATE OR REPLACE FUNCTION ${table}_A RETURN NUMBER IS PRAGMA AUTONOMOUS_TRANSACTION; BEGIN INSERT INTO ${table} VALUES (2); COMMIT; RETURN 1; END;`);
      const viaFunction = await run('oracle', { sql: `SELECT ${table}_W FROM dual` }).expect(422);
      expect(viaFunction.body.code).toBe('query_failed');
      // An autonomous transaction is its own: the read-only one doesn't hold it. Only a SELECT-only login does.
      await run('oracle', { sql: `SELECT ${table}_A FROM dual` }).expect(200);
      const { rows } = await conn.execute(`SELECT n FROM ${table}`, [], { outFormat: oracledb.OUT_FORMAT_ARRAY });
      expect(rows).toEqual([[2]]);
    } finally {
      await conn.execute(`DROP FUNCTION ${table}_W`).catch(() => undefined);
      await conn.execute(`DROP FUNCTION ${table}_A`).catch(() => undefined);
      await conn.execute(`DROP TABLE ${table}`).catch(() => undefined);
      await conn.close();
    }
    const heavy = 'SELECT COUNT(*) FROM all_objects a, all_objects b, all_objects c';
    const started = Date.now();
    expect((await run('oracle', { sql: heavy, timeoutMs: 1000 }).expect(422)).body.code).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(6000);
    const stop = await cancelled('oracle', heavy);
    expect(stop.code).toBe('cancelled');
    expect(stop.ms).toBeLessThan(5000);
  });

  describe('bound parameters: an injection string bound as Text comes back as data, the statement unchanged', () => {
    const INJECTION = '\'; DROP TABLE x; --';
    const parameters = {
      t: { type: 'text', value: INJECTION },
      n: { type: 'number', value: '41.5' },
      d: { type: 'date', value: '2026-02-28' },
      b: { type: 'boolean', value: true },
    };
    // `hits` compares against the value: one row, 0, had it ended the statement there'd be none, or an error.
    const bound = async (name: string, statement: string) => {
      const res = await run(name, { sql: statement, parameters });
      expect({ status: res.status, error: res.body.error }).toEqual({ status: 200, error: undefined });
      expect(JSON.stringify(res.body.redactedSql)).not.toContain('DROP');
      return res.body;
    };

    test('PostgreSQL', async () => {
      const count = async () => (await run('default', { sql: `SELECT count(*) FROM ${warehouse}.orders` }).expect(200)).body.rows;
      const before = await count();
      const body = await bound('default', `SELECT {{t}} AS v, {{n}} + 1 AS n, {{d}} AS d, {{b}} AS b,
        (SELECT count(*) FROM ${warehouse}.orders WHERE customer = {{t}}) AS hits`);
      expect(body.rows).toEqual([[INJECTION, '42.5', expect.stringMatching(/^2026-02-28/), true, '0']]);
      expect(body.redactedSql).toContain('$1::text');
      // The table read is as it was.
      expect(await count()).toEqual(before);
      const refused = await run('default', { sql: 'SELECT {{t}}, {{u}}', parameters: { t: parameters.t } }).expect(400);
      expect(refused.body).toMatchObject({ code: 'invalid_parameters', reason: 'missing_value', error: '{{u}} has no value' });
      const written = await run('default', { sql: 'SELECT $1, {{t}}', parameters: { t: parameters.t } }).expect(400);
      expect(written.body).toMatchObject({ code: 'invalid_parameters', reason: 'placeholder_written' });
      expect((await run('default', { sql: 'SELECT {{t}}', parameters: { 'not-a-name': parameters.t } }).expect(400)).body.code).toBe('bad_request');
    });

    test('PostgreSQL: a Text value compared reads as the literal Spotfire writes, a date against a date (D55); ::text elsewhere', async () => {
      const runs = `(VALUES ('a', TIMESTAMP '2023-05-01 10:00'), ('b', TIMESTAMP '2026-12-29 23:00'), ('c', TIMESTAMP '2026-12-30 12:29:09'),
        ('d', TIMESTAMP '2026-12-31 08:00')) AS p1(name, "run_start_timestamp")`;
      const rows = async (statement: string, given: Record<string, unknown>) => {
        const res = await run('default', { sql: statement, parameters: given });
        expect({ status: res.status, error: res.body.error }).toEqual({ status: 200, error: undefined });
        return res.body.rows;
      };
      const startdatetime = { type: 'text', value: '12/30/2026 12:29:06 AM' };
      // As ::text, PostgreSQL refused date >= text, and Redshift compared them as strings: every run since 2023 passed.
      expect(await rows(`SELECT name FROM ${runs} WHERE date(p1."run_start_timestamp") >= {{startdatetime}} ORDER BY name`, { startdatetime }))
        .toEqual([['c'], ['d']]);
      expect(await rows(`SELECT name FROM ${runs} WHERE p1.run_start_timestamp BETWEEN {{startdatetime}} AND {{end}} ORDER BY name`, {
        startdatetime, end: { type: 'text', value: '12/31/2026' },
      })).toEqual([['c']]);
      // Text against text as before; and where nothing types it, text.
      const who = { type: 'text', value: 'c' };
      expect(await rows(`SELECT name, {{who}} AS v, upper({{who}}) FROM ${runs} WHERE ({{who}} IS NULL OR name = {{who}}) AND name IN ({{who}}, 'd')`, { who }))
        .toEqual([['c', 'c', 'C']]);
    });

    (MYSQL ? test : test.skip)('MySQL, through a prepared statement, its rows still streamed as arrays', async () => {
      const body = await bound('mysql', `SELECT {{t}} AS v, {{n}} + 1 AS n, {{d}} AS d, {{b}} AS b,
        (SELECT count(*) FROM (SELECT 'a' AS name UNION ALL SELECT 'b') AS v WHERE name = {{t}}) AS hits`);
      // A bound Boolean is 1, a LONGLONG, and big numbers come as strings.
      expect(body.rows).toEqual([[INJECTION, '42.5', expect.stringMatching(/^2026-02-28/), '1', '0']]);
      // Streamed to the cap, as `query` streams.
      const capped = await run('mysql', {
        sql: 'SELECT n FROM (SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3) AS t WHERE n > {{n}} - 41.5 ORDER BY n',
        parameters: { n: parameters.n },
        maxRows: 1,
      }).expect(200);
      expect(capped.body).toMatchObject({ rows: [['1']], truncated: 'rows' });
    });

    (MSSQL ? test : test.skip)('SQL Server', async () => {
      const body = await bound('mssql', `SELECT {{t}} AS v, {{n}} + 1 AS n, {{d}} AS d, {{b}} AS b,
        (SELECT count(*) FROM (VALUES ('a'), ('b')) AS v(name) WHERE name = {{t}}) AS hits`);
      // Its driver answers a DECIMAL, and the count, as strings.
      expect(body.rows).toEqual([[INJECTION, '42.5', expect.stringMatching(/^2026-02-28/), true, '0']]);
    });

    (ORACLE ? test : test.skip)('Oracle, a Boolean included (23ai)', async () => {
      const body = await bound('oracle', `SELECT {{t}} AS v, {{n}} + 1 AS n, {{d}} AS d, {{b}} AS b,
        (SELECT count(*) FROM (SELECT 'a' AS name FROM dual UNION ALL SELECT 'b' FROM dual) WHERE name = {{t}}) AS hits FROM dual`);
      expect(body.rows).toEqual([[INJECTION, 42.5, expect.stringMatching(/^2026-02-2[78]/), true, 0]]);
    });

    // R12: a date and time is a wall-clock time, read as UTC against an instant (each run's session is UTC); a list on /sql.
    const timed = { at: { type: 'datetime', value: '2026-03-08T02:30:00.5' }, ids: { type: 'number', value: ['1', '3'] } };
    const timedRows = async (name: string, statement: string) => {
      const res = await run(name, { sql: statement, parameters: timed });
      expect({ status: res.status, error: res.body.error }).toEqual({ status: 200, error: undefined });
      return res.body.rows.map((row: unknown[]) => row.map(String));
    };

    test('PostgreSQL: a date and time, as a zoneless timestamp and against an instant in UTC; a list in IN (…)', async () => {
      expect(await timedRows('default', `SELECT {{at}} = TIMESTAMP '2026-03-08 02:30:00.5' AS wall,
        {{at}} = TIMESTAMPTZ '2026-03-08 02:30:00.5+00' AS utc, current_setting('TimeZone') AS zone,
        (SELECT count(*) FROM (VALUES (1), (2), (3)) AS v(n) WHERE n IN ({{ids}})) AS listed`)).toEqual([['true', 'true', 'UTC', '2']]);
    });

    (MYSQL ? test : test.skip)('MySQL: a date and time, and a list', async () => {
      expect(await timedRows('mysql', `SELECT {{at}} = TIMESTAMP('2026-03-08 02:30:00.5') AS wall, @@session.time_zone AS zone,
        (SELECT count(*) FROM (SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3) AS v WHERE n IN ({{ids}})) AS listed`)).toEqual([['1', '+00:00', '2']]);
    });

    (MSSQL ? test : test.skip)('SQL Server: a date and time, and a list', async () => {
      expect(await timedRows('mssql', `SELECT CASE WHEN {{at}} = CAST('2026-03-08T02:30:00.5' AS DATETIME2(6)) THEN 1 ELSE 0 END AS wall,
        (SELECT count(*) FROM (VALUES (1), (2), (3)) AS v(n) WHERE n IN ({{ids}})) AS listed`)).toEqual([['1', '2']]);
    });

    (ORACLE ? test : test.skip)('Oracle: a date and time, its session in UTC, and a list', async () => {
      expect(await timedRows('oracle', `SELECT CASE WHEN {{at}} = TIMESTAMP '2026-03-08 02:30:00.5' THEN 1 ELSE 0 END AS wall, SESSIONTIMEZONE AS zone,
        (SELECT count(*) FROM (SELECT 1 AS n FROM dual UNION ALL SELECT 2 FROM dual UNION ALL SELECT 3 FROM dual) WHERE n IN ({{ids}})) AS listed
        FROM dual`)).toEqual([['1', 'UTC', '2']]);
    });

    (DREMIO_URL ? test : test.skip)('Dremio takes no bound values', async () => {
      const refused = await run('dremio', { sql: 'SELECT {{t}}', parameters: { t: parameters.t } }).expect(400);
      expect(refused.body).toMatchObject({ code: 'parameters_unsupported', reason: 'dremio', error: 'Dremio takes no bound values: run the statement without parameters' });
    });

    (CUBESTORE ? test : test.skip)('Cube Store takes no bound values', async () => {
      const refused = await admin('post', '/cubestore/sql', { runId: crypto.randomUUID(), sql: 'SELECT {{t}}', parameters: { t: parameters.t } }).expect(400);
      expect(refused.body).toMatchObject({ code: 'parameters_unsupported', reason: 'cubestore' });
    });
  });
});
