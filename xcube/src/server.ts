import type http from 'http';
import { CubejsServer, ServerContainer } from '@cubejs-backend/server';
import {
  CubejsServerCore,
  OrchestratorApi,
  type OrchestratorApiOptions,
} from '@cubejs-backend/server-core';
import type { ApiGatewayOptions } from '@cubejs-backend/api-gateway';
import { getEnv } from '@cubejs-backend/shared';
import type { DriverFactoryByDataSource } from '@cubejs-backend/query-orchestrator';
// Only a type in the package's index: the class is needed to read its protected cache.
import { OrchestratorStorage } from '@cubejs-backend/server-core/dist/src/core/OrchestratorStorage';

import { stoppableExternal, stoppableSource } from './builds/stop';
import { CatalogQueues } from './catalog/queue';
import { modelLabel } from './metrics/cube-events';
import { counter, gauge, type Outcome } from './metrics/registry';
import { Connections } from './connections/connections';
import { EngineDriver } from './connections/engine';
import { globalRuntime, runtimeOf } from './config';
import { XcubeApiGateway } from './gateway';
import { DataSourceIntrospection } from './introspection';
import { FolderGateCompilerApi } from './security/gate';
import { installKeylessJoins } from './model/joins';
import { installPreAggregationMeta } from './model/meta';
import type { ServingCore, XcubeRuntime } from './runtime/runtime';
import { markedDataSources, MAX_OVERLAY_ORCHESTRATORS } from './overlays/connections';

// Plain JavaScript, which Cube's transpiler workers load as it is.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { installExactExtends }: { installExactExtends: () => void } = require('./model/exact-extends');

// Before any model compiles: every compile builds its join graph and validator from Cube's exports,
// and transpiles in workers that load the transpiler `exact-extends.js` patches.
installKeylessJoins();
installPreAggregationMeta();
installExactExtends();

/**
 * Drops an entry of Cube's orchestrator cache, from a subclass so the compiler
 * checks the protected `storage` against Cube's declarations. Never
 * instantiated.
 */
class OrchestratorStorageInternals extends OrchestratorStorage {
  public static drop(storage: OrchestratorStorage, orchestratorId: string) {
    (storage as OrchestratorStorageInternals).storage.delete(orchestratorId);
  }
}

/**
 * A refresh key on wechart's engine, once expired, is read again before the
 * query it keys is answered: Cube's default path otherwise answers one
 * request on the old value while it renews (`skipRefreshKeyWaitForRenew`).
 * The engine answers its refresh keys from its catalog, without a table, so
 * waiting costs one short call per key and expiry; a request past a key's
 * `every` is never answered on its old value. Other data sources keep
 * Cube's way.
 */
export function waitForEngineRefreshKeys(orchestratorApi: OrchestratorApi, engines: Set<string>) {
  const cache = orchestratorApi.getQueryOrchestrator().getQueryCache();
  const cacheRefreshKeyResult = cache.cacheRefreshKeyResult.bind(cache);
  cache.cacheRefreshKeyResult = (sqlQuery, expiration, options) => cacheRefreshKeyResult(
    sqlQuery,
    expiration,
    engines.has(options?.dataSource || 'default') ? { ...options, waitForRenew: true } : options,
  );
}

/**
 * Cube's server core, serving the introspection routes, and models from
 * xcube when cube.js uses `require('xcube').config()`. Everything else is
 * Cube's own.
 */
export class XcubeServerCore extends CubejsServerCore implements ServingCore {
  /** Each orchestrator API's driver factory, as Cube built it. */
  protected readonly driverFactories = new WeakMap<OrchestratorApi, DriverFactoryByDataSource>();

  protected readonly catalogQueues = new CatalogQueues((msg, params) => this.logger(msg, params || {}));

  /** Cube's 100 orchestrators, and room for previews' own, which xcube keeps to `MAX_OVERLAY_ORCHESTRATORS`. */
  protected override readonly orchestratorStorage = new OrchestratorStorage({ compilerCacheSize: 100 + MAX_OVERLAY_ORCHESTRATORS });

  /**
   * The runtime serving this core: the one its options were configured for,
   * else the process's. Read lazily, as Cube's constructor sets the options.
   */
  public get xcube(): XcubeRuntime | undefined {
    return runtimeOf(this.options) ?? globalRuntime();
  }

  /**
   * Cube's SQL interface, for `/v1/cubesql` on the REST API, with no
   * Postgres-wire listener. Cube starts the interface only with a port
   * (`sqlPort`, `pgSqlPort`), and its listener binds every address. Without
   * one, the native side registers no Postgres server (cubesql's
   * `postgres_bind_address`, unless `CUBESQL_PG_PORT` names one). A query on
   * it runs as the REST request's own context, through the same gateway,
   * folder gate and policies as `/v1/load`. It never switches user
   * (`__user`, `SET user`): that would trade the verified token's context for
   * `checkSqlAuth`'s.
   */
  public async initSqlInterface(options: Record<string, any>) {
    const sqlServer = this.initSQLServer();
    await sqlServer.init({ ...options, sqlPort: undefined, pgSqlPort: undefined, canSwitchSqlUser: async () => false });
    return sqlServer;
  }

  /**
   * Whether a context's orchestrator runs in rollup-only mode, as Cube
   * resolves it (`OptsHandler.getOrchestratorInitializedOptions`): its
   * `orchestratorOptions.rollupOnlyMode`, else `CUBEJS_ROLLUP_ONLY`.
   */
  public async rollupOnlyFor(context: any): Promise<boolean> {
    const given: any = (await this.orchestratorOptions(context)) || {};
    return given.rollupOnlyMode !== undefined ? Boolean(given.rollupOnlyMode) : Boolean(getEnv('rollupOnlyMode'));
  }

  protected override createOrchestratorApi(getDriver: DriverFactoryByDataSource, options: OrchestratorApiOptions): OrchestratorApi {
    // xcube's connection drivers this orchestrator was given, released with it. Not through
    // Cube's seen data sources: /livez would then test every model's connections.
    const connections = new Set<any>();
    // An orchestrator of a superseded epoch shares its model's rollup schema with the one serving
    // now, but not Cube's record of what that one built: its orphan clean-up would drop those
    // tables. It drops none; the one serving now clears what it leaves.
    const orchestratorId = (options as any).redisPrefix as string | undefined;
    const epochs = Boolean(orchestratorId && this.xcube?.isEpochOrchestrator(orchestratorId));
    const superseded = () => Boolean(orchestratorId && this.xcube?.isSupersededOrchestrator(orchestratorId));
    const guarded = (driver: any) => (epochs && driver && typeof driver.dropTable === 'function'
      ? new Proxy(driver, {
        get: (target, prop, receiver) => {
          if (prop !== 'dropTable') {
            return Reflect.get(target, prop, receiver);
          }
          return async (...args: any[]) => {
            if (superseded()) {
              this.logger('xcube: a superseded epoch drops no rollup table', { table: args[0], orchestratorId });
              return undefined;
            }
            return Reflect.apply(target.dropTable, target, args);
          };
        },
      })
      : driver);
    // A build the queue's cancel takes out while it builds is stopped: its source query
    // cancelled, and none of its tables committed (`builds/stop.ts`).
    const log = (message: string, params?: object) => this.logger(message, params || {});
    // The data sources on wechart's engine, as their drivers are first asked for.
    const engines = new Set<string>();
    const tracked: DriverFactoryByDataSource = async (dataSource, preAggregations) => {
      const driver: any = await getDriver(dataSource, preAggregations);
      if (driver?.__xcubeConnection) {
        connections.add(driver);
      }
      if (driver instanceof EngineDriver) {
        engines.add(dataSource || 'default');
      }
      return stoppableSource(guarded(driver), log);
    };
    const external = (options as any).externalDriverFactory as (() => Promise<any>) | undefined;
    const orchestratorApi = super.createOrchestratorApi(tracked, external
      ? { ...options, externalDriverFactory: async () => stoppableExternal(guarded(await external())) } as OrchestratorApiOptions
      : options);
    waitForEngineRefreshKeys(orchestratorApi, engines);
    const release = orchestratorApi.release.bind(orchestratorApi);
    orchestratorApi.release = async () => {
      const released = await release();
      await Promise.all([...connections].map((driver) => Promise.resolve(driver.release()).catch(() => undefined)));
      return released;
    };
    this.driverFactories.set(orchestratorApi, tracked);
    return orchestratorApi;
  }

  /**
   * A model's connection gets xcube's stable driver, built from the
   * connection's own config and secrets; any other data source, Cube's.
   */
  public override async resolveDriver(context: any, options?: any, cubeStoreDriver?: () => Promise<any>): Promise<any> {
    const runtime = this.xcube;
    const model = runtime?.serving ? runtime.modelOfContext(context) : undefined;
    if (runtime && model) {
      const dataSource = context.dataSource ?? 'default';
      const driverOptions = {
        preAggregations: Boolean(context.preAggregations),
        maxPoolSize: await CubejsServerCore.getDriverMaxPool(context, options),
      };
      // A preview's data source its overlay brings: the overlay's, never the published one.
      const overlay = runtime.overlayConnectionsOf(context);
      const brought = overlay?.connections.get(dataSource);
      if (brought) {
        return runtime.connections.overlayDriverFor({ ...brought, name: dataSource }, driverOptions);
      }
      const identity = runtime.servedIdentity(context, dataSource);
      if (identity === undefined && (await runtime.connections.of(model)).has(dataSource)) {
        // A compile from before this connection was served (a model's first): not on its drivers.
        throw new Error(`Connection "${dataSource}" ${Connections.CHANGING}`);
      }
      const driver = await runtime.connections.driverFor(model, dataSource, { ...driverOptions, identity });
      if (driver) {
        return driver;
      }
      if (dataSource !== 'default' && ((await runtime.connections.of(model)).size || overlay)) {
        throw new Error(`Data source "${dataSource}" of model "${model}" has no connection`);
      }
    }
    return super.resolveDriver(context, options, cubeStoreDriver);
  }

  /**
   * Cube's compiler API, with the folder gate on its policies: each compiled
   * model reads the permissions of the model it was compiled for, afresh on
   * every check.
   */
  protected override createCompilerApi(repository: any, options: Record<string, any> = {}) {
    const runtime = this.xcube;
    if (!runtime?.serving) {
      return super.createCompilerApi(repository, options);
    }
    // A cube bound to a data source an overlay brings is marked with its driver
    // type: the dialect comes from what is compiled, never from the context
    // that happened to compile it.
    const dbType = options.dbType || this.options.dbType;
    const marks = Array.isArray(repository?.xcubeFiles) ? markedDataSources(repository.xcubeFiles) : new Map<string, string>();
    return new FolderGateCompilerApi(
      repository,
      marks.size && typeof dbType === 'function'
        ? async (dataSourceContext: any) => marks.get(dataSourceContext?.dataSource ?? 'default') ?? dbType(dataSourceContext)
        : dbType,
      this.createCompilerApiOptions(options),
      runtime.permissionsSourceFor(options.context),
    );
  }

  protected override createApiGatewayInstance(
    apiSecret: string,
    getCompilerApi: (context: any) => Promise<any>,
    getOrchestratorApi: (context: any) => Promise<any>,
    logger: any,
    options: ApiGatewayOptions,
  ): XcubeApiGateway {
    if (this.xcube?.serving && options.playgroundAuthSecret) {
      // Cube takes any security context signed with it, on every route: past xcube's token checks and the folder gate.
      this.logger('xcube: CUBEJS_PLAYGROUND_AUTH_SECRET is ignored while xcube serves models', {
        warning: 'playground auth secret ignored',
      });
      options = { ...options, playgroundAuthSecret: undefined };
    }
    return new XcubeApiGateway(
      apiSecret,
      getCompilerApi,
      getOrchestratorApi,
      logger,
      options,
      (orchestratorApi, dataSource, requestId) => this.introspectionFor(orchestratorApi, dataSource, requestId),
      () => this.xcube,
      // The groups the folder gate reads, as the compiler API gets them.
      async (context: any) => {
        const groups = this.options.contextToGroups ? await this.options.contextToGroups(context) : context?.securityContext?.groups;
        return Array.isArray(groups) ? groups : [];
      },
    );
  }

  protected introspectionFor(orchestratorApi: OrchestratorApi, dataSource: string, requestId?: string) {
    const getDriver = this.driverFactories.get(orchestratorApi);
    if (!getDriver) {
      throw new Error('The orchestrator API was not built by this server core');
    }

    const driverFactory = () => getDriver(dataSource);
    const queryCache = orchestratorApi.getQueryOrchestrator().getQueryCache();

    return new DataSourceIntrospection(
      (operation, params = {}) => this.catalogQueues.run(queryCache, driverFactory, {
        operation,
        params,
        dataSource,
        requestId,
      }),
      driverFactory,
      dataSource,
    );
  }

  public xcubeGateway(): XcubeApiGateway {
    return this.apiGateway() as XcubeApiGateway;
  }

  /** Drops a compiled model from Cube's compiler cache, which disposes it. */
  /** Drops an orchestrator Cube holds: Cube's cache releases it, with its drivers. */
  /** A Cube Store driver of the caller's own, from Cube's own settings; `null` when Cube uses none. */
  public async cubeStoreDriver(): Promise<any> {
    const { externalDriverFactory, externalDbType } = this.options as any;
    if (typeof externalDriverFactory !== 'function' || (externalDbType && externalDbType !== 'cubestore')) {
      return null;
    }
    return externalDriverFactory();
  }

  public retireOrchestrator(orchestratorId: string) {
    OrchestratorStorageInternals.drop(this.orchestratorStorage, orchestratorId);
  }

  public retireAppId(appId: string) {
    this.compilerCache.delete(appId);
  }

  /**
   * A refresh run keeps the compiled model it started with, so its revision
   * stays compiled until it ends. How it ended is noted for the model's
   * refresh-worker status: Cube is asked to throw its error, which it has
   * logged as ever, and it is swallowed here as Cube would unless asked.
   */
  public override async runScheduledRefresh(context: any, queryingOptions?: any) {
    const runtime = this.xcube;
    const revision = context && runtime?.serving ? runtime.revisionOfContext(context) : undefined;
    if (!runtime || !revision) {
      return super.runScheduledRefresh(context, queryingOptions);
    }
    runtime.hold(revision);
    // Counted by how it ended (wechart's X6): finished `ok`; stopped waiting on builds still running
    // (the next run waits on them) `timeout`; failed `error`.
    let outcome: Outcome = 'error';
    try {
      const result: any = await super.runScheduledRefresh(context, { ...queryingOptions, throwErrors: true });
      runtime.noteRefreshRun(context, Boolean(result?.finished));
      outcome = result?.finished ? 'ok' : 'timeout';
      return result;
    } catch (e: any) {
      // Builds still running when the run stopped waiting: the next run waits on them.
      const waiting = e?.error === 'Continue wait';
      runtime.noteRefreshRun(context, false, waiting ? undefined : e);
      outcome = waiting ? 'timeout' : 'error';
      if (queryingOptions?.throwErrors) {
        throw e;
      }
      return { finished: false };
    } finally {
      runtime.release(revision);
      const model = modelLabel(runtime.modelOfContext(context), runtime.followedModels());
      counter('xcube_refresh_runs_total', 'Scheduled refresh runs, by model and how they ended', ['model', 'outcome']).inc({ model, outcome });
      gauge('xcube_refresh_last_run_timestamp_seconds', 'When a model\'s last scheduled refresh run ended (Unix seconds)', ['model'])
        .set({ model }, Date.now() / 1000);
    }
  }
}

export class XcubeServer extends CubejsServer {
  protected override createCoreInstance(config: any, systemOptions?: any): CubejsServerCore {
    return new XcubeServerCore(config, systemOptions);
  }

  protected get xcubeCore(): XcubeServerCore {
    return this.core as XcubeServerCore;
  }

  /** Compiles every model's current revision before Cube listens, so it is never ready on a cold model. */
  public override async listen(options: http.ServerOptions = {}) {
    await this.xcubeCore.xcube?.attach(this.xcubeCore);
    if (!this.config.sqlPort && !this.config.pgSqlPort) {
      // `/v1/cubesql` without the Postgres-wire port; shut down with Cube's own (`CubejsServer.shutdown`).
      this.sqlServer = await this.xcubeCore.initSqlInterface(this.config);
    }
    return super.listen(options);
  }

  public override async shutdown(signal: string, graceful: boolean = true) {
    const runtime = this.xcubeCore.xcube;
    // After Cube has drained its requests, which are served until then.
    const code = await super.shutdown(signal, graceful);
    runtime?.detach(this.xcubeCore);
    // SIGUSR1 is Cube's reload: it builds another server, which attaches to the same runtime.
    if (runtime && signal !== 'SIGUSR1') {
      await Promise.race([runtime.stop(), new Promise((resolve) => setTimeout(resolve, 3000))]);
    }
    return code;
  }
}

/**
 * Cube's server container, as `cubejs server` runs it, with xcube's server
 * in place of Cube's.
 */
export class XcubeServerContainer extends ServerContainer {
  protected override createServer(config: any, systemOptions?: any): CubejsServer {
    return new XcubeServer(config, systemOptions);
  }
}
