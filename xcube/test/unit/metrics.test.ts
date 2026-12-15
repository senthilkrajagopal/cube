import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import request from 'supertest';

import {
  CUBE_EVENTS, modelLabel, observeCubeEvents, outcomeOfError, queueModelOf, queueOf,
} from '../../src/metrics/cube-events';
import { httpMetrics } from '../../src/metrics/http';
import {
  metricsPortOf, registry, roleOf, startMetricsServer,
} from '../../src/metrics/registry';
import { CompileLane, Priority } from '../../src/runtime/lane';
import { SqlRunError } from '../../src/sql/runner';
import { sqlRunOutcome } from '../../src/sql/runs';

/** A metric's value for these labels, as the registry holds it now. */
async function valueOf(name: string, labels: Record<string, string> = {}): Promise<number | undefined> {
  const metric = registry.getSingleMetric(name);
  if (!metric) {
    return undefined;
  }
  const { values } = await metric.get();
  return values.find((v) => Object.entries(labels).every(([k, want]) => String(v.labels[k]) === want))?.value;
}

/** The text of every file under a directory, `.js` only. */
function codeUnder(dir: string): string {
  let text = '';
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      text += codeUnder(full);
    } else if (entry.name.endsWith('.js')) {
      text += fs.readFileSync(full, 'utf8');
    }
  }
  return text;
}

describe('Cube\'s event names the metrics read', () => {
  test('each is in the installed Cube\'s code, quoted as Cube logs it: a rename fails here, not silently', () => {
    const root = path.dirname(require.resolve('@cubejs-backend/query-orchestrator/package.json'));
    const gateway = path.dirname(require.resolve('@cubejs-backend/api-gateway/package.json'));
    const code = codeUnder(path.join(root, 'dist')) + codeUnder(path.join(gateway, 'dist'));
    for (const name of Object.values(CUBE_EVENTS)) {
      expect({ name, found: code.includes(`'${name}'`) }).toEqual({ name, found: true });
    }
  });

  test('the fields read off them are still logged with them', () => {
    const root = path.dirname(require.resolve('@cubejs-backend/query-orchestrator/package.json'));
    const queue = fs.readFileSync(path.join(root, 'dist/src/orchestrator/QueryQueue.js'), 'utf8');
    for (const field of ['queuePrefix', 'queueSize', 'timeInQueue', 'duration']) {
      expect(queue).toContain(field);
    }
    const gateway = fs.readFileSync(require.resolve('@cubejs-backend/api-gateway/dist/src/gateway.js'), 'utf8');
    expect(gateway).toContain('queriesWithPreAggregations');
    const cache = fs.readFileSync(path.join(root, 'dist/src/orchestrator/QueryCache.js'), 'utf8');
    expect(cache).toMatch(/primaryQuery/);
    // The queues' prefixes, as queueOf reads them: Cube's template literals, as text.
    /* eslint-disable no-template-curly-in-string */
    expect(cache).toContain('SQL_QUERY_${this.cachePrefix}_${dataSource}');
    expect(cache).toContain('SQL_QUERY_EXT_${this.cachePrefix}');
    expect(fs.readFileSync(path.join(root, 'dist/src/orchestrator/PreAggregations.js'), 'utf8')).toContain('SQL_PRE_AGGREGATIONS_${this.redisPrefix}_${dataSource}');
    /* eslint-enable no-template-curly-in-string */
  });
});

describe('a queue, a model and an outcome, as labels', () => {
  const kinds = new Map([['default', 'postgres'], ['sf_mssql_db', 'mssql'], ['db', 'oracle']]);

  test('a queue\'s kind and data source, the longest known name its prefix ends with', () => {
    expect(queueOf('SQL_QUERY_STANDALONE_tenant-a_0123456789ab_sf_mssql_db', kinds)).toEqual({ queueKind: 'query', datasource: 'sf_mssql_db', kind: 'mssql' });
    expect(queueOf('SQL_PRE_AGGREGATIONS_STANDALONE_tenant-a_default', kinds)).toEqual({ queueKind: 'pre_aggregation', datasource: 'default', kind: 'postgres' });
    expect(queueOf('SQL_PRE_AGGREGATIONS_CACHE_STANDALONE_x_db', kinds)).toEqual({ queueKind: 'pre_aggregation', datasource: 'db', kind: 'oracle' });
    expect(queueOf('SQL_QUERY_EXT_STANDALONE', kinds)).toEqual({ queueKind: 'other', datasource: 'cubestore', kind: 'cubestore' });
    expect(queueOf('SQL_QUERY_STANDALONE_x_elsewhere', kinds)).toEqual({ queueKind: 'query', datasource: 'unknown', kind: 'unknown' });
    expect(queueOf(undefined, kinds).queueKind).toBe('other');
  });

  test('a model: one followed, else none or other (bounded)', () => {
    expect(queueModelOf('SQL_QUERY_STANDALONE_enterprise_0123456789ab_default', ['enterprise', 'svwo'])).toBe('enterprise');
    expect(queueModelOf('SQL_QUERY_STANDALONE_enterprise-g2_O_ws_3_default', ['enterprise', 'enterprise-g2'])).toBe('enterprise-g2');
    expect(queueModelOf('SQL_QUERY_STANDALONE_default', ['enterprise'])).toBe('none');
    expect(modelLabel('svwo', ['enterprise', 'svwo'])).toBe('svwo');
    expect(modelLabel('someone-elses', ['enterprise'])).toBe('other');
    expect(modelLabel(undefined, ['enterprise'])).toBe('none');
  });

  test('outcomes: a timeout and a cancel by their words; a SQL run\'s by its code', () => {
    expect(outcomeOfError(new Error('Query timeout after 60 s'))).toBe('timeout');
    expect(outcomeOfError('Query was cancelled')).toBe('cancelled');
    expect(outcomeOfError(new Error('relation does not exist'))).toBe('error');
    expect(sqlRunOutcome(new SqlRunError('not_read_only', 'x'))).toBe('refused');
    expect(sqlRunOutcome(new SqlRunError('outside_model', 'x'))).toBe('refused');
    expect(sqlRunOutcome(new SqlRunError('timeout', 'x'))).toBe('timeout');
    expect(sqlRunOutcome(new SqlRunError('cancelled', 'x'))).toBe('cancelled');
    expect(sqlRunOutcome(new SqlRunError('query_failed', 'x'))).toBe('error');
    expect(sqlRunOutcome(new Error('x'))).toBe('error');
  });
});

describe('Cube\'s events as metrics', () => {
  const kinds = () => new Map([['default', 'postgres']]);
  const models = { models: () => ['tenant'], ofContext: (c: any) => c?.wechartModel };

  test('a queued query: its wait, its run and outcome, the queue\'s size and those running; every event logged on', async () => {
    const logged: string[] = [];
    const log = observeCubeEvents((m) => logged.push(m), kinds, models);
    const prefix = 'SQL_QUERY_STANDALONE_tenant_0123456789ab_default';
    log('Added to queue', { queuePrefix: prefix, queueSize: 3 });
    log('Performing query', { queuePrefix: prefix, queueSize: 2, timeInQueue: 1500 });
    expect(await valueOf('xcube_queue_active', { model: 'tenant', queue_kind: 'query', datasource: 'default' })).toBe(1);
    expect(await valueOf('xcube_queue_size', { model: 'tenant', queue_kind: 'query', datasource: 'default' })).toBe(2);
    log('Performing query completed', { queuePrefix: prefix, duration: 250 });
    log('Error while querying', { queuePrefix: prefix, duration: 10, error: 'Query timeout' });
    expect(await valueOf('xcube_queue_active', { model: 'tenant', queue_kind: 'query', datasource: 'default' })).toBe(0);
    expect(await valueOf('xcube_queries_total', {
      model: 'tenant', datasource: 'default', datasource_kind: 'postgres', queue_kind: 'query', outcome: 'ok',
    })).toBe(1);
    expect(await valueOf('xcube_queries_total', { model: 'tenant', queue_kind: 'query', outcome: 'timeout' })).toBe(1);
    // A rollup build: counted as a build too, in LONG buckets.
    log('Performing query completed', { queuePrefix: 'SQL_PRE_AGGREGATIONS_STANDALONE_tenant_default', duration: 90000 });
    expect(await valueOf('xcube_pre_aggregation_builds_total', { model: 'tenant', outcome: 'ok' })).toBe(1);
    expect(logged).toEqual(['Added to queue', 'Performing query', 'Performing query completed', 'Error while querying', 'Performing query completed']);
    expect(await registry.metrics()).toMatch(/xcube_queue_wait_seconds_bucket\{le="2.5",model="tenant",queue_kind="query"\} 1/);
  });

  test('where a load\'s data came from: a rollup, the cache, or the source', async () => {
    const log = observeCubeEvents(() => undefined, kinds, models);
    const context = { wechartModel: 'tenant' };
    log('Load Request Success', { requestId: 'r1', queriesWithPreAggregations: 1, securityContext: context });
    log('Using cache for', { requestId: 'r2', primaryQuery: true });
    log('Load Request Success', { requestId: 'r2', queriesWithPreAggregations: 0, securityContext: context });
    log('Missing cache for', { requestId: 'r3', primaryQuery: true });
    log('Load Request Success', { requestId: 'r3', queriesWithPreAggregations: 0, securityContext: context });
    // A miss, then the result it cached found by a later step of the same request: from the source.
    log('Missing cache for', { requestId: 'r5', primaryQuery: true });
    log('Using cache for', { requestId: 'r5', primaryQuery: true });
    log('Load Request Success', { requestId: 'r5', queriesWithPreAggregations: 0, securityContext: context });
    // A refresh key's lookup isn't the request's query.
    log('Using cache for', { requestId: 'r4', primaryQuery: false });
    log('Load Request Success', { requestId: 'r4', queriesWithPreAggregations: 0, securityContext: context });
    log('Continue wait', { securityContext: context });
    expect(await valueOf('xcube_load_results_total', { model: 'tenant', served_from: 'pre_aggregation' })).toBe(1);
    expect(await valueOf('xcube_load_results_total', { model: 'tenant', served_from: 'cache' })).toBe(1);
    expect(await valueOf('xcube_load_results_total', { model: 'tenant', served_from: 'source' })).toBe(3);
    expect(await valueOf('xcube_continue_wait_total', { model: 'tenant' })).toBe(1);
  });

  test('a failing metric never fails the logging', () => {
    const logged: string[] = [];
    const log = observeCubeEvents((m) => logged.push(m), () => { throw new Error('no kinds'); });
    log('Performing query completed', { queuePrefix: 'SQL_QUERY_X_default', duration: 1 });
    expect(logged).toEqual(['Performing query completed']);
  });
});

describe('compiles, HTTP requests, and the endpoint', () => {
  test('a compile counted by kind and outcome; a refused check as refused', async () => {
    const lane = new CompileLane({ maxWaiting: 10, maxWaitMs: 60000 });
    await lane.run(Priority.Activate, async () => undefined, 'm1');
    await lane.run(Priority.DryRun, async () => ({ valid: false }), 'm1');
    await expect(lane.run(Priority.Import, async () => { throw new Error('boom'); }, 'm1')).rejects.toThrow('boom');
    expect(await valueOf('xcube_model_compiles_total', { model: 'm1', kind: 'activate', outcome: 'ok' })).toBe(1);
    expect(await valueOf('xcube_model_compiles_total', { model: 'm1', kind: 'check', outcome: 'refused' })).toBe(1);
    expect(await valueOf('xcube_model_compiles_total', { model: 'm1', kind: 'import', outcome: 'error' })).toBe(1);
  });

  test('HTTP: by route template, never the URL; the model from the path or the token', async () => {
    const app = express();
    app.use(httpMetrics({ models: () => ['tenant'], ofRequest: (req) => req.securityContext?.wechartModel }));
    app.get('/cubejs-api/v1/semantic/models/:model/connections/:name/sql', (_req, res) => { res.status(200).end(); });
    app.get('/cubejs-api/v1/load', (req: any, res) => {
      req.securityContext = { wechartModel: 'tenant' };
      res.status(400).end();
    });
    await request(app).get('/cubejs-api/v1/semantic/models/tenant/connections/default/sql').expect(200);
    await request(app).get('/cubejs-api/v1/load').expect(400);
    await request(app).get('/nowhere').expect(404);
    expect(await valueOf('xcube_http_requests_total', {
      model: 'tenant', route: '/cubejs-api/v1/semantic/models/:model/connections/:name/sql', method: 'GET', status_class: '2xx',
    })).toBe(1);
    expect(await valueOf('xcube_http_requests_total', { model: 'tenant', route: '/cubejs-api/v1/load', status_class: '4xx' })).toBe(1);
    expect(await valueOf('xcube_http_requests_total', { model: 'none', route: 'unmatched', status_class: '4xx' })).toBe(1);
    expect(await valueOf('xcube_http_requests_in_flight')).toBe(0);
  });

  test('GET /metrics on its own port, in Prometheus\' text format; nothing else there', async () => {
    const server = await startMetricsServer(0, '127.0.0.1');
    try {
      const { port } = server.address() as { port: number };
      const get = (p: string) => new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: p }, (res) => {
          let body = '';
          res.on('data', (c) => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), body }));
        }).on('error', reject);
      });
      const metrics = await get('/metrics');
      expect(metrics.status).toBe(200);
      expect(metrics.type).toMatch(/^text\/plain; version=0.0.4/);
      expect(metrics.body).toContain('# TYPE xcube_http_requests_total counter');
      expect((await get('/')).status).toBe(404);
    } finally {
      server.close();
    }
  });

  test('the port and the role from the environment', () => {
    expect(metricsPortOf({})).toBeNull();
    expect(metricsPortOf({ XCUBE_METRICS_PORT: '9464' })).toBe(9464);
    expect(() => metricsPortOf({ XCUBE_METRICS_PORT: '4000' })).toThrow(/Cube's API port/);
    expect(() => metricsPortOf({ XCUBE_METRICS_PORT: 'x' })).toThrow(/1 to 65535/);
    expect(roleOf({ CUBEJS_REFRESH_WORKER: 'true' })).toBe('refresh_worker');
    expect(roleOf({})).toBe('api');
  });
});
