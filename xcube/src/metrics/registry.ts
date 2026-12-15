/**
 * xcube's Prometheus metrics (wechart's X1–X8): one registry, served as
 * `GET /metrics` on a port of its own (`XCUBE_METRICS_PORT`, off when unset),
 * never on Cube's API port, without auth: the port is for the cluster's
 * scraper alone. Node's own process metrics (CPU, memory, heap, GC,
 * event-loop lag) come with it, prefixed `xcube_`.
 *
 * Standards: seconds and bytes; `LATENCY_BUCKETS` for requests and
 * queries, `LONG_BUCKETS` for builds; an `outcome` label is one of
 * `OUTCOMES`. Labels never carry query text, SQL or a security context.
 */
import http from 'http';
import client from 'prom-client';

export const registry = new client.Registry();

/** Requests, queries, compiles: 5 ms to 5 min. */
export const LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300];

/** Pre-aggregation builds and refresh runs: 1 s to 6 h. */
export const LONG_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 10800, 21600];

export const OUTCOMES = ['ok', 'refused', 'error', 'timeout', 'cancelled'] as const;

export type Outcome = typeof OUTCOMES[number];

const counters = new Map<string, client.Counter<string>>();
const histograms = new Map<string, client.Histogram<string>>();
const gauges = new Map<string, client.Gauge<string>>();

/** A counter of the registry, made once by its name. */
export function counter(name: string, help: string, labelNames: string[] = []): client.Counter<string> {
  let made = counters.get(name);
  if (!made) {
    made = new client.Counter({ name, help, labelNames, registers: [registry] });
    counters.set(name, made);
  }
  return made;
}

export function histogram(name: string, help: string, labelNames: string[] = [], buckets: number[] = LATENCY_BUCKETS): client.Histogram<string> {
  let made = histograms.get(name);
  if (!made) {
    made = new client.Histogram({
      name, help, labelNames, buckets, registers: [registry],
    });
    histograms.set(name, made);
  }
  return made;
}

/** A gauge; `collect`, when given, sets it at each scrape. */
export function gauge(
  name: string,
  help: string,
  labelNames: string[] = [],
  collect?: (this: client.Gauge<string>) => void | Promise<void>,
): client.Gauge<string> {
  let made = gauges.get(name);
  if (!made) {
    made = new client.Gauge({
      name, help, labelNames, registers: [registry], ...(collect ? { collect } : {}),
    });
    gauges.set(name, made);
  }
  return made;
}

/** Times `fn`, then counts it and observes its duration under its outcome (`outcomeOf` its error, else `ok`). */
export async function timed<T>(
  count: client.Counter<string>,
  duration: client.Histogram<string>,
  labels: Record<string, string>,
  fn: () => Promise<T>,
  outcomeOf: (e: unknown) => Outcome = () => 'error',
): Promise<T> {
  const started = process.hrtime.bigint();
  let outcome: Outcome = 'ok';
  try {
    return await fn();
  } catch (e) {
    outcome = outcomeOf(e);
    throw e;
  } finally {
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    count.inc({ ...labels, outcome });
    duration.observe({ ...labels, outcome }, seconds);
  }
}

/** Whether this process is Cube's refresh worker, or an API instance. */
export const roleOf = (env: NodeJS.ProcessEnv = process.env): 'refresh_worker' | 'api' => (
  (env.CUBEJS_REFRESH_WORKER ?? '').toLowerCase() === 'true' ? 'refresh_worker' : 'api'
);

/** The metrics port, or `null` when metrics are off. */
export function metricsPortOf(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.XCUBE_METRICS_PORT;
  if (raw === undefined || raw === '') {
    return null;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`XCUBE_METRICS_PORT must be a port from 1 to 65535, not ${JSON.stringify(raw)}`);
  }
  const api = Number(env.PORT || 4000);
  if (port === api) {
    throw new Error(`XCUBE_METRICS_PORT must not be Cube's API port (${api})`);
  }
  return port;
}

let defaults = false;

/**
 * Node's own metrics and `xcube_build_info{version,commit,cube_version,role}`:
 * once per process.
 */
export function registerProcessMetrics(info: { version: string; commit: string; cubeVersion: string; role: string }) {
  if (defaults) {
    return;
  }
  defaults = true;
  client.collectDefaultMetrics({ register: registry, prefix: 'xcube_' });
  gauge('xcube_build_info', 'The xcube build this process runs: always 1', ['version', 'commit', 'cube_version', 'role'])
    .set({
      version: info.version, commit: info.commit, cube_version: info.cubeVersion, role: info.role,
    }, 1);
}

/**
 * Serves `GET /metrics` (and nothing else) on `port`: the registry in
 * Prometheus' text format. A failing collector answers 500, never takes
 * the process down.
 */
export function startMetricsServer(port: number, host = '0.0.0.0'): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || (req.url ?? '').split('?')[0] !== '/metrics') {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found: GET /metrics\n');
      return;
    }
    registry.metrics().then((text) => {
      res.writeHead(200, { 'Content-Type': registry.contentType }).end(text);
    }, (e) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' }).end(`Metrics failed: ${String(e?.message ?? e)}\n`);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
