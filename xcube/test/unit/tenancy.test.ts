import crypto from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { adminAuth } from '../../src/admin/auth';
import { CompileLane, Priority } from '../../src/runtime/lane';
import { DEFAULT_TOKENS, settingsFromEnv } from '../../src/runtime/settings';
import { TokenVerifier } from '../../src/security/verifier';
import { cubeStoreScanRefusal, joinsOnRouter, RowCollector } from '../../src/sql/runner';
import { SqlRuns, type SqlTarget } from '../../src/sql/runs';

const pair = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwkOf = (key: crypto.KeyObject, kid: string) => ({ ...key.export({ format: 'jwk' }), kid });
const now = () => Math.floor(Date.now() / 1000);
const sign = (key: crypto.KeyObject, kid: string, payload: Record<string, unknown>) => jwt.sign(
  payload,
  key.export({ format: 'pem', type: 'pkcs8' }) as string,
  { algorithm: 'RS256', keyid: kid },
);

describe('a model\'s Cube Store runs: what their plan may read', () => {
  // Plans as Cube Store 1.8.21, 1.8.40 and 1.8.49 answer EXPLAIN.
  const own = { schema: 'prod_pre_aggregations_a_0123456789ab', catalog: true };
  const scan = (name: string) => `Scan ${name}, source: CubeTable(index: default:1:[1]), fields: *`;

  test('its own tables, in a join, a union or a subquery, pass', () => {
    expect(cubeStoreScanRefusal(`ClusterSend, indices: [[1]]\n  ${scan(`${own.schema}.t`)}`, own)).toBeNull();
    expect(cubeStoreScanRefusal(`ClusterSend\n  Union\n    ${scan(`${own.schema}.t`)}\n    ${scan(`${own.schema}.u`)}`, own)).toBeNull();
  });

  test('another model\'s table, anywhere in the plan, is refused; so is a name written another way', () => {
    const joined = `ClusterSend\n  Projection\n    Join on: [a.n = b.n]\n      SubqueryAlias\n        ${scan(`${own.schema}.t`)}\n      SubqueryAlias\n        ${scan('prod_pre_aggregations_b_ba9876543210.t')}`;
    expect(cubeStoreScanRefusal(joined, own)).toMatch(/prod_pre_aggregations_b_ba9876543210\.t isn't this model's/);
    // A schema whose name starts as the model's, but isn't it.
    expect(cubeStoreScanRefusal(scan(`${own.schema}x.t`), own)).not.toBeNull();
    expect(cubeStoreScanRefusal(scan(`"${own.schema}".t`), own)).not.toBeNull();
  });

  test('the catalog, which names every model\'s tables, only where the deployment allows it', () => {
    const catalog = 'Scan information_schema.tables, source: InfoSchemaTableProvider(table: Tables), fields: *';
    const system = 'Scan system.tables, source: InfoSchemaTableProvider(table: SystemTables), fields: *';
    expect(cubeStoreScanRefusal(catalog, own)).toBeNull();
    expect(cubeStoreScanRefusal(system, own)).toBeNull();
    expect(cubeStoreScanRefusal(catalog, { ...own, catalog: false })).toMatch(/XCUBE_CUBESTORE_CATALOG=own/);
    expect(cubeStoreScanRefusal(system, { ...own, catalog: false })).toMatch(/GET …\/cubestore\/tables/);
  });

  // As Cube Store 1.8.49 answers EXPLAIN for a query that reads an Iceberg table: every table,
  // its own Cube Store tables too, as `TableScan: <name>`; an external table under `cubestore.`.
  const tableScan = (name: string) => `TableScan: ${name} projection=[a]`;
  const other = 'prod_pre_aggregations_b_ba9876543210';

  test('a plan that reads an Iceberg table: its own tables pass, external ones and through a view too', () => {
    expect(cubeStoreScanRefusal(tableScan(`cubestore.${own.schema}.ext`), own)).toBeNull();
    expect(cubeStoreScanRefusal(tableScan(`cubestore.${own.schema}.ext$snapshots`), own)).toBeNull();
    expect(cubeStoreScanRefusal(`Union\n  ${tableScan(`${own.schema}.t`)}\n  ${tableScan(`cubestore.${own.schema}.ext`)}`, own)).toBeNull();
    expect(cubeStoreScanRefusal(`SubqueryAlias: cubestore.${own.schema}.v\n  Projection: a\n    ${tableScan(`cubestore.${own.schema}.ext`)}`, own)).toBeNull();
  });

  test('a plan that reads an Iceberg table: another model\'s tables, another catalog\'s, and a step it can\'t read are refused', () => {
    // Another model's rollup, in a union with an Iceberg table that makes the plan read so.
    const union = `Union\n  ${tableScan(`cubestore.${own.schema}.ext`)}\n  ${tableScan(`${other}.t`)}`;
    expect(cubeStoreScanRefusal(union, own)).toMatch(new RegExp(`${other}\\.t isn't this model's`));
    expect(cubeStoreScanRefusal(tableScan(`cubestore.${other}.orders`), own)).toMatch(/isn't this model's/);
    expect(cubeStoreScanRefusal(tableScan(`cubestore.${other}.orders$files`), own)).toMatch(/isn't this model's/);
    // A view in its own schema reads what its query reads.
    expect(cubeStoreScanRefusal(`SubqueryAlias: cubestore.${own.schema}.v\n  ${tableScan(`cubestore.${other}.orders`)}`, own)).not.toBeNull();
    // Another catalog's table, even one whose namespace has the model's name.
    expect(cubeStoreScanRefusal(tableScan(`lake.${own.schema}.orders`), own)).toMatch(/isn't this model's/);
    expect(cubeStoreScanRefusal(tableScan(`cubestore.${own.schema}x.t`), own)).not.toBeNull();
    // A step that reads, but names no table as these do.
    expect(cubeStoreScanRefusal(`Projection: a\n  IcebergScan lake.s.t`, own)).toMatch(/can't tell the table of \(IcebergScan\)/);
    expect(cubeStoreScanRefusal(`TableScan: \n`, own)).not.toBeNull();
    expect(cubeStoreScanRefusal(tableScan('information_schema.tables'), { ...own, catalog: false })).toMatch(/XCUBE_CUBESTORE_CATALOG=own/);
  });

  test('a join, as a plan that reads an Iceberg table writes it, runs on the router', () => {
    for (const join of ['Inner Join: a.id = b.id', 'LeftSemi Join: a.id = b.id', 'Cross Join:']) {
      expect(joinsOnRouter(`Projection: a\n  ${join}\n    ${tableScan('s.a')}\n    ${tableScan('s.b')}`)).toBe(true);
    }
    expect(joinsOnRouter(`ClusterSend, indices: [[1]]\n  Join on: [a.n = b.n]\n    Scan s.a\n    Scan s.b`)).toBe(false);
  });
});

describe('the compile lane: models take turns within a priority', () => {
  test('a model\'s many compiles never hold another model\'s behind all of them', async () => {
    const lane = new CompileLane({ maxWaiting: 100, maxWaitMs: 60000 });
    const order: string[] = [];
    let open!: () => void;
    const first = new Promise<void>((resolve) => {
      open = resolve;
    });
    const task = (name: string, wait?: Promise<void>) => async () => {
      order.push(name);
      await wait;
    };
    const all = [
      lane.run(Priority.Import, task('a1', first), 'a'),
      lane.run(Priority.Import, task('a2'), 'a'),
      lane.run(Priority.Import, task('a3'), 'a'),
      lane.run(Priority.Import, task('a4'), 'a'),
      lane.run(Priority.Import, task('b1'), 'b'),
      lane.run(Priority.Import, task('b2'), 'b'),
      lane.run(Priority.Activate, task('c-activate'), 'c'),
    ];
    open();
    await Promise.all(all);
    // The highest priority first; then a and b in turn, each model's own in arrival order.
    expect(order).toEqual(['a1', 'c-activate', 'b1', 'a2', 'b2', 'a3', 'a4']);
  });

  test('without models, arrival order within a priority, as before', async () => {
    const lane = new CompileLane({ maxWaiting: 10, maxWaitMs: 60000 });
    const order: string[] = [];
    let open!: () => void;
    const first = new Promise<void>((resolve) => {
      open = resolve;
    });
    const all = ['x', 'y', 'z'].map((name, i) => lane.run(Priority.Import, async () => {
      order.push(name);
      if (i === 0) {
        await first;
      }
    }));
    open();
    await Promise.all(all);
    expect(order).toEqual(['x', 'y', 'z']);
  });
});

describe('XCUBE_PER_MODEL_CREDENTIALS: no credential serves every model', () => {
  const service = pair();
  const ADMIN = 'admin-token-0123456789abcdef-per-model';
  const verifierOf = (perModelCredentials: boolean) => {
    const verifier = new TokenVerifier(
      { ...DEFAULT_TOKENS, serviceKeys: JSON.stringify({ keys: [jwkOf(service.publicKey, 'svc')] }), perModelCredentials },
      { modelClaim: () => 'wechartModel', revisionClaim: () => 'wechartRevision', missingKid: async () => undefined },
    );
    verifier.loadServiceKeys();
    return verifier;
  };
  const token = (model?: string) => sign(service.privateKey, 'svc', {
    aud: 'xcube-admin', role: 'service', iat: now(), exp: now() + 300, ...(model ? { wechartModel: model } : {}),
  });
  const appOf = (perModelCredentials: boolean) => {
    const app = express();
    const auth = adminAuth([ADMIN], verifierOf(perModelCredentials));
    app.get('/models/:model/keys', auth, (_req, res) => res.json({ ok: true }));
    app.get('/credential-keys', auth, (_req, res) => res.json({ ok: true }));
    return app;
  };
  const get = (app: express.Express, url: string, bearer: string) => request(app).get(url).set('Authorization', `Bearer ${bearer}`);

  test('off (the default): an admin token, and a service token naming no model, serve every model', async () => {
    const app = appOf(false);
    await get(app, '/models/a/keys', ADMIN).expect(200);
    await get(app, '/models/a/keys', token()).expect(200);
    await get(app, '/models/a/keys', token('a')).expect(200);
    await get(app, '/models/b/keys', token('a')).expect(403);
  });

  test('on: a model\'s routes take only a service token naming it; the routes of no model take any credential', async () => {
    const app = appOf(true);
    expect((await get(app, '/models/a/keys', ADMIN).expect(403)).body.code).toBe('model_credential_required');
    expect((await get(app, '/models/a/keys', token()).expect(403)).body.code).toBe('model_credential_required');
    await get(app, '/models/a/keys', token('a')).expect(200);
    expect((await get(app, '/models/b/keys', token('a')).expect(403)).body.code).toBe('forbidden');
    await get(app, '/credential-keys', ADMIN).expect(200);
    await get(app, '/credential-keys', token()).expect(200);
    await get(app, '/credential-keys', 'not-a-token-of-any-kind-0123456789').expect(401);
  });

  test('on: Cube\'s API (jobs, introspection) refuses a service token naming no model', async () => {
    await expect(verifierOf(true).verify(token())).rejects.toThrow(/must name its model in wechartModel/);
    await expect(verifierOf(true).verify(token('a'))).resolves.toMatchObject({ role: 'service', securityContext: { wechartModel: 'a' } });
    await expect(verifierOf(false).verify(token())).resolves.toMatchObject({ role: 'service' });
  });
});

describe('the settings', () => {
  const env = { XCUBE_DATABASE_URL: 'postgres://x@localhost/x' };

  test('XCUBE_CUBESTORE_CATALOG: all by default, or own', () => {
    expect(settingsFromEnv(env)?.cubeStoreCatalog).toBe('all');
    expect(settingsFromEnv({ ...env, XCUBE_CUBESTORE_CATALOG: 'own' })?.cubeStoreCatalog).toBe('own');
    expect(() => settingsFromEnv({ ...env, XCUBE_CUBESTORE_CATALOG: 'some' })).toThrow(/all or own/);
  });

  test('XCUBE_PER_MODEL_CREDENTIALS needs the service credential; XCUBE_EXCLUSIVE_KIDS is off by default', () => {
    expect(settingsFromEnv(env)?.tokens).toMatchObject({ perModelCredentials: false, exclusiveKids: false });
    expect(() => settingsFromEnv({ ...env, XCUBE_PER_MODEL_CREDENTIALS: 'true' })).toThrow(/needs the service credential/);
    expect(settingsFromEnv({ ...env, XCUBE_PER_MODEL_CREDENTIALS: 'true', XCUBE_SERVICE_KEYS: '{"keys":[]}', XCUBE_EXCLUSIVE_KIDS: 'true' })?.tokens)
      .toMatchObject({ perModelCredentials: true, exclusiveKids: true });
    expect(() => settingsFromEnv({ ...env, XCUBE_EXCLUSIVE_KIDS: 'yes' })).toThrow(/true or false/);
  });
});

describe('SQL runs: a run id is one per model', () => {
  test('two models\' runs of the same id run at once on one instance, and each is cancelled alone', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const target: SqlTarget = {
      dialect: 'cubestore',
      label: 'cubestore',
      build: async () => ({
        secrets: [],
        driver: {
          query: async (sql: string) => {
            if (/^EXPLAIN /.test(sql)) {
              return [{ 'logical plan': 'ClusterSend, indices: [[1]]\n  Scan s.t' }];
            }
            await held;
            return [{ a: '1' }];
          },
          release: () => undefined,
        },
      }),
    };
    const runs = new SqlRuns('here', () => null, () => undefined);
    const asked = {
      sql: 'SELECT a FROM s.t', runId: 'same', maxRows: 10, timeoutMs: 30000, maxBytes: 1024 * 1024,
    };
    const a = runs.run('a', target, asked, new RowCollector(10, 1024 * 1024));
    const b = runs.run('b', target, asked, new RowCollector(10, 1024 * 1024));
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs.stateHere('a', 'same')).toEqual({ state: 'running' });
    expect(runs.stateHere('b', 'same')).toEqual({ state: 'running' });
    expect(await runs.cancel('a', 'same')).toEqual({ found: true });
    release();
    await expect(a).rejects.toMatchObject({ code: 'cancelled' });
    await expect(b).resolves.toMatchObject({ rows: [['1']] });
  });
});
