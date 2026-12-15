/**
 * Metrics from Cube's own logger events (wechart's X3, X4, X6): Cube Core
 * exposes no metrics, but its query queues, query cache and API gateway log
 * each step with the numbers xcube needs. Every event name used here is in
 * `CUBE_EVENTS`, which a test finds in the installed Cube's code, so an
 * upgrade that renames one fails there rather than here, silently.
 *
 * A queue names itself by a prefix: `SQL_QUERY_<orchestrator>_<data
 * source>` (a query on its data source), `SQL_QUERY_EXT_<orchestrator>`
 * (Cube Store, for rollups), `SQL_PRE_AGGREGATIONS_[CACHE_]<orchestrator>_
 * <data source>` (a rollup build). Its data source is read off the end of
 * the prefix by the names the models hold, so a label is a name, never text
 * of a query.
 */
import {
  counter, gauge, histogram, LONG_BUCKETS, type Outcome,
} from './registry';

/** Cube's event names this reads, as Cube 1.8.40 logs them. */
export const CUBE_EVENTS = {
  addedToQueue: 'Added to queue',
  performing: 'Performing query',
  completed: 'Performing query completed',
  failed: 'Error while querying',
  continueWait: 'Continue wait',
  loadSuccess: 'Load Request Success',
  cacheHit: 'Using cache for',
  cacheMiss: 'Missing cache for',
} as const;

export type QueueKind = 'query' | 'pre_aggregation' | 'other';

/** What a data source is: its name, as Cube names it in a queue, and its driver's type. */
export type DataSourceKinds = () => ReadonlyMap<string, string>;

/**
 * Where an event's model comes from: the models this process follows (a
 * Spotfire instance each, under multi-tenancy), and a context's model.
 */
export interface ModelsOf {
  models: () => Iterable<string>;
  ofContext: (securityContext: unknown) => string | undefined;
}

/** A model as a label: one this process follows, `none` for no model, `other` for any else (bounded). */
export function modelLabel(model: unknown, followed: Iterable<string>): string {
  if (typeof model !== 'string' || !model) {
    return 'none';
  }
  for (const known of followed) {
    if (known === model) {
      return model;
    }
  }
  return 'other';
}

/**
 * A queue's model, from its orchestrator id (`<base>_<model>[_<epoch>]`,
 * an overlay's `<base>_<model>_O_…`): the longest followed model it names.
 */
export function queueModelOf(prefix: unknown, models: Iterable<string>): string {
  const text = typeof prefix === 'string' ? prefix : '';
  let best = '';
  for (const model of models) {
    if (model.length > best.length && (text.includes(`_${model}_`) || text.endsWith(`_${model}`))) {
      best = model;
    }
  }
  return best || 'none';
}

/** A queue's kind and data source, from its prefix. */
export function queueOf(prefix: unknown, kinds: ReadonlyMap<string, string>): { queueKind: QueueKind; datasource: string; kind: string } {
  const text = typeof prefix === 'string' ? prefix : '';
  if (text.startsWith('SQL_QUERY_EXT_')) {
    return { queueKind: 'other', datasource: 'cubestore', kind: 'cubestore' };
  }
  let queueKind: QueueKind = 'other';
  if (text.startsWith('SQL_PRE_AGGREGATIONS_')) {
    queueKind = 'pre_aggregation';
  } else if (text.startsWith('SQL_QUERY_')) {
    queueKind = 'query';
  }
  // The longest known name the prefix ends with: names hold underscores, as orchestrator ids do.
  let best = '';
  for (const name of kinds.keys()) {
    if (name.length > best.length && text.endsWith(`_${name}`)) {
      best = name;
    }
  }
  if (!best) {
    return { queueKind, datasource: 'unknown', kind: 'unknown' };
  }
  return { queueKind, datasource: best, kind: kinds.get(best) ?? 'unknown' };
}

const seconds = (ms: unknown) => (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms / 1000 : null);

/** An error's outcome, as Cube words a timeout or a cancel. */
export function outcomeOfError(error: unknown): Outcome {
  const text = String((error as any)?.message ?? error ?? '');
  if (/timeout|timed out/i.test(text)) {
    return 'timeout';
  }
  if (/cancel/i.test(text)) {
    return 'cancelled';
  }
  return 'error';
}

/**
 * Wraps Cube's logger: each event it knows is counted, and every event goes
 * on to `logger` as it came. A metric that fails never fails the logging.
 */
export function observeCubeEvents(
  logger: (message: string, params?: any) => void,
  kinds: DataSourceKinds,
  models: ModelsOf = { models: () => [], ofContext: () => undefined },
): (message: string, params?: any) => void {
  const queries = counter('xcube_queries_total', 'Queries Cube ran through its queues, by model, data source, queue and outcome', ['model', 'datasource', 'datasource_kind', 'queue_kind', 'outcome']);
  const queryDuration = histogram('xcube_query_duration_seconds', 'How long a queued query ran on its data source', ['model', 'datasource_kind', 'queue_kind', 'outcome']);
  const queueWait = histogram('xcube_queue_wait_seconds', 'How long a query waited in Cube\'s queue before it ran', ['model', 'queue_kind']);
  const queueSize = gauge('xcube_queue_size', 'Queries in a queue, as Cube last reported it', ['model', 'queue_kind', 'datasource']);
  const queueActive = gauge('xcube_queue_active', 'Queries of a queue running on this process', ['model', 'queue_kind', 'datasource']);
  const continueWait = counter('xcube_continue_wait_total', 'Requests answered "Continue wait": their query still ran', ['model']);
  const loads = counter('xcube_load_results_total', 'Load requests answered, by where their data came from', ['model', 'served_from']);
  const cacheLookups = counter('xcube_query_cache_lookups_total', 'Lookups of a request\'s query in Cube\'s result cache', ['result']);
  const builds = counter('xcube_pre_aggregation_builds_total', 'Pre-aggregation build queries run on this process', ['model', 'outcome']);
  const buildDuration = histogram('xcube_pre_aggregation_build_duration_seconds', 'How long a pre-aggregation build query ran', ['model', 'outcome'], LONG_BUCKETS);
  const queueModel = (params: any) => queueModelOf(params?.queuePrefix, models.models());
  const contextModel = (params: any) => modelLabel(models.ofContext(params?.securityContext), models.models());

  // Queries running per queue and data source: counted here, never below zero.
  const running = new Map<string, number>();
  const setActive = (model: string, queueKind: QueueKind, datasource: string, delta: number) => {
    const key = `${model}\u0000${queueKind}\u0000${datasource}`;
    const now = Math.max(0, (running.get(key) ?? 0) + delta);
    running.set(key, now);
    queueActive.set({ model, queue_kind: queueKind, datasource }, now);
  };

  // Requests whose main query was found in the cache, and those whose main query missed it, until
  // their load is answered (bounded). A miss wins: Cube runs the query, caches its result, and a later
  // step of the same request (a Continue wait's retry) then finds it there.
  const cached = new Set<string>();
  const missed = new Set<string>();
  const remember = (set: Set<string>, requestId: unknown) => {
    if (typeof requestId === 'string') {
      set.add(requestId);
      if (set.size > 10000) {
        set.delete(set.values().next().value!);
      }
    }
  };

  const finished = (params: any, outcome: Outcome) => {
    const { queueKind, datasource, kind } = queueOf(params?.queuePrefix, kinds());
    const model = queueModel(params);
    queries.inc({
      model, datasource, datasource_kind: kind, queue_kind: queueKind, outcome,
    });
    const ran = seconds(params?.duration);
    if (ran !== null) {
      queryDuration.observe({
        model, datasource_kind: kind, queue_kind: queueKind, outcome,
      }, ran);
    }
    setActive(model, queueKind, datasource, -1);
    if (queueKind === 'pre_aggregation') {
      builds.inc({ model, outcome });
      if (ran !== null) {
        buildDuration.observe({ model, outcome }, ran);
      }
    }
  };

  const observe = (message: string, params: any) => {
    switch (message) {
      case CUBE_EVENTS.addedToQueue: {
        const { queueKind, datasource } = queueOf(params?.queuePrefix, kinds());
        if (typeof params?.queueSize === 'number') {
          queueSize.set({ model: queueModel(params), queue_kind: queueKind, datasource }, params.queueSize);
        }
        break;
      }
      case CUBE_EVENTS.performing: {
        const { queueKind, datasource } = queueOf(params?.queuePrefix, kinds());
        const model = queueModel(params);
        setActive(model, queueKind, datasource, 1);
        if (typeof params?.queueSize === 'number') {
          queueSize.set({ model, queue_kind: queueKind, datasource }, params.queueSize);
        }
        const waited = seconds(params?.timeInQueue);
        if (waited !== null) {
          queueWait.observe({ model, queue_kind: queueKind }, waited);
        }
        break;
      }
      case CUBE_EVENTS.completed:
        finished(params, 'ok');
        break;
      case CUBE_EVENTS.failed:
        finished(params, outcomeOfError(params?.error));
        break;
      case CUBE_EVENTS.continueWait:
        continueWait.inc({ model: contextModel(params) });
        break;
      case CUBE_EVENTS.cacheHit:
        if (params?.primaryQuery) {
          cacheLookups.inc({ result: 'hit' });
          remember(cached, params?.requestId);
        }
        break;
      case CUBE_EVENTS.cacheMiss:
        if (params?.primaryQuery) {
          cacheLookups.inc({ result: 'miss' });
          remember(missed, params?.requestId);
        }
        break;
      case CUBE_EVENTS.loadSuccess: {
        let servedFrom = 'source';
        if (Number(params?.queriesWithPreAggregations) > 0) {
          servedFrom = 'pre_aggregation';
        } else if (typeof params?.requestId === 'string' && cached.has(params.requestId) && !missed.has(params.requestId)) {
          servedFrom = 'cache';
        }
        if (typeof params?.requestId === 'string') {
          cached.delete(params.requestId);
          missed.delete(params.requestId);
        }
        loads.inc({ model: contextModel(params), served_from: servedFrom });
        break;
      }
      default:
        break;
    }
  };

  return (message: string, params?: any) => {
    try {
      observe(message, params);
    } catch {
      // A metric never fails the logging.
    }
    logger(message, params);
  };
}
