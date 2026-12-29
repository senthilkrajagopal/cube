# xcube

The Cube side of the wechart integration, as a package over an unmodified
Cube. It runs inside every Cube instance and the refresh worker and does only
what needs Cube's runtime or code; wechart remains the system of record. The
shared plan (ownership, names, modules, contract, slices) is the
"wechart ↔ Cube integration plan" doc.

It does two things:

- **Serves models from xcube's own schema.** wechart pushes each model to
  xcube; every Cube process follows each model's current revision in
  Postgres, compiles a revision before switching to it, and never calls
  wechart. See [Serving models](#serving-models).
- **Introspects data sources.** It browses a data source's schemas, tables
  and columns and generates cubes from its tables, as Superset and Metabase
  do when creating a dataset. See [Introspection API](#introspection-api).

## How it plugs into Cube

Cube's own code is unchanged. The package:

- subclasses Cube's server container, server, server core and API gateway,
  through their protected factory methods, to add the introspection routes
  in a new `introspection` API scope and the admin routes;
- adds `POST /v1/row-set` (see [Row-sets](#row-sets)), whose SQL Cube's
  legacy planner builds in a subclass of each dialect;
- serves models through Cube's public configuration hooks
  (`contextToAppId`, `repositoryFactory`, `extendContext`,
  `scheduledRefreshContexts`, `contextToGroups`), set by
  `require('xcube').config()`; beyond them it deletes replaced models from
  Cube's compiler cache (a protected field) and wraps the public
  `runScheduledRefresh` and `listen`;
- gates access policies by folder in a subclass of Cube's `CompilerApi`
  (its protected `getApplicablePolicies`), verifies tokens before Cube's own
  check (the gateway's protected `createCheckAuthFn`), and grants API scopes
  by the token's role;
- reads catalogs through each data source's own driver instance, through a
  proxy that swaps in its catalog queries (table types, materialized views,
  foreign keys with their target's schema), in a queue beside Cube's for
  that data source;
- generates cubes with a copy of Cube's scaffolder (`src/scaffolding`, see
  `NOTICE`);
- lets a cube with no primary key opt in to many_to_one and one_to_one
  joins, in a subclass of Cube's `JoinGraph` (its protected
  `buildJoinEdges`), which it sets as that module's export, where
  `prepareCompiler` reads it on each compile;
- lets every pre-aggregation carry a `meta`, in a subclass of Cube's
  `CubeValidator`, set as that module's export in the same way;
- compiles DuckDB, and wechart's engine, with a subclass of Cube's DuckDB
  dialect, through Cube's `dialectFactory`, so a time series can come from
  the data (see [Connections](#connections)).

Everything is built for one Cube version, the one `peerDependencies` names,
and the server refuses to start on any other: the protected methods it uses
may change in any release.

## Running it

The `Dockerfile` builds Cube's published image with the package added and
started in place of `cubejs server`:

```sh
docker build -t xcube:v1.8.40-$(git rev-parse --short=10 HEAD) .
```

It takes the same configuration, environment and mounts as `cubejs/cube`
(`/cube/conf/cube.js`, the data model, `CUBEJS_*`), plus `XCUBE_*` when it
serves models. Run the refresh worker from the same image: when xcube serves
models, the worker's `cube.js` needs it too.

## Serving models

### How it works

A model is served in one of two modes:

- **Files** (slice 2): the client sends the model's whole file set, and xcube
  serves it as it is.
- **Items** (slice 3): the client sends its folder tree and its items (one
  cube or view each, in a folder) as changesets, and xcube resolves their
  names (see [Folders and names](#folders-and-names)). A model moves from
  files to items with its first items snapshot, and doesn't move back.

In both modes:

- **A model** is one wechart instance's whole data model (`dev`, `demo`, a
  Helm release name). Each import makes an immutable **revision**, numbered
  per model; the model's current revision is what every Cube process
  serves.
- **Storage.** Schema `xcube` in wechart's metadata database, owned by its
  own role. xcube creates and migrates its tables itself, on start, under an
  advisory lock. Each distinct file content is stored once per model, and the
  newest `XCUBE_KEEP_REVISIONS` revisions are kept.
  - **Schema version 14** (one name per item, R71) has no migration of
    folder-prefixed names. On a schema holding any (an item in a folder, or a
    data source named `<folderId>__<name>`), xcube refuses to start with
    *drop the schema and seed it again*, and applies nothing. An xcube before
    14 refuses to start on a schema at 14.
  - **Schema version 15** adds each connection's allowed `procedures`. It is
    additive: an xcube at 14 runs on it, and calls no procedures.
  - **Schema version 17** adds `sql_model_runs`, where SQL runs are noted by
    model and run id, so a run id is one per model. It is additive: an
    xcube at 14 to 16 runs on it, and notes its runs in `sql_runs` as before.
    During a rollout a cancel reaches only the instances noting runs in the
    same table, those of its own version.
  - **Schema version 16** adds each connection's `allowUpdates` and
    `updates` (linked runs). It is additive: an xcube at 14 or 15 runs on it,
    and runs no linked run. A connection such an xcube stores keeps the
    `allowUpdates` and `updates` it had.
- **Following.** Every process (API instances and the refresh worker)
  listens for `NOTIFY xcube_revision`, re-reads on each reconnect, and polls
  as a backstop. It compiles a new revision before switching to it; until
  then it serves the previous one. A revision that doesn't compile on a
  process is retried with backoff, and the previous one keeps serving.
- **Serving.** `extendContext` pins each request to one compiled revision
  (app id `xcube:<model>:<revision>:<hash>`), so a switch never splits a
  request. Replaced revisions stay compiled for `XCUBE_RETIRE_GRACE_MS`, and
  while a refresh run uses them, then are deleted from Cube's compiler cache.
  Nothing on the query path reads the database: with Postgres down, Cube
  keeps answering from memory.
- **Read your writes.** An import answers with the new revision number. A
  token that names a revision (the revision claim) is answered from that
  revision or a newer one: a process that hasn't switched yet catches up
  first, for up to `XCUBE_CATCH_UP_MS`, and otherwise answers `503` with
  `Retry-After`. Responses carry `x-xcube-revision: <model>@<revision>` (or
  `disk`) and `x-xcube-generation`.
- **Cancelling a query.** `DELETE /v1/running-query/{requestId}` finds the
  request from any instance on the same queue, including one that has
  served none of the model: xcube opens the context's queues before Cube
  looks in them. The entry is taken out of the queue at once; a query
  already running stops at its owner's next heartbeat (8 s) where its
  driver can cancel it, and runs on in the database otherwise (PostgreSQL's
  `/v1/load` queries).
- **Without a model.** A token that names no model is served Cube's own data
  model directory (`schemaPath`), unless `withoutModel: 'refuse'`.
- **Cubes with no primary key.** Cube refuses every join of a cube that has
  no primary key and has a `count`, `sum`, `avg` or `number` measure. With
  `meta: { xcube_keyless_joins: true }`, the cube keeps its many_to_one and
  one_to_one joins, and its measures count each of its rows once through
  them, on both planners and from rollups. The joined cube must be unique on
  the join's keys: xcube can't check that, and a duplicate there counts a row
  twice. The cube's other joins, and joins to it, are still refused, and so
  is the model when a join beyond the cube it joins can repeat its rows (a
  one_to_many join from that cube, say): Cube's legacy planner would refuse
  the query, and Tesseract would answer it with wrong numbers.
- **Pre-aggregation `meta`.** Any pre-aggregation, of any type, takes a
  `meta` of any shape, as a cube and its members do; Cube's schema refuses
  one. Cube neither reads it nor builds from it: a rollup's table name, its
  structure version and the queries it matches are the same with or without
  it. It stays on the pre-aggregation's definition. As in a cube's `meta`, a
  YAML string with `{...}` in it is a template.

### Setting it up

1. **Bootstrap the database once**, as its admin, with
   [`bootstrap.sql`](bootstrap.sql): a login role `xcube` owning a schema
   `xcube`, and nothing else.

   ```sh
   psql -v ON_ERROR_STOP=1 -v xcube_password=… -d wechart_meta -f bootstrap.sql
   ```

2. **Use xcube's configuration** in `cube.js`, with the claims the client's
   tokens carry, and the rest of the configuration beside them:

   ```js
   module.exports = require('xcube').config(
     { modelClaim: 'wechartModel', revisionClaim: 'wechartRevision' },
     { contextToApiScopes: …, contextToGroups: … },
   );
   ```

   | Option | Default | Meaning |
   | --- | --- | --- |
   | `modelClaim` | `xcubeModel` | The security-context claim naming the model |
   | `revisionClaim` | `xcubeRevision` | The claim naming the oldest revision the request may be answered from |
   | `withoutModel` | `disk` | A context naming no model: Cube's own `schemaPath`, or `refuse` (403) |
   | `overlayClaim` | `xcubeOverlay` | The claim naming the overlay a request previews |

   `contextToAppId`, `repositoryFactory` and `schemaVersion` belong to xcube;
   `config()` refuses them. `extendContext` and `scheduledRefreshContexts`
   are combined with xcube's. `contextToGroups` defaults to the security
   context's `groups`, and never yields the folder gate's reserved group.
   `allowNodeRequire` defaults to `false`, and `compilerCacheSize` to 2000.
   The query and pre-aggregation queues beat every 8 seconds unless
   `orchestratorOptions` sets their `heartBeatInterval`. Cube releases a query
   or build whose instance misses four, so a crashed instance's work is taken
   up in about 30 seconds, not Cube's 2 minutes.
3. **Run every Cube process from this image**, API instances and the refresh
   worker alike, with `XCUBE_DATABASE_URL` set. A process with the database
   set whose `cube.js` doesn't use `config()` refuses to start.

| Variable | Default | Meaning |
| --- | --- | --- |
| `XCUBE_DATABASE_URL` | unset | Turns serving on. Unset, xcube serves introspection only |
| `XCUBE_DATABASE_SCHEMA` | `xcube` | xcube's schema, and the prefix of its notification channel |
| `XCUBE_SERVICE_KEYS` | unset | The service credential's public keys: a JWK set, or PEM public keys or certificates (whose kid is their RFC 7638 thumbprint). Private keys are refused |
| `XCUBE_SERVICE_KEYS_FILE` | unset | A file holding them instead (a mounted Secret), re-read on each poll |
| `XCUBE_SERVICE_AUDIENCE` | `xcube-admin` | The `aud` of service tokens |
| `XCUBE_SERVICE_ISSUER` | unset | When set, the `iss` service tokens must carry |
| `XCUBE_TOKEN_AUDIENCE` | `xcube` | The `aud` of user tokens |
| `XCUBE_TOKEN_CLOCK_TOLERANCE_S` | `60` | Clock skew allowed on `exp`, `iat` and `nbf` |
| `XCUBE_TOKEN_MAX_LIFETIME_S` | `3600` | The longest a token may live (`exp - iat`) |
| `XCUBE_HS256` | `until-keys` | Tokens signed with `CUBEJS_API_SECRET`: taken for a model until it has keys, or `off` |
| `XCUBE_PER_MODEL_CREDENTIALS` | `false` | `true`: no credential serves every model. A model's admin routes, and Cube's API (jobs, introspection), take only a service token naming that model. An admin token (`XCUBE_ADMIN_TOKENS`), or a service token naming no model, serves only the routes of no model (`credential-keys`, `credentials/rewrap`, `duckdb`). Needs `XCUBE_SERVICE_KEYS` or `XCUBE_SERVICE_KEYS_FILE` |
| `XCUBE_EXCLUSIVE_KIDS` | `false` | `true`: a key set holding a kid another model's set holds is refused (`409 kid_in_use`), so a user token's kid alone names its model |
| `XCUBE_OVERLAY_TTL_S` | `86400` | How long an overlay lives when its push names no `ttlSeconds` |
| `XCUBE_OVERLAY_MAX_TTL_S` | `604800` | The longest an overlay may live; each push extends it |
| `XCUBE_MAX_OVERLAYS` | `1000` | The most overlays one model holds |
| `XCUBE_OVERLAY_IDLE_MS` | `600000` | How long an overlay's compiled modules stay once no query uses them |
| `XCUBE_MAX_ACTIVE_OVERLAYS` | `50` | The most overlays kept compiled on one instance; the least recently used makes room |
| `XCUBE_CREDENTIAL_KEY_IDS` | unset | The credential keys to load, comma-separated kids (see Connections). Unset, connections can't be used |
| `XCUBE_CREDENTIAL_ACTIVE_KID` | the only kid | The key re-wrap seals to; required when there are several |
| `XCUBE_CREDENTIAL_KEY_DIR` | `/run/secrets/xcube-credential-keys` | Where `<kid>.pem` and `<kid>.check` are (a mounted Secret) |
| `XCUBE_ADMIN_TOKENS` | unset | Static bearer tokens the admin routes also accept, comma-separated, each at least 32 characters and none equal to `CUBEJS_API_SECRET`: for bootstrap and development. With neither these nor service keys, the admin routes are off (the refresh worker) |
| `XCUBE_MIGRATE` | `true` | `false` only checks the schema is up to date |
| `XCUBE_POLL_INTERVAL_MS` | `60000` | How often each model's current revision is re-read |
| `XCUBE_POLL_INTERVAL_DOWN_MS` | `10000` | The same, while notifications are down |
| `XCUBE_RETIRE_GRACE_MS` | `300000` | How long a replaced revision stays compiled |
| `XCUBE_KEEP_REVISIONS` | `50` | Revisions kept per model |
| `XCUBE_MAX_SNAPSHOT_BYTES` | `33554432` | The most content one snapshot may hold (also bounded by `CUBEJS_MAX_REQUEST_SIZE`) |
| `XCUBE_MAX_SNAPSHOT_FILES` | `50000` | The most files (an items model: items) a model may hold, from 1 to 100000 |
| `XCUBE_FILE_TYPES` | `yaml` | `yaml` takes plain YAML only; `all` also takes JavaScript, Jinja and Python, which Cube runs as code in its own process, so that whoever may import may run code in Cube |
| `XCUBE_MAX_MODELS` | `1000` | The most models one process follows |
| `XCUBE_MODULE_PACK_MIN` | `50` | Groups smaller than this are packed together into modules |
| `XCUBE_MODULE_PACK_MAX` | `300` | The most items a packed module holds |
| `XCUBE_COMPILE_QUEUE` | `4` | Imports and checks that may wait to compile; more answer `503`. One compile runs at a time per process, the highest priority first (activation, then imports, then checks); within a priority, models take turns, the one whose last turn is oldest first, so a model's large publish (a compile per module) never holds another's behind all of it |
| `XCUBE_COMPILE_WAIT_MS` | `120000` | How long one may wait |
| `XCUBE_CATCH_UP_MS` | `10000` | How long a request naming a newer revision waits for it |
| `XCUBE_CUBESTORE_CATALOG` | `all` | What a model's Cube Store SQL run may read beyond its own rollup schema: Cube Store's catalog (`information_schema`, `system`), which names every model's tables (`all`), or nothing (`own`; list the model's tables with `GET …/cubestore/tables`). Another model's rollups are refused either way |
| `XCUBE_METRICS_PORT` | unset | Prometheus metrics: `GET /metrics` on this port, without auth, in the API instances and the refresh worker; off when unset. Never Cube's API port (see Metrics) |
| `XCUBE_MAX_SQL_RUNS` | `16` | The most SQL runs and exports one instance holds at once (1 to 1,000); more answer `503 busy`. Each holds up to its byte cap of rows (an export streams), and a JDBC one a thread of Node's pool (`UV_THREADPOOL_SIZE`) while it waits on the database |
| `XCUBE_CUBESTORE_QUERY_TIMEOUT` | `120` | Cube Store's own query timeout in seconds, as set on it (`CUBESTORE_QUERY_TIMEOUT`): when a stopped SQL run that Cube Store runs on ends at the latest |
| `XCUBE_ALLOW_POD_ROLE` | unset | `true` lets Athena and DuckDB S3 connections sign in as the Cube pods' own AWS role (`pod-role`). Unset, they must carry an access key |
| `XCUBE_ENGINE_ALLOW_HTTP` | unset | `true` lets an `engine` connection's `baseUrl` be `http://`, its token sent in the clear. Unset, it must be `https://` |
| `XCUBE_DUCKDB_MEMORY_LIMIT` | `2GiB` | Each DuckDB instance's `memory_limit` (`KB` to `TB`, `KiB` to `TiB`) |
| `XCUBE_DUCKDB_THREADS` | `2` | Each DuckDB instance's `threads` (1 to 256) |
| `XCUBE_DUCKDB_MAX_TEMP_DIRECTORY_SIZE` | `10GiB` | How much each DuckDB instance may spill to its temp directory (a spill only: not what a `COPY … TO` writes there) |
| `XCUBE_DUCKDB_TEMP_ROOT` | `/tmp/xcube-duckdb` | Where each DuckDB instance's own temp directory is made, and wiped when it closes |
| `XCUBE_DUCKDB_MAX_OPEN` | `4` | The most DuckDB instances open in a pod at once (1 to 1,000) |
| `XCUBE_DUCKDB_EXTENSION_DIRECTORY` | `/cube/duckdb-extensions` in the image | Where DuckDB loads its extensions from: the image's httpfs, aws, iceberg (and avro) and motherduck, for its own platform. Unset, DuckDB's own (`~/.duckdb/extensions`) |
| `XCUBE_DUCKDB_VOLUMES` | unset | Comma-separated absolute directories a `volume` connection's file may be in. Unset, none may |
| `XCUBE_EXPORT_FETCH_ROWS` | `50000` | The most rows an export reads from the database in one round trip (1 to 1,000,000), where its driver reads in batches (PostgreSQL, Redshift, BigQuery, Oracle) |
| `XCUBE_EXPORT_FETCH_BYTES` | `16777216` | About how much of an export's NDJSON one round trip reads (64 KiB to 64 MiB): a batch is this over the rows' average size so far, at most `XCUBE_EXPORT_FETCH_ROWS`, and the first is 1,000 rows. It is also how much may wait unsent before the export waits for its client |
| `XCUBE_EXPORT_WRITE_BATCHING` | `true` | Whether an export's lines are written several at a time. `false` writes each row on its own, which costs a call of the socket, or of gzip, per row |
| `XCUBE_EXPORT_WRITE_BYTES` | `65536` | About how much one write holds (1 KiB to 16 MiB), where `XCUBE_EXPORT_WRITE_BATCHING` is `true` |
| `XCUBE_JDBC_DRIVERS_DIR` | unset | Where the JDBC vendors' jars are mounted (read-only), one directory per type: `teradata/`, `db2/`, `tdv/`. Read once at start, each jar logged with its size and SHA-256; never fetched. Unset, every JDBC type is unavailable (`driver_unavailable`) |
| `XCUBE_JDBC_MAX_HEAP_MB` | `512` | The JVM's heap (64 to 65,536 MiB). The JVM starts with the first JDBC connection, never before |
| `XCUBE_JDBC_TRUST_STORE` | unset | A PEM bundle of CA certificates the JVM trusts beside its own, for every JDBC connection without a CA of its own: TDV's, whose driver reads only the JVM's (held in memory; nothing written) |
| `UV_THREADPOOL_SIZE` | `16` in the image | Node's thread pool. JDBC calls hold at most all but four of its threads; a JDBC cancel or close holds none |
| `XCUBE_CONNECTION_HEARTBEAT_MS` | `600000` | How often an instance re-writes its report of each connection it holds a driver for (10 s to 30 min), so a report within the hour means an instance running |
| `CUBEJS_TRANSPILATION_WORKER_THREADS_COUNT` | `2` | Cube's; the image sets it when unset, as unset a compile can take gigabytes |

### Folders and names

- **One name per item, model-wide (R71).** A cube or view is served under
  its own name in every folder (`orders`): there is no folder prefix.
  - Cubes and views share one namespace. Cube keeps both in one map, and a
    second of a name would silently replace the first. Data sources have
    their own namespace.
  - Names compare in any case: `Orders` and `orders` are one name. A name
    another item holds is refused (`name_in_use`), naming the caller's item,
    never where the other is.
  - A view's `split` makes Cube add views named `<view>_<alias>`; those
    names count too.
  - A folder id is `f` and 1 to 40 lower-case letters and digits; the root
    is `froot`.
- **The grammar.** A letter, then letters, digits and single underscores,
  not ending in one, at most 40 characters. In any case, it may not be:
  - a Python keyword, `None`, `True` and `False` included: Cube's YAML
    compiler reads `{…}` as Python;
  - a name Cube resolves before any cube's: `CUBE`, `TABLE`,
    `SECURITY_CONTEXT`, `securityContext`, `FILTER_PARAMS`, `FILTER_GROUP`,
    `SQL_UTILS`, `USER_CONTEXT`, `COMPILE_CONTEXT`.

  Why `__` and a trailing `_` are out: Cube names a member's SQL column
  `<cube>__<member>`, and member names may hold `__` or start with `_`.
- **An item is its name.** A changeset's upsert of a landed name:
  - **in the item's own folder** is its edit;
  - **in another folder** is a clash, unless the same changeset deletes the
    landed one (a move);
  - **in another case** is a clash: a landed name never changes, not even its
    case.

  A deleted item's name may be used again.
- **References** (a join, `{orders.id}`, `extends`, a view's `join_path`,
  `FILTER_PARAMS.orders…`, a pre-aggregation's `rollups`…):
  - are matched exactly, as Cube matches them, and recorded as the item's
    `bindings`;
  - must be to an item in the referrer's own folder or an ancestor of it
    (R72). Otherwise the referrer is refused (`reference_range`), naming
    what it refers to, never where that is.

  The rule is checked:
  - at each publish, for every item (a move can strand a referrer);
  - at each folder push;
  - at an overlay push, for the overlay's own items.
- **Removal.** An item another refers to can't be deleted; the refusal
  names the items that refer to it.
- **What people see.**
  - An item's title is Cube's own, from its name.
  - xcube adds `meta.xcube = { folderId, shortName }` to every item, for
    the folder gate and pickers. `shortName` is the name.
  - xcube writes a `sql_alias` only where Cube's would go wrong:
    - for a name with upper case, its lower-case form. Cube snake-cases
      names into SQL aliases and rollup table names (`OrderItems` and
      `order_items` would both be `order_items`, and `ORDERS` would be
      `o_r_d_e_r_s`);
    - for a cube on a data source other than Cube's default, or one that
      extends another (see Connections);
    - for a name that would make a member's alias, or a name its
      pre-aggregations build in the source database, longer than Postgres's
      63 bytes, a stable hash. A pre-aggregation's table and index names
      count with Cube's suffixes: the partition's date (8, 10 by the hour, 12
      by the minute) and `_<content>_<structure>_<built>` (26). Ones Cube keeps
      in Cube Store (a rollup, unless `external: false` or
      `CUBEJS_EXTERNAL_DEFAULT=false`) don't count: Cube Store takes longer
      names.

    Otherwise an item keeps its own name in SQL and in rollup table names
    (wechart's R38): a file-set model switched to items rebuilds nothing.
- **Expressions** are read with Cube's own lexer, so names in string
  literals, lambda parameters and keyword arguments are never taken for
  references.

### Modules

An items model compiles in **modules**, so a change recompiles only the
modules it touches.

- **Grouping.**
  - Items that refer to each other (the bindings above) share a module, so
    a module holds everything its items use.
  - A cube used by items in two or more *zones* (the first folder under the
    root on their paths) is **shared**. It groups nothing: every module
    using it compiles a copy of it and of what it references. The shared
    cubes also form the `commons` module.
  - Groups under `XCUBE_MODULE_PACK_MIN` items (50) are packed into modules
    of at most `XCUBE_MODULE_PACK_MAX` (300), same zone first. A group stays
    in the pack it was in while that pack has room; a new one joins a pack
    of its zone with room, or the pack being filled, or a new pack. Adding
    items so changes only the packs they join: a model grown by batches of
    changesets compiles each pack about once, whatever order its items
    come in.
- **Versions.**
  - A module's version is the hash of its files. A module that didn't
    change keeps its compiled model from one revision to the next, and
    publishes compile and validate only the modules that changed.
  - A publish compiles each changed module once, as the instance taking it
    will serve it (the same app id and files): activating the revision
    there compiles nothing more. Other instances compile it as they
    activate it. A dry run's check is compiled apart, and dropped after.
  - A module keeps its id across revisions: the new group that overlaps it
    most takes it.
- **Routing.** Clients send the same requests as before.
  - `/v1/load`, `/v1/sql`, `/v1/dry-run` and `/v1/subscribe` are answered
    from the module holding every cube the query names: the first cube's
    owner, else `commons`, else the smallest.
  - A query no one module holds (two facts joined through a shared cube) is
    answered from a union of the modules owning its cubes. The union is
    compiled in the compile lane on first use (a full lane answers `503`),
    kept with the revision, and retired when idle; a revision keeps at most
    16. Modules sharing no cube get no union: Cube answers that their cubes
    don't join.
  - `/v1/meta` and `?extended` are each module's own answer, merged. Cube
    computes visibility per cube, so the result is what one model would
    answer. It is written a cube at a time (chunked, the same bytes as one
    JSON document), so no size of model makes it one string; a client of a
    model with thousands of wide cubes reads it as a stream (about 60 KB a
    cube of 200 members).
  - The jobs API builds each selector context in every module holding the
    pre-aggregations it names; the module travels in the jobs' security
    context.
  - The refresh worker runs one context per module.
  - Requests that name no query (the SQL API, GraphQL) are answered from
    the whole model, compiled on first use.
- **`queryRewrite`** in cube.js runs in the query's module, so it may add
  only cubes the query already reaches; anything else is refused with a
  message. Access policies are the way to add filters on other members.
- **Cube's compiler cache** holds 2,000 compiled models by default under
  xcube (`compilerCacheSize`), since modules, unions and replaced revisions
  in their grace period all count; xcube retires them itself.
- **Status.** `GET …/revision` lists the modules:
  `{ id, version, cubes, copies }`.

### Permissions and tokens

**The folder gate.** Cube itself refuses a folder's cubes and views to a token
holding none of the folder's allowed groups, and the model's own access
policies still apply within:

- Every cube and view xcube publishes is served to Cube with one more access
  policy, `group: xcube.folder-gate`, which matches nobody. So Cube evaluates
  policies for all of them, and one with no policy of its own is closed to a
  plain Cube.
- xcube's `CompilerApi` gates each policy check by the item's folder
  (`meta.xcube.folderId`). A context the folder doesn't admit gets no policy,
  and Cube denies it. One it admits gets the item's own policies, or all
  members and rows when it has none. The gate runs before Cube's policy
  cache, from permissions held in memory, so a permission change applies at
  once, with no compile.
- A folder admits a context holding one of its **allowed groups**, which the
  client works out and sends with the tree (granted on it, on an ancestor or
  on a descendant, plus its Super-Admin group). With **security off** (the
  default) every folder admits everyone, and only the model's own policies
  apply.
- **A query into a folder the groups don't reach** is refused before Cube
  runs it, by `/v1/load`, `/v1/sql`, `/v1/dry-run` and `/v1/cubesql` alike: `403`,
  `{ "error": "None of these groups reaches folder <folderId> (<cube>)" }`,
  naming the first such cube or view. Cube's own refusal would be a hidden
  member, answered `500`, or SQL selecting nothing (`1 = 0`). `/v1/meta` leaves
  the folder's items out.
- Each item is gated by its own folder only. That is sound because a folder
  allows every group its children do, as the client works the sets out; with
  security on, xcube refuses groups that break it (`invalid_permissions`).
  Otherwise Cube would list, in `/v1/meta`, a view whose cubes are closed,
  and a cube extending a closed one would read it.
- An authored policy naming `xcube.folder-gate` is refused at publish.
- **Upgrading.** An xcube before schema version 4 has no gate.
  - Security can't be turned on while one is connected (`409 older_instances`:
    connections name their schema version).
  - Turning it on raises the schema's floor, so none starts on it afterwards.
  - Folder groups live in a table older code never writes.
- A model holding a file set can't have security on, and a secured model
  takes no file set: only published items carry their folder.

**Tokens.** xcube verifies RS256 tokens itself, before Cube's own check:

| Token | Signed by | Claims | Security context |
| --- | --- | --- | --- |
| User | A key pushed for the model (`PUT …/keys`), by `kid` | `aud: xcube`, `role: user`, `exp`, `iat`, `groups`, optionally the model and revision claims, and `iss` when the key set names one | `{ <modelClaim>, groups, <revisionClaim>?, xcubeRole: "user" }`, and nothing else of the token |
| Service | `XCUBE_SERVICE_KEYS` | `aud: xcube-admin`, `role: service`, `exp`, `iat`, optionally the model claim | `{ <modelClaim>?, xcubeRole: "service" }` |

- **Token checks.**
  - `exp` and `iat` are required, and `exp - iat` may be at most `XCUBE_TOKEN_MAX_LIFETIME_S`.
  - A user token is bound to the model whose key signed it. A kid that two models share needs the model named.
  - A kid no instance knows yet makes it read the keys again, at most once a second, so a key pushed moments ago is taken.
- **Scopes by role.**
  - A user token never gets `jobs`, `introspection` or `graphql`.
  - A service token gets `jobs` and `introspection` only.
  - No context reading a model with security on gets `graphql`, whatever signed it: GraphQL's schema lists every cube.
- **A service token naming a model** (the model claim) is for that model alone:
  - its admin routes (`403 forbidden` for another);
  - the jobs it posts, whose contexts must all name it.

  One naming no model serves every model, unless
  `XCUBE_PER_MODEL_CREDENTIALS=true`:
  - a model's admin routes then take only a service token naming that model.
    An admin token, or a service token naming no model, is `403
    model_credential_required` there;
  - those serve only the routes of no model (`GET /v1/semantic/credential-keys`,
    `POST /v1/semantic/credentials/rewrap`, `GET /v1/semantic/duckdb`), which
    open no model's data;
  - Cube's API refuses a service token naming no model (`403`, `Invalid
    token: A service token must name its model in <modelClaim>`).
- **HS256 tokens** signed with `CUBEJS_API_SECRET` still go to Cube's own check. They are taken for a model only until it has keys, and a token naming no model only until no model has any. `XCUBE_HS256=off` refuses them all.
- **The SQL API.**
  - **`POST /v1/cubesql`** answers on the REST port with no Postgres-wire listener. With neither `CUBEJS_PG_SQL_PORT` nor `CUBEJS_SQL_PORT` set, xcube starts Cube's SQL interface itself (Cube starts it only with a port), and the native side then opens no Postgres server. Leave `CUBESQL_PG_PORT` unset too: cubesql opens one on that port by itself.
  - A statement runs as the request's own token, through the same gateway as `/v1/load`: the folder gate, the model's policies, `/v1/meta`'s filtering. A statement naming a cube or view in a folder the groups don't reach is refused before it runs, with `/v1/load`'s `403` body.
  - It never switches user (`__user`, `SET user`), whatever `canSwitchSqlUser` or `CUBEJS_SQL_SUPER_USER` says: that would trade the token's context for `checkSqlAuth`'s.
  - **Rows.** Each scan of a cube is capped at `CUBEJS_DB_QUERY_LIMIT` (default `50000`), also when the statement has no `LIMIT`; `CUBESQL_NON_STREAMING_QUERY_MAX_ROW_LIMIT` may lower it. `/v1/load` caps at the same limit, but a query with no `limit` gets `CUBEJS_DB_QUERY_DEFAULT_LIMIT` (default `10000`). A statement that aggregates over a capped scan (post-processing) aggregates the capped rows; `CUBESQL_FAIL_ON_LIMITLESS_POST_PROCESSING=true` refuses one with no `LIMIT` instead.
  - **Time.** The query runs on the same orchestrator, under the same `CUBEJS_DB_QUERY_TIMEOUT`. With `"throwContinueWait": true` in the body, a query still queued answers `{ "error": "Continue wait" }`, as `/v1/load` does, to be posted again; without it the request waits for the result.
  - A `checkSqlAuth` from `cube.js` (for the Postgres-wire port) is held to the HS256 rules: no role, and no model that has keys.
  - Cube's default check gives a context naming no model. Keep the Postgres-wire port off unless it is needed.
- **Websockets.** Cube checks a socket's token once, when it connects. Token expiry and key changes don't close a socket already open; folder permissions still apply to each query. Keep `CUBEJS_WEB_SOCKETS` off unless it is needed.
- **The playground secret.** `CUBEJS_PLAYGROUND_AUTH_SECRET` is ignored while xcube serves models. With it, Cube takes any security context it signs, on every route.
- **Logs.** A refused token is logged as `sha256:<16 hex>`, never the token.

### Overlays

A workspace's or a proposal's unpublished items reach Cube as an
**overlay**: a changeset xcube stores beside the published model, which a
query previews when its token names it.

- **Naming.** The client signs the overlay's id into the token
  (`overlayClaim`, e.g. `wechartOverlay`), and only for those it may show it
  to: a workspace's owner, a proposal's author and deciders. A token naming an
  overlay that expired or was dropped is answered `410`. Responses carry
  `x-xcube-overlay: <id>@<version>`.
- **Live.** An overlay is applied to whatever is published when it is
  queried, so a preview is today's model plus the overlay's changes. If a
  publish leaves it not applying (it deletes a cube the overlay uses), its
  queries answer `409`, naming the item, until a fixed overlay is pushed.
- **Names.** An overlay item with a published item's name stands in for it,
  wherever either is (R71 2.6): a draft's edit, or a use-only copy in a
  workspace's folder. No two of its items may share a name, in any case.
  - Its own items' references and data sources are held to their folder's
    path at the push.
  - Published items it stands in under are checked when it lands, as a
    changeset.
  - A new name that has landed elsewhere meanwhile isn't refused at the
    push, only when it lands.
- **Only what changes compiles.** The overlay's items are grouped into
  modules as a publish would group them. A module whose files are unchanged is
  the published one, already compiled; the rest compile on the overlay's
  first query, in the compile lane, and are kept while queries use them.
- **Rollups.** Nothing builds an overlay's pre-aggregations. So the items an
  overlay changes, and every item bound to one of them, are compiled without
  theirs: their previews read the source. The rest keep their built rollups.
- **Everything else applies:** the folder gate by each item's folder, `/v1/meta`
  merged across the overlay's modules, unions for queries spanning modules.
- **Its own data sources** (AC-280). An overlay may bring the workspace's
  data sources: copies of published ones pointed elsewhere, or new ones.
  - **Checked as connections are.** A copy keeps the published envelopes, which
    open only while its target is the original's (AC-312). They are opened when
    pushed and again when previews connect, never stored opened.
  - **Bound.** One with a published data source's name stands in for it. Every
    cube using one, published or not, is previewed on it, without rollups, in
    its driver's dialect. The preview binds as the model would once they land,
    so only `default` may then fall back to Cube's environment.
  - `default` is the root's alone, here too (`400 default_outside_root`).
  - **Their own orchestrator.** Previews of an overlay version that brings data
    sources get an orchestrator of their own: drivers, queues and result cache.
    Cube keys cached results by their SQL alone, and a copy shares its
    original's name. Its drivers are released when that version is no longer
    served. At most 20 such orchestrators are kept, and the least recently used
    goes first. Cube's cache is 20 larger than its usual 100, so previews
    never push out a model's.
  - **Upgrades.** They are refused (`409 older_instances`) while an xcube
    older than this one serves, since it would preview them on the published
    data sources. The check is made at the push, so an older xcube started
    afterwards (a rollback) previews such overlays on the published data
    sources, and its own pushes leave their data sources in place.

### Quick calculations

A query asks for a calculation of one of its measures, and Cube computes it as
a multi-stage measure: a companion that xcube adds to the measure's cube when
it serves the model, never to what is published (the items, `GET …/items`,
and the client's drift check never see it).

```json
{ "measures": ["fsales__orders.count"],
  "timeDimensions": [{ "dimension": "fsales__orders.created_at", "granularity": "month", "dateRange": ["2024-03-01", "2024-06-30"] }],
  "calculations": [{ "measure": "fsales__orders.count", "kind": "running_total" }] }
```

- **Kinds:** `pct_of_total` (of the grand total of what the query answers,
  filters and all), `previous_period`, `difference` and `pct_difference` (from
  the previous period at the query's granularity), `running_total`,
  `moving_average` (`periods`: 3, 6 or 12; the mean of the last N period
  values, empty periods left out), and `rank` (across all rows, the largest
  first; ties share a rank).
- **In place of its measure.** One calculation per measure: the query asks
  for the companion in `measures` (and `order`), named
  `<measure>__xc_<calculation>` (`count__xc_running_total`,
  `total__xc_ma3_month`, `count__xc_diff_week`). The answer's annotation
  gives it a `shortTitle` (`Count (running total)`) and
  `meta.xcube.calculation` (`{ measure, kind, granularity?, periods? }`). A
  view's member works too, under the view's name for it (an alias, a
  prefix).
- **A running total counts from the start of the query's range:** xcube also
  filters on the range, which Cube's window keeps (without it, a window counts
  from the start of the data). Without a range, from the start of the data.
  So it can't share its query with another period calculation.
- **On first use.** The first query asking for a measure's calculation records
  it (table `calculations`), and every instance serves the model with it from
  then on: the module holding the cube compiles again, once, before that query
  goes on (about a second for a module of 300 cubes). Later queries don't
  wait; a new revision keeps the companions.
- **Correct only where it is.** A calculation is refused for a type it isn't
  correct for: `pct_of_total`, `running_total` and `moving_average` take
  `count`, `sum`, `count_distinct` and `count_distinct_approx`; the previous
  period ones and `rank` any type. A `count_distinct`'s running total counts
  distinct values so far (a plain rolling measure on the column, which reads
  the source); a `count`'s or a `sum`'s adds up its periods' (multi-stage,
  which reads rollups). A measure that is itself multi-stage or rolling takes
  none.
- **Refused `400`**, `code: "invalid_calculation"`, with each calculation and
  its `reason`: `kind`, `not_in_query`, `duplicate` (one per measure),
  `unknown_measure`, `type`, `granularity` (none, several, or not one of
  `hour`, `day`, `week`, `month`, `quarter`, `year`), `periods`, or
  `combination`.
- **Security.** A companion is its measure's: the folder gate and the cube's
  access policies cover it, and xcube adds it to explicit `member_level` lists
  and to views that list its measure. Companions are hidden from `/v1/meta` and
  the admin meta, and no authored member may hold `__xc_` (`422`).
- **Rollups.** A companion reads its cube's rollups for its measure where
  Tesseract can (a moving average of a sum does); nothing is rebuilt.

### Scoped meta

`/v1/meta` answers a whole model, about 60 KB of JSON per wide cube (200
members). A client that needs only some cubes asks for them; every option
works with `?extended`, `onlyViews` and overlay tokens, and is filtered as
the whole answer is (the folder gate, then Cube's visibility and access
policies). A value it can't read is refused (`400`), as is an unknown field
of a `POST` body; a `GET` ignores query parameters it doesn't know, as Cube
does. The admin meta (`GET …/models/:model/meta`) takes `cubes`,
`members=false` and NDJSON the same way, with its own `extended`, `hidden`
and `revision`.

| Option | `GET /v1/meta` | `POST /v1/meta` (JSON body) | Answers |
|---|---|---|---|
| Cubes | `?cubes=a,b` (repeatable) | `"cubes": ["a", "b"]` | Only those cubes and views; a name the model lacks, or the token can't see, is left out. Asked of only the modules holding them. At most 20,000 names. |
| Members | `?members=false` | `"members": false` | Each cube without measures, dimensions, segments, hierarchies, folders and pre-aggregations, but with `joins: [{name, relationship}]`. Relationships are Cube's: `belongsTo` (many_to_one), `hasMany` (one_to_many), `hasOne` (one_to_one). With `extended`, the cube's extended fields and whole joins stay. |
| NDJSON | `?format=ndjson`, or `Accept: application/x-ndjson` | `"format": "ndjson"` | `application/x-ndjson`: a line per cube, as `cubes` lists them, then `{"viewGroups":[…]}` when there are view groups. The compiler id is the `x-xcube-compiler-id` header. |
| Cube's own | `?extended`, `?onlyViews=true` | `"extended": true`, `"onlyViews": true` | As Cube answers them. |

- **The revision.** Every answer has `x-xcube-revision: <model>@<revision>`
  (and `x-xcube-generation`), the revision it was answered from: an index
  of cubes keyed by it is current while it is the model's.
- **Join-graph components** (`connectedComponent`) are numbered within one
  answer: compare them only within it.
- **Size.** A JSON or NDJSON answer is written a cube at a time, so no
  size of model makes it one string; read it as a stream.

### Row-sets

`POST /cubejs-api/v1/row-set` `{ query }` answers a query's rows before Cube
aggregates them, as SQL for its data source to run, with each measure's
aggregate over them (`src/rowset.ts`). wechart's engine computes over them
what Cube can't (its Spotfire stages); Cube still evaluates every policy.
- **As `/v1/load`.** The same token, context, folder gate, access policies
  and `queryRewrite`; it needs the `data` and `sql` scopes. The query is
  `/v1/load`'s, without `limit`, `offset`, `order`, `total`, `ungrouped`,
  `calculations` or `compareDateRange` (`400 invalid_row_set`).
- **A row-set** is the query's join ungrouped, with no `GROUP BY`, `ORDER BY` or
  `LIMIT`: one row per joined row. Its columns are the query's dimensions and
  time dimensions (by granularity), every joined cube's primary keys, and the
  value each of its measures' leaves aggregates: a sum's or an avg's column, a
  count's primary key or `sql`, a count_distinct's value, a filtered measure's
  value where its filters hold. A calculated (`number`) measure is its leaves.
  It is built with Cube's legacy planner, in a subclass of the data source's
  dialect: Cube's ungrouped queries give a count as `1`, which loses a
  distinct count.
- **Policies.** Where a policy (or `queryRewrite`) filters the query's rows,
  `policyRowSet` holds the rows it alone lets through: the same columns and
  keys, without the query's filters, segments and date ranges. The query's
  rows are among them, by their keys. With no such filter, it is left out.
  `security` is `{ denied, masked }`, as a dry run reports it; a masked key
  is refused (`masked_key`).
- **Measures.** Each requested measure is `{ sql, overLeaves, multiplied, key?,
  leaves }`:
  - `sql` is its aggregate over the row-set's columns, Cube's own where no leaf
    is `multiplied`;
  - each leaf is `{ member, alias, sql, multiplied, key? }`. A leaf is
    `multiplied` where the join repeats its cube's rows and its aggregate
    would count them again (a sum, an avg, a count of values): aggregate it
    over its rows with each `key` once;
  - `overLeaves` is the measure over its leaves' aggregates, each a column
    named by its leaf's alias.
  - Refused with their reasons (`unsupported_measure`, `refusals`): multi-stage,
    rolling window, running total, count_distinct_approx and rank measures; a
    `number`, `number_agg`, `string`, `time` or `boolean` measure that reads no
    other measure, as its own SQL aggregates and it has no value per row (one
    over other measures, `{total} / {count}`, is answered); and a measure that
    reads one of these.
- **Refused too:** a cube with no primary key in the join (`no_primary_key`),
  and a query that would read a pre-aggregation (`pre_aggregation`).
- **Answer:** `{ dataSource, dialect, rowSet: { sql, params }, policyRowSet?,
  aliasToMember, keys: { cube: [alias] }, measures, security }`. Through a view,
  keys and leaves are the view's members where it includes them.

### Connections

A model's data sources are pushed to xcube as **connections**, and served to
Cube without a restart. Their secrets are sealed by the client's browser to
xcube's credential key, so the client stores them and can't open them.

**Drivers.** `postgres`, `redshift`, `mysql`, `snowflake`, `bigquery`, `mssql`,
`oracle`, `dremio`, `duckdb`, `clickhouse`, `trino` and `athena`, through Cube's own drivers,
and `engine`, wechart's in-memory engine, `hive` (Apache Hive and Spark's
Thrift server), `impala` (Apache Impala), and `teradata`, `db2` and `tdv`
(Teradata, IBM Db2 and TIBCO Data Virtualization, over their JDBC drivers,
mounted), through xcube's:

| Driver | Auth methods | Target (what a secret is bound to) |
| --- | --- | --- |
| `postgres` | `password`, `client-certificate` | host, port, ssl, sslRejectUnauthorized, sslCa |
| `redshift` | `password` (Cube's driver takes IAM from its environment only) | host, port, ssl, sslRejectUnauthorized, sslCa |
| `mysql` | `password`, `client-certificate` | host, port, ssl, sslRejectUnauthorized, sslCa |
| `snowflake` | `key-pair`, `oauth`, `password` | account, region, warehouse |
| `bigquery` | `service-account` | projectId |
| `mssql` | `sql-login`, `ntlm`, `entra-service-principal` | host, port, encrypt, trustServerCertificate |
| `oracle` | `password` | connectString, database, host, port |
| `dremio` | `token`, `password` (Software only) | host, port, url, ssl |
| `duckdb` | by `kind`: `s3` takes `access-key`, `pod-role`; `motherduck` takes `token`; `volume` takes `none` | kind, s3Location, region, endpoint, ssl, database, path |
| `clickhouse` | `password` | host, port, ssl |
| `trino` | `password`, `jwt` | host, port, sslRejectUnauthorized, sslCa |
| `athena` | `access-key`, `pod-role` | region, workGroup |
| `engine` | `service-token` | baseUrl, sslRejectUnauthorized, sslCa |
| `hive` | `username` (SASL PLAIN, a placeholder password), `password` | host, port, ssl, sslRejectUnauthorized, sslCa |
| `impala` | `none` (NOSASL), `username`, `password` (LDAP) | host, port, ssl, sslRejectUnauthorized, sslCa |
| `teradata` | `password` (`logmech` TD2 or LDAP) | host, port, logmech, ssl, sslRejectUnauthorized, sslCa |
| `db2` | `password` | host, port, ssl, sslRejectUnauthorized, sslCa |
| `tdv` | `password` (in its `domain`) | host, port, domain, ssl, sslRejectUnauthorized |

DuckDB, ClickHouse, Trino, Athena, Hive, Impala, Teradata, Db2 and TDV connections are read-only:
- **Rollups are built in Cube Store only.** A publish refuses a cube on one
  of them with a pre-aggregation built in the source (`external: false`, or
  `original_sql`).
- **A ClickHouse rollup must name an index.** Cube builds its table there
  too, sorted by its first index.
- **Cubes on an `engine` connection take no pre-aggregation at all**, in Cube
  Store or anywhere: the engine is the fast path.
- **`pod-role` is off by default.** It signs in as the Cube pods' own AWS role,
  and needs `XCUBE_ALLOW_POD_ROLE=true`.

**Hive** (`src/connections/hive.ts`) is xcube's driver over the `hive-driver`
package's Thrift client (1.0.1, thrift 0.23), not Cube's deprecated one, for
Apache Hive's HiveServer2 and Spark's Thrift server.
- **Transport.** Binary only, TLS on by default and checked
  (`rejectUnauthorized`, `servername` and `sslCa` set by xcube: the package
  checks nothing by default). No Kerberos and no HTTP transport.
- **Sign-in.** SASL PLAIN: `username` sends the user and the placeholder
  password `anonymous` (HiveServer2 refuses an empty one; a `NONE` server reads
  none), `password` the user's own.
- **Session.** Protocol V10 asked, V6 the oldest taken (older ones answer rows,
  not columns). It opens in the connection's `database`, with
  `hive.variable.substitute` and `spark.sql.variable.substitute` off (a server
  substitutes `${env:…}` into a statement's text, strings included) and
  columns named as selected, not `table.column`.
- **Safety.** Every error of a connection is listened for before it connects;
  connecting and signing in (15 s), each call (60 s) and each fetch (5 min)
  have deadlines; a call is raced against the connection closing, and a
  connection that failed is dropped, never reused (the client doesn't
  reconnect). Statements run asynchronously, their status polled from 50 ms
  to 1 s apart. Each data source has its own pool, of 8 by default.
- **Cells.** Read from the raw column sets: BIGINT from its 64 bits (past 2^53
  as its digits), DECIMAL, DATE and TIMESTAMP as the server's strings, a
  timestamp with local time zone with its offset, binary as `\x` and hex.
- **Cube's SQL.** Its `?` values are written in as literals (HiveServer2 binds
  none), found by Hive's lexer, strings escaped with backslashes and `$` as
  `\u0024`. The dialect (`src/model/hive-dialect.ts`) is Cube's `HiveQuery`
  made to work under Tesseract: backtick names, GROUP BY by expression, LIMIT
  before OFFSET, every granularity as a TIMESTAMP (quarter added), and LIKE
  instead of ILIKE with a pattern that depends on the row, because Hive 4's
  vectorized LIKE ignores a backslash-escaped `%` or `_` in a constant pattern.
- **OFFSET.** Hive before 4 ignores an OFFSET after an ORDER BY (and
  miscounts one after a subquery's), and Spark before 3.4 has none. On those
  (the server's name and version, from GetInfo), a statement ending in a
  top-level `LIMIT n OFFSET m` runs as `LIMIT n + m`, and the driver skips the
  first `m` rows: Cube's queries and the SQL runner's alike.
- **SQL runner.** One `ExecuteStatement` with the run's `queryTimeout`;
  `CancelOperation` stops it. Its parameters are written in as typed
  literals, as Cube's values are (see `POST …/sql`, R12).
- **A sign-in refused.** HiveServer2 closes the connection without a word;
  the driver says the user or password is wrong, or the server signs in
  otherwise.

**Impala** is the same driver (`flavour: 'impala'`), at its HiveServer2 port
(21050 by default). What differs:
- **Sign-in.** `none` is NOSASL, no handshake: an Impala daemon without LDAP
  takes only that. `username` and `password` are SASL PLAIN, for a daemon
  with LDAP (`password`; `username` sends the placeholder, which LDAP
  refuses). Impala closes the connection on a refused sign-in, and on NOSASL
  to an LDAP daemon, and the driver says which it was; SASL PLAIN to a daemon
  without LDAP waits for the connect deadline, which says to use `none`.
- **Session.** No variable substitution to turn off (Impala has none): `${`
  is text. The run's time limit is the statement's `EXEC_TIME_LIMIT_S`
  (Impala ignores `queryTimeout`).
- **OFFSET** works on every version: no rows are skipped by the reader.
- **Cube's SQL.** Values are written in as literals, found by Impala's lexer
  (a backslash escapes in a backtick name). The dialect
  (`src/model/impala-dialect.ts`) is xcube's own on `BaseQuery` (Cube has
  none), for Tesseract and the legacy planner: backtick names,
  `DATE_TRUNC` for each granularity but the quarter (`TRUNC(…, 'Q')`),
  `FROM_UTC_TIMESTAMP` for the zone, `INTERVAL n unit` one unit at a time,
  `CONCAT` (`||` is Impala's OR), `NDV` for an approximate count distinct,
  and ILIKE with a pattern that depends on the row: Impala matches a
  constant `%…%` pattern as a substring, its escape included, so `'%\%%'`
  finds no `50%`.
- **Cube's type.** Cube looks a data source's type up by name (its queue's
  concurrency) and has no `impala`: xcube adds it to Cube's list
  (`src/connections/impala-type.ts`), resolving to its dialect.
- **A dropped connection.** A statement whose connection drops runs on until
  Impala sees its client gone (`idle_client_poll_period_s`, 30 s by default).

**JDBC** data sources (Teradata, Db2 and TDV) run on a JVM in Cube's own process, over
node-java (built into the image for each architecture against its JRE, 21)
and xcube's helper (`jdbc/src`), never Cube's JDBC driver
(`src/connections/jvm.ts`, `src/connections/jdbc.ts`).
- **Jars.** The image holds no vendor jar. Each is mounted under
  `XCUBE_JDBC_DRIVERS_DIR`, one directory per type (`db2/`), read once at
  start: every jar found is on the classpath, and each is logged with its
  size and SHA-256 (`xcube: jdbc driver jar`). A type is available when one
  of its jars holds its driver class (`com.teradata.jdbc.TeraDriver`,
  `com.ibm.db2.jcc.DB2Driver`, `cs.jdbc.driver.CompositeDriver`), read
  from the jar's directory of entries. Nothing is ever downloaded. Where a
  type isn't available, a connection test, a stored connection, a SQL run or
  an export on it answers `503 driver_unavailable`, with a `reason` naming
  the type and the directory, never what is in it; `GET …/drivers` says so.
- **The JVM** starts with the first JDBC connection, so a deployment that
  opens none has none. Its options are xcube's alone, none from a data
  source: `-Xmx` (`XCUBE_JDBC_MAX_HEAP_MB`), `-Xrs` (Node keeps its signal
  handlers), `-Duser.timezone=UTC`, UTF-8, no perf file, and the temporary
  directory for anything it writes, so it runs on a read-only root file
  system as user 1000. `XCUBE_JDBC_TRUST_STORE`, a PEM bundle, is trusted
  beside the JRE's own CAs for every connection that takes the JVM's default.
- **Connections.** The helper makes each from the driver class itself,
  never through `DriverManager`, with the URL and properties xcube built: no
  `CUBEJS_JDBC_*` or `CUBEJS_DB_*` value reaches one. Each data source has a
  pool of 8; a connection that fails as a connection (SQLSTATE `08…`) is
  dropped.
- **Rows** are read a batch at a time, as JSON the helper writes, each cell
  in the SQL runner's form: a decimal as its digits, an integer past 2^53 as
  its digits, a date `YYYY-MM-DD`, a timestamp as the database holds it (its
  wall time, never moved by a zone), one with a zone with its offset, a time
  `HH:MM:SS[.f]`, bytes as `\x` and hex, `NaN` and infinities as the database
  prints them. A column's `type` is the database's own name (`DECIMAL(31,9)`).
- **Threads.** node-java runs each call that can wait on the database
  (connect, execute, fetch) in Node's thread pool; xcube lets JDBC calls hold
  at most all but four of its threads (`UV_THREADPOOL_SIZE`, 16 in the
  image), the rest waiting their turn, so files, DNS and crypto keep threads
  of their own. A cancel and a close run on a thread of the JVM's own, at
  once, never waiting behind statements running.

**Db2** (`src/connections/db2.ts`) is IBM's driver (`com.ibm.db2.jcc.DB2Driver`,
its jar mounted under `db2/`; z/OS with the customer's licence jar).
- **URL and properties.** The URL names the server and database alone
  (`jdbc:db2://host:port/DATABASE`); every other setting, the user and
  password among them, is a property, so no field can add an option.
  `database` and `currentSchema` can't hold a quote, backtick, `;`, a
  backslash, whitespace, `--`, `/*`, or any of `, = & ? @ : / { }`.
  `currentSchema` is upper-cased. Always `readOnly`, the server's own error
  text (`retrieveMessagesFromServerOnGetMessage`), the login timeout, and a
  socket read timeout past the statement's limit.
- **TLS** on by default: `sslConnection`, the CA written to a file of its
  own (mode 0600, in a directory of its own, removed when the driver is
  released) as `sslCertLocation`, and the host name checked
  (`sslClientHostnameValidation=BASIC`). IBM's driver has no setting that
  skips checking the chain: `sslRejectUnauthorized: false` turns off the
  host name's check only. **Without TLS** the user and password are
  encrypted by default (`securityMechanism=9`, AES). A server whose
  authentication type is SERVER accepts only clear text without TLS:
  `securityMechanism: "clearText"` sends the user and password as clear
  text (`securityMechanism=3`), so use it only on a network you trust.
  IBM's driver uses the mechanism it is given and never falls back, so a
  server that refuses it fails the connection test with `ERRORCODE=-4214`.
  The field is `encrypted` or `clearText` (empty means `encrypted`;
  anything else is refused). It is ignored with TLS. The password is sealed
  to it, so changing it means entering the password again. It is not part of
  the connection's identity.
- **Cube's SQL.** Values are written in as literals (a string's quote
  doubled; Db2's strings have no other escape), found by Db2's lexer. The
  dialect (`src/model/db2-dialect.ts`, Db2 LUW 11.1 and later) is xcube's own
  on `BaseQuery`: `OFFSET n ROWS FETCH FIRST m ROWS ONLY`, GROUP BY
  expressions (Db2 groups by no ordinal), `TRUNC_TIMESTAMP` for each
  granularity (a week from Monday), `FROM_UTC_TIMESTAMP` for the zone,
  labeled durations (`+ 3 MONTHS`), Cube's ISO timestamps read with a space
  for `T`, and LIKE on both sides lowered for ILIKE. A zone that isn't an
  IANA name is refused: Db2 would answer UTC's value for it unchanged. No
  approximate count distinct.
- **Catalog.** `SYSCAT.SCHEMATA`, `SYSCAT.TABLES` and `SYSCAT.COLUMNS`,
  tables, views, MQTs and nicknames, Db2's own schemas (`SYS…`, `NULLID`,
  `SQLJ`, …) left out.
- **Cube's type.** Cube has no `db2`: xcube adds it to Cube's list
  (`src/connections/db2-type.ts`), as for Impala.
- **SQL runner.** A connection of the run's own, read-only as the driver
  makes it, the statement prepared (one per execute) with its `?` bound, and
  `setQueryTimeout`; a timeout is the driver's `SQLTimeoutException` or
  SQLCODE -952 at the limit. A cancel is `Statement.cancel`.
- **Not run against a server here**, at the user's decision until there is
  one to name; the JVM, the helper, the session's cancel and the cells are
  run in the image against PostgreSQL's JDBC driver (`test/image/jdbc.js`).

**Teradata** (`src/connections/teradata.ts`) is Teradata's driver
(`com.teradata.jdbc.TeraDriver`, its jar mounted under `teradata/`).
- **URL.** A list of parameters, `jdbc:teradata://host/NAME=value,…`, of
  xcube's names alone: `DATABASE`, `LOGMECH` (`TD2` or `LDAP`), `TMODE=ANSI`,
  `CHARSET=UTF8`, `LOGON_TIMEOUT`, and `STRICT_NAMES=ON`, so a name the
  driver doesn't know fails the connection rather than being ignored. With
  TLS (on by default, port 443) `HTTPS_PORT`, `SSLMODE=VERIFY-FULL` (`REQUIRE`
  with `sslRejectUnauthorized: false`) and the CA as `SSLCA`, a file of its
  own; without, `DBS_PORT` (1025), `SSLMODE=DISABLE` and `ENCRYPTDATA=ON`.
  The user and password are properties. `database` can't hold what
  separates parameters (`,` `=` `/` `'` …).
- **No read-only session** (`setReadOnly` does nothing): the check and a
  login with `SELECT` only. Its check refuses, beyond writes and their
  abbreviations (`INS`, `UPD`, `DEL`): `SELECT AND CONSUME`; `WRITE_NOS`,
  `READ_NOS` and `SCRIPT`; QueryGrid's `FOREIGN TABLE` and `name@server`;
  `EXEC`, `EXECUTE` and `CALL`; and a leading `LOCKING` (or `LOCK`) other than
  `FOR ACCESS` or `FOR READ`. `SEL` is SELECT; `EXPLAIN` doesn't run the
  request, and runs.
- **Cube's SQL.** Values written in as literals (a quote doubled; a boolean
  as 1 or 0). The dialect (`src/model/teradata-dialect.ts`): `TOP n`, an
  offset as `QUALIFY ROW_NUMBER() OVER (ORDER BY …)` (Tesseract only; the
  legacy planner refuses an offset), ORDER BY expressions and only on a
  statement with a limit (Teradata refuses one in a subquery), each
  granularity as a `TIMESTAMP(0)` (`TRUNC` cast, an hour and a minute through
  `TO_CHAR`), `ADD_MONTHS` and intervals of up to 9,999, predicates for
  true and false, LIKE lowered for ILIKE. **A time zone other than UTC is
  refused** with a time dimension: Teradata names its zones its own way, and
  no conversion is guessed until a server shows one across a daylight-saving
  change.
- **Catalog.** The X views (`DBC.DatabasesVX`, `TablesVX`, `ColumnsVX`): what
  the user may access, Teradata's own databases left out, type codes named.
- **SQL runner.** `setQueryTimeout`, whose abort is read as the timeout at
  its time (error 3110); a Boolean parameter is refused
  (`parameters_unsupported`, `teradata_boolean`); a `?` text, a number
  `CAST(? AS DECIMAL(38, s))`, a date `CAST(? AS DATE FORMAT 'YYYY-MM-DD')`,
  a date and time `CAST(? AS TIMESTAMP(6))`; 2,048 values a statement.

**TDV** (`src/connections/tdv.ts`) is TIBCO Data Virtualization's driver
(`cs.jdbc.driver.CompositeDriver`, its jar mounted under `tdv/` from the
customer's own install).
- **URL.** `jdbc:compositesw:dbapi@host:port?…` with xcube's properties
  alone: `domain` (`composite` by default, or an LDAP domain), `dataSource`
  (the published data source), `encrypt`, `validateRemoteCert` and
  `validateRemoteHostname` (both on with TLS: TDV's driver checks neither
  unless asked), `connectTimeout` (seconds) and `requestTimeout`
  (milliseconds, the statement's limit on the server). Never a trace file,
  another way of signing in, or a weaker TLS setting. `domain` and
  `dataSource` can't hold `?` `&` `=` `@` `:` `/` or whitespace. Its CA is
  the deployment's (`XCUBE_JDBC_TRUST_STORE`): TDV's driver reads only the
  JVM's trust store.
- **No read-only session** (`setReadOnly` throws): the check and an account
  with Read and Select only. Its check refuses any `{` (its `{OPTION …}`
  hints, which can ship rows to a source's temporary tables, and JDBC
  escapes), `CALL` and `EXECUTE`, and a procedure in a FROM or JOIN
  (`FROM proc(1) p`, a path's too): a procedure can write, run Java, or reach
  elsewhere. A published procedure an information link reads from is
  refused so too.
- **Cube's SQL.** Values written in as literals. The dialect
  (`src/model/tdv-dialect.ts`): `TOP n`, or `OFFSET … FETCH NEXT` with an
  offset, `TRUNC` for a week (`IW`) and a quarter and `DATE_TRUNC` for the
  rest, `TZCONVERTOR` for an IANA zone, `TIMESTAMPADD`, LIKE lowered for
  ILIKE; no function TDV only pushes to a source.
- **Catalog.** The driver's DatabaseMetaData: a published catalog is part of
  each schema's name, `catalog.schema`. A table export takes `catalog` to
  name a table in one: `"catalog"."schema"."table"`.
- **SQL runner.** `requestTimeout` is the limit (TDV documents no
  `setQueryTimeout`; xcube sets it where the driver takes it); a `?` text,
  `CAST(? AS DECIMAL(38, s))`, `DATE`, `TIMESTAMP`, `BOOLEAN`.

**Neither is run against a server**: none is reachable (Teradata's is a VM
behind a registration, TDV's a licensed build). Their URLs, checks,
parameters and dialects are tested as text (`test/unit/teradata-tdv.test.ts`),
and the session they share with Db2 in the image (`test/image/jdbc.js`).

**DuckDB** runs in Cube's own process, one instance per connection (`src/connections/duckdb.ts`).
- **Kinds.**
  - `s3`: Parquet and other files under one `s3Location`, read with a
    temporary secret scoped to that prefix.
  - `motherduck`: one database the token's owner owns, in SaaS mode
    (`saas_mode`, `attach_mode=single`), so no local file or other database
    is reachable. A shared database can't be attached this way.
  - `volume`: one DuckDB file, opened read-only. It must be under one of
    `XCUBE_DUCKDB_VOLUMES`, after links are followed.
- **Set-up.** Each instance is opened in steps, and one that fails names
  its step (`DuckDB set-up failed at <step>: …`, secrets taken out): `volume`,
  `open`, `limits`, `source`, `extensions`, `allowed_directories`,
  `external_access`, `lock`, `readback`.
  - Extensions are neither installed nor loaded once it is open, and never
    downloaded: the image carries the ones it needs, for its own platform
    (`XCUBE_DUCKDB_EXTENSION_DIRECTORY`).
  - Persistent and unredacted secrets are off from its opening (DuckDB
    refuses to change them once a secret is made).
  - An S3 instance keeps no external file cache
    (`enable_external_file_cache` off), so each query reads its objects as
    they are: a cached entry left by an overwrite during a read can fail every
    later read ([duckdb-httpfs#338](https://github.com/duckdb/duckdb-httpfs/issues/338)).
  - `allowed_directories` is the S3 prefix, or nothing; then
    `enable_external_access` is off and the configuration locked.
  - `readback` reads every setting back, and a value not as set fails it.
  - The connection test's `connect` also checks that `glob('/*')` is refused
    (`guard`), then reads the source: the S3 prefix, the MotherDuck database
    by name, or the file's tables.
- **Limits.** Each instance has the pod's `XCUBE_DUCKDB_*` limits. At most
  `XCUBE_DUCKDB_MAX_OPEN` are open in a pod; past that, the least recently
  used idle one is closed, and a query waits for one to come free (30 s, or a
  SQL run's own time cap). `GET /v1/semantic/duckdb` answers `{ open, max,
  busy, waiting }`.
- **What the lock leaves.** A statement can still write to the instance's
  own temp directory (`COPY … TO`): DuckDB allows its temp directory to spill
  to, and to `COPY` into alike. It is the instance's alone, and wiped when it
  closes. **It isn't capped:** `max_temp_directory_size` bounds DuckDB's
  spills, not the files a `COPY` writes, so until the instance closes a
  model's `COPY` can fill the disk under `XCUBE_DUCKDB_TEMP_ROOT`. A known,
  accepted gap.
- **`pod-role` credentials** are taken when an instance opens. One within
  10 minutes of their expiry is closed when idle, and opened again.

**wechart's engine** is a service of its own (`src/connections/engine.ts`),
holding wechart's tables in DuckDB. Cube compiles for it with its DuckDB
dialect; xcube's driver carries one statement and its values per call, with
the connection's service token as `Authorization: Bearer …`, under its
`baseUrl`:
- `POST /v1/query` `{ sql, params, queryId, timeoutMs, requestId?, maxRows? }`
  answers `{ columns: [{ name, type }], rows: [[…]] }`, each cell as Cube's
  DuckDB driver gives it (numbers as strings, dates and timestamps as ISO 8601
  UTC), and rows as objects by column name to Cube. An error is non-2xx
  `{ error, code }`, which reaches Cube with its message and code, and the
  client of `/v1/load` (and of the other routes on Cube's queue) as `{ error,
  engineCode }`: the code rides on the message through Cube's queue, which
  keeps an error's message alone (`[engine code: …]`, taken off again by the
  gateway). xcube's own refusals have codes too: `timeout` (no answer 5 s past
  `timeoutMs`), `cancelled`, `answer_too_large`, `bad_answer`. The Cube
  request id goes as `requestId` and `X-Request-Id`. Only the SQL runner sends
  `maxRows`, one past its cap.
- `DELETE /v1/query/{queryId}` stops a query: on Cube's cancel, on a SQL
  run's, and when no answer has come 5 s past its `timeoutMs` (ten minutes
  unless a SQL run sets its own).
- `GET /v1/health` answers 2xx when it serves. The connection test's `connect`
  asks it, then runs `SELECT 1 AS ok` with the token.
- The catalog (introspection, the connection test's `schemas`) is read with
  `information_schema` statements through `/v1/query`.
- An answer over 512 MB is refused. `baseUrl` is `https://`; `http://` only
  with `XCUBE_ENGINE_ALLOW_HTTP=true`, as the token would cross in the clear.
- A cube's refresh key on it (wechart's `SELECT sf_table_version('<table id>')
  AS refresh_key`), once expired, is read again before a request it keys is
  answered (`waitForEngineRefreshKeys`, `src/server.ts`): on Cube's default
  path, one request would be answered on the old value while it renews
  (`skipRefreshKeyWaitForRenew`). Other connections keep Cube's way. The
  refresh worker sends each cube's refresh key once a cycle, when expired.

**Zoneless time dimensions, on DuckDB.** Cube takes every `time` dimension's
value as UTC and converts it to the query's `timezone`, with no per-member way
not to: a DATE `2024-01-15` comes back as `2024-01-14T16:00` in
`America/Los_Angeles`. A `time` dimension marked
`meta: { wechart: { engine: { zoneless: true } } }` holds a wall-clock value
instead (a DATE, or a TIMESTAMP with no zone), and keeps it: on `duckdb` and
`engine` connections, xcube's DuckDB dialect reads its SQL as the instant at
which the query's zone shows that value (`timezone('<zone>', CAST(… AS
TIMESTAMP))`), so Cube's conversion gives the value back. Its granularities,
date ranges and filters fall on its own day, on both planners (`/v1/load` and
row-sets). A view's member reads its cube's, marked there. Unmarked time
dimensions are converted as Cube does. The engine's sessions run in UTC, as
Cube's DuckDB dialect reads a zoneless value cast to `TIMESTAMPTZ` in the
session's zone.

**A time series from the data, on DuckDB.** A rolling window or a time shift
with no date range is answered over the periods from the data's first to its
last, as Cube does on Postgres, on `duckdb` and `engine` connections and a
`duckdb` data source of Cube's environment. Cube's own DuckDB dialect refuses
it ("Date range is required for time series"): it has neither of the templates
Tesseract builds a series with. xcube's subclass adds them
(`src/model/dialects.ts`), set through `dialectFactory`; a `dialectFactory`
in cube.js comes first. Only Tesseract, Cube's default planner, plans this;
custom granularities still need a date range, as on Cube's base dialect.

A target includes how the driver checks the server, so a secret must be
entered again to turn verification off, as to change the host. Snowflake,
BigQuery and Oracle have no such setting: the first two always verify, and
Oracle's is in its `connectString`. The fields of each are in
`src/connections/drivers.ts`. xcube builds each
driver's config itself and sets every key, so nothing of Cube's own
`CUBEJS_DB_*` or libpq (`PG*`) environment reaches a connection:
- no host, user, password, token or credentials file;
- no export bucket, whose AWS keys Redshift would send to the host;
- no IAM or ambient Google credentials.

The image's CI check builds every driver under a poisoned environment
(`test/image/drivers-env.js`). It fails on any poisoned value in a driver,
and on any of the connection's own fields or secrets that doesn't reach it.
Pool sizes and timeouts still come from the environment.
- **Empty secrets are refused:** a driver would fill them from its environment.
- **BigQuery takes only a service-account key.** It is rebuilt from its
  plain fields, as Google's other credential types read files or call URLs of
  their own.
- **BigQuery's constructor checks `CUBEJS_DB_EXPORT_BUCKET_TYPE`** against
  its own types. An environment naming, say, `s3` stops BigQuery connections
  from building.
- **Cube's TLS settings are out of sight** while a Postgres, Redshift or
  MySQL driver is built (`CUBEJS_DB_SSL` and `CUBEJS_DB_SSL_*`, a data
  source's too). Cube's driver reads them, and the files they name, before
  the connection's own TLS replaces them.

**Credential keys.**
- **The key.** xcube holds X25519 private keys, one file per key in
  `XCUBE_CREDENTIAL_KEY_DIR`: `<kid>.pem` and `<kid>.check`, its sample
  credential. The kid is the key's RFC 7638 thumbprint.
- **At start** each key must be X25519, match its kid, and open its sample,
  or xcube doesn't start. Mount the Secret into every Cube process: API
  instances and the refresh worker.
- **Making one.** `xcube-keygen <dir>` makes a key and prints the public JWK
  the client seals to; `xcube-keygen <dir> <key.pem>` makes the files for an
  existing key, e.g. one from `openssl genpkey -algorithm X25519`.
- **Losing every key** means entering every secret again.
- **Sealing, scheme v1** (the client's `research/credential-sealing.md`):
  - HPKE (RFC 9180) base mode, DHKEM(X25519, HKDF-SHA256), HKDF-SHA256,
    AES-128-GCM, with `info` `wechart/data-source-secret/v1`;
  - the AAD is `["wechart/data-source-secret/v1", driver, field, [[targetKey, value], …]]`,
    with the target keys sorted and the values as strings;
  - the plaintext is padded to 256 bytes;
  - each envelope is `{ v: 1, kid, enc, ct }`, base64url.

  xcube opens it with its own RFC 9180 code on `node:crypto`. That code is
  checked against RFC 9180's vector A.1 and against `hpke` 1.1.7, the
  client's library.
- **A secret opens only for the connection it was sealed for.** xcube computes
  the binding from the connection it is about to use, so an envelope moved to
  another host, field or driver doesn't open.

**Serving.**
- **Drivers.** Cube asks `resolveDriver` for a data source's driver.
  - A model's connection gets a stable xcube driver, with Cube's own driver
    for it behind it, once it has connected.
  - A connection changed to the same target (a new password) is built and
    tested, then swapped in. Changes go one at a time and never back to an
    older version. Running queries finish on the old driver, which is
    released once idle. A failure keeps the old one. A change of target is
    served as a new epoch instead (below).
  - **Changed in place (AC-161).** A connection's identity is what it reaches
    and as whom: its driver, auth method and fields (how the server is
    checked, such as `ssl`, left out), and the revisions of secrets that say
    who connects (a service-account key, an OAuth or Dremio token). A new
    password for the same user keeps it, and is only swapped in. A new host,
    database, user or key holder is another identity. No query is then given
    a result or rollup of the old one:
    - **A base identity.** Each connection's first identity served is
      recorded as its base, once for every instance (`connection_bases`). It
      is kept when the connection or its model is dropped. While a connection
      has its base identity, its cubes keep the names and rollup tables they
      have: nothing is renamed or rebuilt, at an upgrade or otherwise
      (AC-328). Only that target's rows are ever built into those tables.
    - **Cube's environment.** A data source cubes use with no connection,
      served by Cube's environment (`CUBEJS_DB_*`), has the environment's
      target as its base: in a model with connections, only `default`,
      which alone may fall back to it. A connection later stored under its
      name keeps the cubes' names only if it reaches the same place: the
      same host, port, database and user, for Postgres, Redshift and MySQL.
      Otherwise, and for other drivers or a `driverFactory` in cube.js, it
      is a move. The other way, a base keeps where it reaches: once its
      connection is dropped, the environment serving the data source is at
      its base where it reaches the same place, and a move elsewhere.
    - **An epoch.** A revision is served over its connections' identities,
      its *epoch*: its key names it (`<app id>~<epoch>`), and its requests run
      on an orchestrator of that epoch alone. Each cube on a connection moved
      from its base, its own or inherited, is aliased by a hash of its name and
      identity. So its SQL, Cube's cached results and its rollup tables are
      that target's only, and a compile of one epoch never runs on another's
      drivers. Moved back to its base, a connection's cubes have their own
      names and tables again.
    - **A change of identity is a new epoch.** Each instance compiles the
      revision over it, only the modules holding that connection's cubes, as
      it would a new revision. It switches to it, and the old epoch retires
      after its grace, with its orchestrator and drivers. Instances that miss
      the notification find it at the next poll.
    - **New settings that don't connect** still switch: queries fail, and
      report `failed`, rather than answer from the old target. If the revision
      can't be compiled over them, it stays served over the old ones and the
      model reports `failed` (`GET …/revision`). A request pinned to an epoch
      no longer served answers `503`, to be sent again.
    - **An instance still switching:** a query of the old epoch that needs a
      driver for a connection this instance has already read as changed, but
      doesn't serve over yet, answers `503` with `Retry-After: 2` and
      "Connection … changed to new settings on this instance; try again".
      Sent again once the instance has switched, it is answered over the new
      settings.
    - **Epochs share their model's rollup schema,** so an orchestrator of an
      epoch no longer served drops none of its tables. The current one's
      clean-up drops them: with Cube's default,
      `CUBEJS_DROP_PRE_AGG_WITHOUT_TOUCH=true`, it keeps only the tables its
      own orchestrator touched, once its refresh cycle has ended. So a
      connection moved back to its base finds its cubes' tables gone, unless
      it moved back before then, and they are built again. With `false`, Cube
      keeps the newest table of each name, and they serve again at once.
    - **Rollups are built again** from the new target by the refresh worker.
      Until one is, a query that would use it answers Cube's "No
      pre-aggregation partitions were built yet", as after any publish that
      changes a rollup. Queries that don't use one answer from the new target
      at once.
    - **File sets:** only YAML files are aliased. A JavaScript, Jinja or
      Python cube keeps its alias, so its rollups renew on their refresh keys;
      its results are still its epoch's own.
    - **Upgrading to this:** a connection's identity at its model's first
      activation is its base, so nothing is renamed. Tables under the
      original names are taken to be that target's. One changed in place
      before `c561077b94`, whose tables were built from its old target, keeps
      them until its refresh keys renew them.
    - **From an xcube that aliased every cube on a connection** (`c561077b94`
      to `8d08fac20c`), cubes go back to their own names, and their rollups
      are built again. Tables from before `c561077b94` are normally gone by
      then, with Cube's default clean-up (above); with
      `CUBEJS_DROP_PRE_AGG_WITHOUT_TOUCH=false` they may remain, and serve
      again. Upgrade the refresh worker first, so they are built when the API
      instances look for them.
  - A removed connection's driver refuses calls, and serves again if the
    connection is pushed again.
  - Errors from a connection's driver reach Cube with its secrets taken out.
  - Releasing an orchestrator releases these drivers, but `/livez` doesn't
    test them.
  - **A pool can't spin on a failing create.** Cube's drivers over
    `generic-pool` (Oracle, MySQL) create again at once for a request still
    waiting when a create fails. A create that fails without I/O (Oracle's
    thin driver refusing a connect string it can't read, such as Spotfire's
    `host:port:SID`) would loop without yielding, starve every timer, and
    fill the heap until Node runs out of memory. xcube answers each failed
    create only after a delay (250 ms, doubling to 5 s, reset by a
    success), so the pool's acquire timeout ends the request after a few
    attempts. A connection test or a driver build then fails with the
    create's own error (`NJS-515: … easy connect …`), not the pool's
    timeout. Oracle takes `host:port/service_name`, or a `(DESCRIPTION=…)`
    with `(CONNECT_DATA=(SID=…))` for a SID.
  - Any other data source is `cube.js`'s `driverFactory`, which must return
    configs, not drivers, or Cube's from its environment.
- **Orchestrators.** A model with connections has its own orchestrator
  (drivers, queues, caches), so models never share a data source's name.
  Models without connections share Cube's, as before.
  - Cube keeps at most 100 orchestrators, so keep the models with connections
    on one process under that.
- **Pre-aggregation schemas.** Every model has its own,
  `<schema>_<model>_<hash of the id>`, fixed whatever its connections, since a
  compiled model keeps its schema. Upgrading to this makes each model's
  rollups build once more.
- **Names and the environment.**
  - A data source's name is one per model, in any case, and never changes
    (R71). Its grammar is an item's, without the reserved words. `default`
    is the root's alone (`400 default_outside_root`).
  - Keep `CUBEJS_DATASOURCES` unset: Cube refuses names it doesn't declare.
  - Of a model with connections, only `default` may be Cube's from its
    environment when it has no connection: any other name is refused.
  - A model without connections uses Cube's environment for every name, as
    before.
- **A connection's driver can't change** (`409 driver_change`): Cube fixes a
  data source's SQL dialect when it compiles.

**Data sources at publish.** In a model with connections, a cube's
`data_source` names a data source by its name, as it is written in the
resolved file.
- **It must be a data source of the model** (`reference`, otherwise).
- **It may be in any folder** (AC-3396): a cube binds it by its name, its
  own or inherited through `extends`, wherever it is stored, and keeps it
  through any folder push or data source move. Who may use a data source is
  the client's to check. (Until AC-3396 it had to be in the cube's folder or
  an ancestor, refused as `data_source_range`.)
- **A cube naming none uses the root's `default`**, which is Cube's default.
  A cube that `extends` another inherits its parent's.
- A connection a published cube uses can't be dropped (`409 in_use`, naming
  the cubes, by name). For the root's `default`, that is every cube naming none.
- **Another binding is another alias.** Cube keys cached results by their SQL
  and names rollup tables by the cube's alias, neither by data source. So a
  cube bound to a data source other than Cube's default gets an SQL alias that
  names it, and a cube published again onto another data source is answered
  from it at once, and builds its rollups there, never serving the old one's.
  - A cube on the root's `default` keeps its alias as before. An alias the
    author wrote is kept at publish. A cube on a stored connection moved from
    its base identity is served under an alias of that identity instead (see
    Serving).
  - A cube that `extends` another is aliased by the data source it inherits,
    and always has an alias of its own: otherwise Cube gives it its parent's.
    When a parent is published onto another data source, each child that
    isn't published with it gets its new alias in the same publish, and
    nothing else: its bindings stay as published.
  - Aliases are worked out for every item at each publish, so a cube from
    before this that is due another alias gets it at the model's next publish.
    Its rollups rebuild once then.
  - A connection changed in place, the same name aimed elsewhere, is served
    as a new epoch (see Serving, "Changed in place").
- **Data sources, folders and publishing don't interleave.** They all take the
  model's lock.
  - A drop checks its users at the current revision, and is taken only while
    that revision is still current.
  - A publish is stored only while the model's data sources (by name and
    folder) and, for a changeset, its folder tree are as it was checked
    against. Otherwise it answers `409 conflict`, to be sent again.
  - A data source's create, edit or move is checked under the lock against
    what is published.
- In a model without connections, `data_source` is left as written.
- **Introspection** lists a model's connections, so a data source can be
  browsed before any cube uses it.

### SQL runner

Read-only SQL on a model's data source, on one an overlay brings, or on Cube
Store, as Cube Cloud's SQL Runner runs it, for the client's server alone
(routes below). It is raw SQL on the database's tables with the connection's
own credential: the folder gate and access policies don't apply to it. Who may
run it is the client's call.

**Read-only, in layers.** Only the connection's own grants make it certain; on
top of them:
1. **The check** (`src/sql/classify.ts`). A statement runs only if it is one
   `SELECT` (with `WITH` and set operations) or an `EXPLAIN` without
   `ANALYZE`.
   - Refused anywhere in it: `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `UPSERT`
     and `INTO` (data-modifying CTEs, `SELECT … INTO`, `FOR UPDATE`), and
     `FOR SHARE`. So is a name spelled as one of them, unless quoted.
   - Refused per database: the functions that act outside a read-only
     transaction (PostgreSQL's `pg_terminate_backend`, `dblink`,
     `set_config`, `pg_read_file`, `query_to_xml` and the like; MySQL's
     `LOAD_FILE`; Snowflake's `SYSTEM$` functions; BigQuery's
     `EXTERNAL_QUERY`; SQL Server's `OPENROWSET`, `OPENQUERY` and lock hints;
     Oracle's `UTL_` and `DBMS_` packages but `DBMS_XPLAN`, `DBMS_LOB` and
     `DBMS_RANDOM`; ClickHouse's `url`, `s3`, `file`, `remote`, `mysql` and
     the other functions that reach outside its tables; DuckDB's `query`
     and `query_table`, which run SQL of their own, its logging,
     `checkpoint` and secrets functions).
   - Trino's own statements are refused, by name: `CALL`, `SET SESSION`,
     `RESET`, `USE`, `PREPARE`, `EXECUTE`, `START TRANSACTION`, `COMMIT`,
     `GRANT`, `DENY`, `REFRESH`, `ANALYZE`, `TRUNCATE`, `COMMENT`, `EXPLAIN
     ANALYZE`; so are its `query` and `raw_query` table functions, which send
     their SQL to a catalog's own database, and a `WITH SESSION` prefix: the
     runner sets the session.
   - Athena's are Trino's, and `UNLOAD`, which writes a result to S3.
   - Hive's and Spark's (one dialect: a statement passes both readings):
     `TRANSFORM`, `REDUCE` and `MAP … USING`, which run a script of the
     server's; `reflect`, `reflect2`, `java_method`, `try_reflect` and
     `in_file`; a file read as a table (``parquet.`/data/x` ``); Spark's pipe
     syntax `|>`; `EXPLAIN ANALYZE` and `EXPLAIN REOPTIMIZATION`, which run
     the statement; hints (`/*+ … */`); Spark's raw strings (`r'…'`), which
     Hive reads otherwise; a `--` comment ending in a backslash, which Spark
     continues onto the next line; and `${` anywhere, strings and comments
     included, which a server with variable substitution on replaces with
     its environment (`${env:…}`) or settings before parsing. A backslash in
     a backtick name is a character, as on both.
   - Impala's: its hints, in every form (`/*+ … */`, `/* +… */`, `-- +…`
     and `[SHUFFLE]`-style brackets); `INSERT` or `UPSERT` after a `WITH`.
     Its `SET`, `USE`, `REFRESH`, `INVALIDATE METADATA`, `COMPUTE STATS`,
     `LOAD DATA`, `:SHUTDOWN()`, `ALTER` and `COMMENT` are statements, refused
     as anything but a read is. It reads a backslash in a backtick name as an
     escape (`` `a\`; drop table t` `` is one name), and a doubled quote as
     two strings, never as a quote.
   - Teradata's and TDV's: see their connections above.
   - Db2's: a data-change table reference (`FINAL TABLE`, `NEW TABLE`,
     `OLD TABLE`); a sequence's `NEXT VALUE FOR` and `PREVIOUS VALUE FOR`
     (`NEXTVAL`, `PREVVAL`); `EXTERNAL` (a file read as a table); `KEEP …
     LOCKS` and `EXCLUSIVE`; SYSTOOLS' HTTP functions (`HTTPGETCLOB` and the
     like); its Oracle-compatible `UTL_…` and `DBMS_…` modules; and `EXPLAIN`,
     which writes the explain tables. `VALUES` runs as a query. A comment is
     read nested and not.
   - ClickHouse's FROM clause calls only `numbers`, `zeros`,
     `generate_series`, `generateRandom`, `values`, `null`, `view`, `merge`,
     `format` and `dictionary`, and a statement's own `SETTINGS` or `FORMAT`
     clause is refused: the runner sets those.
   - It isn't a grammar. It reads the statement as the database's lexer does,
     with its strings, quoted names, comments and dollar quotes, so it checks
     the code the database runs, never text in a string. Where the lexing
     depends on the database's settings (a backslash in a string, nested
     comments), the statement must pass every reading. Anything it can't read
     is refused.
2. **One statement.** A `;` only at the end. PostgreSQL and Redshift run it
   through a cursor (the extended protocol, which takes one statement). SQL
   Server runs a batch without `;`, so a second statement there starts with a
   refused word, or is a second top-level `SELECT`, which is refused too.
3. **A transaction that is always rolled back**: read-only on PostgreSQL,
   Redshift (`BEGIN READ ONLY`), MySQL (`START TRANSACTION READ ONLY`) and
   Oracle (`SET TRANSACTION READ ONLY`). There it also stops a SELECT whose
   function writes. On SQL Server it isn't read-only, but rolled back.
   BigQuery's dry run must call the statement a `SELECT` before it runs.
   ClickHouse runs it with `readonly=2`, so its login must not be at
   `readonly=1` (Cube's own queries set settings too). DuckDB has its
   instance's lock (see DuckDB above). Db2's connection is read-only as its
   driver makes it (`readOnly`). Snowflake, Dremio, Trino, Athena, Hive
   and Impala have the check alone.
4. **A connection of the run's own**, a pool of one, never one Cube serves
   with, dropped afterwards: nothing it sets outlives the run.

What only a SELECT-only login closes: a SELECT calling a function that writes,
on Snowflake (external functions), SQL Server and Dremio; and on Oracle a
function with an autonomous transaction; and on Trino whatever a catalog's
connector does on a read; on Hive and Spark a user's own UDFs, and views
(an operator should also set `hive.server2.builtin.udf.blacklist=reflect,reflect2,java_method,in_file`,
`hive.variable.substitute=false` and SQL-standard authorization); on Impala
a UDF someone created; on Db2 a function that modifies data (a login with
`SELECT` only, and `EXECUTE` on `SYSPROC.ADMIN_CMD` revoked).

**A connection that allows updates loses that guarantee.** A linked run
(`POST …/connections/{name}/linked-run`) runs its steps with the data
source's own login, so the database administrator gives that login the write
grants the steps use. Once it holds them, no run on the connection has a
SELECT-only login under it. Every run but the linked run keeps every layer
above, but on SQL Server and Snowflake the layers then rest on the check
alone, as they do on Dremio and Hive, which have no linked run, wherever their
login can write. On PostgreSQL, Redshift, MySQL and Oracle a read-only
transaction still stands under the check, and on Db2 the run's read-only
connection does. Cube's own
queries on that data source go through Cube's driver, not the SQL runner's
layers, so a model's own SQL there runs with those grants too.

**Caps per run**, sent with each run (R50's by default):
- **Rows** (`maxRows`, 10,000; at most 100,000): read as they come, one past
  the cap, and no further. Oracle's are read from a result set 100 at a time,
  and Dremio's a page of 500 at a time, only to the cap. Trino's a page at
  a time, as Trino sends them, and the query is killed at the cap. Athena's a
  page of at most 1,000 at a time, only to the cap, once the query has finished.
  DuckDB's a chunk of 2,048 rows at a time, only to the cap. ClickHouse's
  `max_result_rows` stops it in whole blocks past the cap. Cube Store answers every row at
  once, so a SELECT there is asked for one past the cap by its own top-level
  `LIMIT`, added or lowered (a subquery would lose its order).
- **Time** (`timeoutMs`, 30 s; at most 10 minutes), stopped on the database:
  PostgreSQL's and Redshift's `statement_timeout`, MySQL's
  `MAX_EXECUTION_TIME` (MariaDB's `max_statement_time`), Snowflake's
  `STATEMENT_TIMEOUT_IN_SECONDS`, SQL Server's `requestTimeout`, Oracle's
  `callTimeout`, BigQuery's `jobTimeoutMs`, ClickHouse's
  `max_execution_time` and Trino's `query_max_run_time` (in whole seconds). Then a clock of xcube's, 2 s
  later, cancels it on the database: Dremio's job through its API, Athena's
  query by its id (`StopQueryExecution`), DuckDB's by an interrupt. Cube Store
  can't stop a query (below).
- **Bytes** (`maxBytes`, 10 MB; at most 100 MB) of the answer's rows as JSON.
- BigQuery takes `maxBytesBilled` too: its job fails, without charge, past it.
  Athena refuses it (`cap_unsupported`): only its workgroup's
  `BytesScannedCutoffPerQuery` caps what a query scans.
- At most `XCUBE_MAX_SQL_RUNS` runs at once on an instance (16 by default; `503 busy` past that).

**A run stopped at its time cap, or cancelled, answers the rows it read
before**, marked `truncated: "stopped"`, beside its `422` and `code`. How many
depends on when the database sends them:
- every row that arrived on PostgreSQL, Redshift, MySQL and ClickHouse, and
  Trino's in whole pages;
- SQL Server's in whole 4 KB network packets: a result smaller than one
  arrives only at its end;
- Oracle's in whole fetches of 100 rows, and DuckDB's in whole chunks of 2,048;
- none on Snowflake, BigQuery, Dremio and Athena while the query runs, since their
  results come only once it has finished, nor on Cube Store. A stop while
  their results are being read keeps those read.

**Cancel.** A run is cancelled by its `runId`, from any instance: the run is
noted in xcube's database while it runs (`sql_runs`), and a cancel for another
instance's reaches it through the notification channel. The statement is
cancelled on the database (`pg_cancel_backend`, `KILL QUERY`, Snowflake's and
BigQuery's cancels, SQL Server's attention, Oracle's break, Dremio's job
cancel, Trino's kill by query id, Athena's `StopQueryExecution`, DuckDB's
interrupt). On ClickHouse the run lets go of its request, which ends the query
there (`cancel_http_readonly_queries_on_client_close`), and tries `KILL QUERY`,
which a SELECT-only login may not. One run per `runId` at a time in a model;
another model's run of the same id is another run.

**Cube Store**: SELECT and EXPLAIN. It holds every model's rollups, and a
model's run reads only its own:
- **Its own rollup schema.** xcube reads each statement's plan (`EXPLAIN`)
  before running it, and refuses it when the plan scans a table outside the
  model's rollup schema (`<schema>_<model>_<hash>`, as Cube names it): `403
  outside_model`, `reason: "cubestore_outside_model"`. A join, a union and a
  subquery are all in the plan. An `EXPLAIN` is held to the same rule.
- **The catalog.** `information_schema` and `system` name every model's
  tables. With `XCUBE_CUBESTORE_CATALOG=all` (the default) a run reads them;
  with `own` they are refused as `outside_model` too, and `GET
  …/cubestore/tables` lists the model's own tables instead.
- Its `system.cache`, `system.queue` and `system.queue_results` are refused:
  they hold Cube's cached results and queued queries.
- Its cache, queue and maintenance commands are refused, as Cube Cloud's
  runner refuses them.
- Cube Store 1.8.15 has no `SHOW TABLES`, `SHOW SCHEMAS` or `DESCRIBE`, and its
  `SHOW CHUNKS` and the like answer every row at once. Read
  `information_schema.tables` and `.columns`, `system.tables`,
  `system.partitions`, `system.chunks` and `system.indexes` instead.
- **Cube Store can't stop a query.** Each query runs in a task of its own.
  - Closing its connection doesn't stop it.
  - Neither its protocol nor its SQL has a cancel.
- **Its timeout ends only part of the work.** Its one limit,
  `CUBESTORE_QUERY_TIMEOUT` (120 s by default), is process-wide, and what it
  ends depends on where the query runs:
  - **On a select worker:** a query over its tables. Its plan has the work
    under `ClusterSend`. Cube Store kills the worker's process at the
    timeout.
  - **On the router:** everything else. That is `VALUES`, its
    `information_schema` and system tables, and any join above a
    `ClusterSend`. The timeout can't stop the router's work: work that never
    yields runs to its end, the timeout with it. Its catalog queries have no
    timeout at all. A cross join of `VALUES` stopped at a 30 s cap computed
    for 37 minutes, and other queries starved.

  xcube reads a Cube Store SELECT's plan (`EXPLAIN`) before running it.
  - **A join its router would run is refused before it runs:** a join not
    under a `ClusterSend`, of `VALUES`, of its catalog, or of a table with
    either. It answers `400 not_read_only` with `reason:
    "cubestore_router_join"`. Without a join, the router's work grows only
    with what it reads (Cube Store 1.8.15 has no table functions or recursive
    CTEs). A huge single expression, such as `repeat('x', 2000000000)`, isn't
    caught.
  - A plan Cube Store can't make fails the run as the query would
    (`query_failed`).

  A run stopped at its time cap, or cancelled, is answered at once, as `422
  timeout` or `cancelled`, with `stillRunning: true` and `endsBy`:
  - `endsBy` is when Cube Store's timeout ends it at the latest (the run's
    start plus `XCUBE_CUBESTORE_QUERY_TIMEOUT`), for a plan whose joins all
    run on select workers;
  - `endsBy` is `null` for one the router runs: nothing bounds it.

  Until Cube Store answers it, the run keeps its connection open, and is
  `stopping` on every instance (`GET …/sql/runs/{runId}`).
  - Its `runId` stays taken.
  - Its note in xcube's database is kept every minute while its instance
    follows it, so it lapses within minutes if that instance stops.
- **When it is `ended`.** It is `ended` once Cube Store answers it. That is
  when its work has ended: a select worker answers once killed, and the
  router only once the work is done.
  - With an `endsBy`, it is also `ended` 5 s past it, by when the worker has
    been killed.
  - Without one, xcube follows it for up to 24 hours.

**Answers.** Each cell is JSON:
- binary as `\x` and hex;
- dates as ISO 8601;
- numbers as Cube's driver gives them: PostgreSQL's `int8` and `numeric`,
  MySQL's `BIGINT` and `DECIMAL`, Snowflake's numbers, every number of SQL
  Server's, ClickHouse's 64-bit integers and decimals, Trino's integers
  past 2^53, and DuckDB's `BIGINT`, `HUGEINT` and `DECIMAL`, as strings;
- DuckDB's dates as `YYYY-MM-DD`, and its `BLOB` as DuckDB's text of it
  (`\x01` for a byte that isn't printable);
- a ClickHouse join's unmatched cells as `null` (`join_use_nulls`);
- Cube Store's values as strings.

A column's `type` is the database's name for it, as its driver reports it
(`int4`, `VAR_STRING`, `NUMBER`), and `null` on Cube Store. `redactedSql` is
the statement with its strings and numbers as `?` and its comments out.

**Logs** name the model, the target, the run id, the outcome, the row count
and the duration; never the SQL or the database's message. The database's
message in an answer has the connection's secrets taken out. It may quote
values from the SQL.

### Admin API

For the client's server alone. The routes are under
`{basePath}/v1/semantic/models/{model}` and take
`Authorization: Bearer <token>`, where the token is either:
- the service credential: an RS256 token signed by one of
  `XCUBE_SERVICE_KEYS`, with `aud: xcube-admin` and `role: service`;
- or one of `XCUBE_ADMIN_TOKENS`.

Cube's own authentication and API scopes don't apply to them, and a user's
token is refused. A model id is 1 to 63 of `a-z`, `0-9`, `_` and `-`.
Errors are `{ "error": "…", "code": "…" }`.

#### `PUT …/snapshot`

Makes the files the model's new current revision, once they compile.

```json
{
  "baseRevision": 41,
  "files": [{ "path": "cubes/orders.yml", "content": "cubes:\n  - name: orders\n…" }],
  "source": { "reason": "publish", "actor": "user:5f2c" }
}
```

- `baseRevision` is the revision the files were based on, `null` for a model
  with none yet.
- A path is ASCII segments ending in `.yml` or `.yaml` (with
  `XCUBE_FILE_TYPES=all`, also `.js`, `.jinja` or `.py`), without `..`. A
  YAML file holding Jinja tags (`{{`, `{%`) is refused unless
  `XCUBE_FILE_TYPES=all`. At most `XCUBE_MAX_SNAPSHOT_FILES` files (50,000),
  4 MiB each.
- The content hash is the SHA-256 of the files sorted by path, as the JSON
  `[{"fileName": path, "content": content}, …]`.

| Status | When |
| --- | --- |
| `201` | Stored as the new current revision: `{ model, generation, revision, created: true, contentHash }` |
| `200` | The same content as the current revision, whatever the base: nothing changes, `created: false` |
| `409` | `conflict`: the base isn't the current revision (`currentRevision`, `currentContentHash`) |
| `422` | `invalid_snapshot`: it doesn't compile (`errors`, `cubeMessage`); nothing is stored |
| `400`, `413` | The request, a path or kind of file (`invalid_path`, `invalid_file_type`, `duplicate_path`), or a limit |
| `503` | `busy` (the compile queue is full; `retryAfterMs`) or `unavailable` (the database) |

Each error is `{ path, line?, column?, kind: "yaml" | "compile", message }`.
Every YAML file's syntax errors are found, with their lines, before
compiling. Cube's own errors are placed in the file defining the cube or view
they name; errors Cube names no file for have `path: null`. `cubeMessage` is
Cube's error as `/v1/meta` would answer it.

#### `PUT …/snapshot?dryRun=true`

Checks the files as an import would, and stores nothing. It can also run
probes: queries whose SQL Cube generates through its own `/v1/sql` code
(scopes, rewrite, access policies), under `securityContext` with the model
claim set.

```json
{
  "files": […],
  "securityContext": { "groups": ["sales"] },
  "probes": [{ "id": "orders", "query": { "measures": ["orders.count"] }, "compare": true }]
}
```

It answers `200` with `{ model, contentHash, currentRevision, sameAsCurrent,
valid, errors, cubeMessage, probes, durationMs }`. Each probe is
`{ id, candidate: { status, error? }, current? }`: `status` `400` is Cube
refusing the query. With `compare`, a probe the candidate refuses is also run
against the current revision (`current`, with its `revision`), to tell a new
refusal from one that already existed. Probes run only when the files are
valid.

#### `PUT …/folders`

Replaces the folder tree, with each folder's allowed groups, and sets security:

```json
{
  "security": true,
  "folders": [
    { "id": "froot", "parentId": null, "allowedGroups": ["g-sales", "g-super"] },
    { "id": "f7k2", "parentId": "froot", "allowedGroups": ["g-sales", "g-super"] }
  ]
}
```

- **The tree** changes nothing Cube serves. It is refused when it would carry
  an item away from what it refers to (R72), checked under the model's lock
  against what is published.
- **`allowedGroups`** is at most 10,000 group names per folder.
  - A folder sent without it keeps what it has.
  - A new folder has none, and neither has a folder that moved to another parent.
  - The same holds for the folders of an items snapshot.
  - With security on, a folder may allow no group its parent doesn't.
- **`security`**, left out, is unchanged; a new model starts with it off.
- **Permissions** apply on every instance as soon as it hears of them, by
  notification or its next poll, with no compile.

It answers `{ model, hash, permissionsVersion, security }`. `permissionsVersion`
goes up only when security or a folder's groups changed.

| Status | When |
| --- | --- |
| `400` | `invalid_folders`: a bad id, a missing root, an unknown parent or a cycle |
| `400` | `invalid_permissions`: with security on, a folder allows groups its parent doesn't (`problems`) |
| `409` | `folder_in_use`: a folder that still holds items or data sources would go (`folders`) |
| `409` | `reference_range`: an item would refer outside its folder's range (`items`, by name) |
| `409` | `mode`: security on for a model holding a file set |
| `409` | `older_instances`: security turned on while an xcube before schema version 4 is connected (`instances`) |

#### `GET …/folders`

The folder tree as xcube holds it, for a client that may have missed a change:

```json
{ "model": "dev", "revision": 42, "security": true, "permissionsVersion": 7, "hash": "…",
  "folders": [{ "id": "fold", "parentId": "froot", "allowedGroups": ["g-sales"], "items": 1, "dataSources": 1 }] }
```

- `items` counts the current revision's items in the folder, and
  `dataSources` the data sources it holds. Either keeps the folder from
  going (`409 folder_in_use`), for `PUT …/folders` and an items snapshot
  alike.
- `hash` is what `PUT …/folders` answers for the same tree.
- `404 unknown_model` for a model xcube doesn't hold.
- **Read on a timer, it costs one row.** Each instance keeps the folders and
  their groups it last read, and reads them again only when the model's
  permissions version or hash moved (any change to a folder, its parent or
  its groups moves them, on whichever instance it was put), or at least every
  10 minutes. Item and data source counts are read as before.

**Catching up.** A client whose tree lost a folder that xcube's still holds
things in (it was deleted while xcube missed it) catches up in this order.
Each step is valid on its own, so a catch-up cut short resumes from the
start:
1. `GET …/folders`.
2. `PUT …/folders` with the client's tree, plus each folder xcube holds
   items or data sources in, under its parent there.
3. `PUT …/connections/{name}` for the client's data sources.
4. `PUT …/snapshot` with the client's items and step 2's tree. The old
   folders' items go.
5. `DELETE …/connections/{name}` for the data sources the client doesn't
   have, unused now.
6. `PUT …/folders` with the client's tree. The old folders go.

#### `PUT …/keys`

Replaces the public keys the model's user tokens are signed with:

```json
{ "version": 7, "issuer": "https://wechart.example", "keys": [{ "kty": "RSA", "kid": "…", "n": "…", "e": "AQAB" }] }
```

- **The set is whole.** Push the next key with the current one, and drop a
  key only after the tokens it signed have expired.
- **`version` only goes up.**
  - A lower one is refused (`409 stale_keys`, with the current `version`), so a
    replica still holding an old set can't undo a newer one.
  - The same version is taken again only as the same set (`200`,
    `applied: false`); otherwise `409 conflict`.
- **Each key** must be:
  - RSA of 2048 bits or more;
  - `alg` `RS256` or absent, `use` `sig` or absent;
  - public members only;
  - named by a unique `kid` that isn't the service credential's.

  Otherwise `400 invalid_keys` or `service_kid`. The set holds 1 to 10 keys.
- **With `XCUBE_EXCLUSIVE_KIDS=true`**, no kid may be another model's: a set
  holding one is refused, and nothing of it is stored: `409 kid_in_use`,
  `{ error, code, model, kids, version }`, `kids` naming the kids taken,
  never which model holds them, `version` the model's stored set's (`null`:
  none). Pushes are checked one at a time across models, so two models can't
  each take one kid at once. A kid two models shared before it was turned on
  is refused in the next push of either.
- **`issuer`**, when given, is the `iss` every user token must carry.
- **From the first push on**, the model takes RS256 tokens only.

It answers `{ model, version, issuer, kids, applied }`.

#### `GET …/keys`

The stored set: `{ model, version, issuer, keys }`, public keys only. `404
no_keys` when the model has none.

#### `PUT …/overlays/{id}`

Stores a workspace's or a proposal's items as an overlay:

```json
{ "upserts": [{ "folderId": "fsales", "name": "orders", "kind": "cube", "yaml": "…" }], "deletes": [], "ttlSeconds": 86400, "baseVersion": 41,
  "connections": [{ "folderId": "froot", "name": "default", "driver": "postgres", "authMethod": "password",
    "fields": { "host": "db", "port": 5432, "database": "sales_copy", "user": "cube", "ssl": true },
    "sealed": { "password": { "v": 1, "kid": "…", "enc": "…", "ct": "…" } } }] }
```

- **The id** is 1 to 64 of `A-Z`, `a-z`, `0-9`, `_` and `-`.
- **Items** are as in a changeset, at most 2,000 of each; each sits in the folder it
  comes from or targets. No two may share a name, in any case (`name_in_use`).
- **It is taken only if it applies to what is published now and every module it
  changes compiles.** Otherwise `422 invalid_items`, with `errors`, and the
  overlay stays as it was.
- **Connections** (optional, at most 20) are the workspace's data sources,
  each by its name and the folder it would land in (one with a published data
  source's name stands in for it; no two share a name), with the fields and
  envelopes of `PUT …/connections/{name}` (see Overlays). A bad one answers
  as a connection's would: `400 invalid_connection` (naming it), or
  `422 invalid_secret` when an envelope doesn't open for its target.
- **The same content again** changes nothing but the expiry.
- **Lifetime.** `ttlSeconds` (default `XCUBE_OVERLAY_TTL_S`, at most
  `XCUBE_OVERLAY_MAX_TTL_S`) counts from this push.
- **`baseVersion`** (optional) takes the push only over that version of the
  overlay, or, as `null`, only as a new one: two saves racing, or a save racing
  a drop, can't land out of order. Otherwise `409 conflict`, with
  `currentVersion`.
- **Versions only go up,** across drops too: an id dropped and pushed again
  gets a newer version, and nothing compiled for what was dropped answers it.

It answers `201` (created) or `200` with
`{ model, id, version, created, revision, expiresAt, items }`, where
`revision` is the published revision it was checked against.

| Status | When |
| --- | --- |
| `404` | `unknown_model` |
| `409` | `mode`: a model holding a file set |
| `409` | `too_many_overlays` |
| `409` | `older_instances`: connections, while an older xcube serves |

#### `GET …/overlays/{id}`

`{ model, id, version, expiresAt, validatedRevision, upserts, boundRevision, deletes, connections, instance }`.

- `upserts` lists `{ folderId, name, kind }`.
- `connections` lists `{ folderId, name, fullName, driver, authMethod, fields, secrets }`,
  `secrets` naming the sealed fields; never an envelope.
- **Bindings as previews have them.** Each upsert also has `fullName`, `bindings` and a cube's `dataSource`, as its previews bind it over the published revision `boundRevision`.
  - An overlay item stands in for the published item of its name, wherever it is; landed, the same items may be refused (a name in use elsewhere, a published item's reference stranded). Compare with a `POST …/changesets?dryRun=true` of the same items.
  - `boundRevision` is `null`, and the bindings are left out, when the overlay no longer applies.
- `instance` is what the answering instance makes of the overlay over its
  current revision: `serving`, `idle` (not compiled now), or `broken` with its
  `errors`.
- `404` once it expired or was dropped.

#### `DELETE …/overlays/{id}`

Drops the overlay (`204`, whether or not it was there). Its queries answer `410`
from then on: at once on this instance, and on the others as soon as they hear.

#### `POST …/pre-aggregations/partitions`

A model's pre-aggregation partitions and their build state, for the client's
Jobs view. It takes and answers what Cube's
`/cubejs-system/v1/pre-aggregations/partitions` does, which isn't served
under xcube (it takes the playground secret):
`{ "query": { "timezones": ["UTC"], "preAggregations": [{ "id": "fsales__orders.main" }], "expand": ["partitions.meta", "partitions.versions"] } }`
→ `{ "preAggregationPartitions": [{ preAggregation, partitions, timezones, errors, … }] }`.
It reads the active revision: each module owning a named pre-aggregation is
asked, or every module when none is named, and a shared cube's rollups appear
once.

#### `GET …/pre-aggregations/queue`

The model's pre-aggregation builds queued or running, in its served epoch, as
Cube's `/cubejs-system/v1/pre-aggregations/queue` lists them (not served under
xcube: it takes the playground secret), of every data source the model is
served over, and only this model's (a model without connections shares its
queue with others). Oldest first:

```json
{ "model": "dev", "queue": [{
  "key": "8f1c…", "dataSource": "default", "preAggregation": "fsales__orders.main",
  "table": "prod_pre_aggregations_dev_1fae2d16b59d.fsales__orders_main", "targetTable": "…_main_scuu2bvh_dqcpjtes_1kh3ft2",
  "partition": null, "status": "processing", "stalled": false, "addedAt": "2026-09-28T18:57:42.564Z",
  "requestId": "scheduler-…", "startedBy": "scheduler", "job": null
}] }
```

- **`preAggregation`** is the published name, `cube.preAggregation`: a folder
  cube's table has a hashed alias, so the name is what finds its folder.
- **`partition`** is `{ start, end }` for a partitioned rollup.
- **`status`** is `queued` or `processing`. **`stalled`**: Cube found it stalled
  or orphaned, and removes it at its queue's next reconcile.
- **`startedBy`**: `scheduler` (the refresh worker, `requestId` `scheduler-…`),
  `jobs` (the jobs API), or `query`. **`job`** is the jobs request's token
  for it: xcube records each `post`'s tokens by the version of a table each
  builds. The instance that answered the `post` names them from its first
  read of the queue; another instance, once they're recorded, a moment after.
- With Cube Store as the queue (production), every instance's builds; with
  the memory queue, this instance's.

#### `POST …/pre-aggregations/queue/cancel`

`{ "keys": [...], "processing": false }` cancels entries of the model's queue:
`{ "cancelled": [{ key, preAggregation, status, build? }], "notCancelled": [{ key, reason }] }`,
`reason` being `processing`, `gone` or `finished`.
- A queued entry is taken out of the queue.
- A processing one only with `"processing": true`. It is taken out, and the
  instance building it stops the build at once if it is the one asked, else
  at its queue's next heartbeat (8 s). How it stops:
  - its query is cancelled on the source: PostgreSQL's with
    `pg_cancel_backend`, and others with their driver's own cancel, where its
    build call has one; a stream already reading is cut;
  - none of it is kept: its upload to Cube Store is refused, and a table it
    made anyway, in Cube Store or in the source, is dropped;
  - it fails with `xcube stopped this build: …`, which Cube's jobs API
    reports as `failure: xcube stopped this build: …`.
- **The answer waits for the outcome,** up to two heartbeats (20 s). A
  processing entry is answered:
  - under `cancelled` with `build`: `stopped`, `failed` (it failed of its own
    first: no version either), or `stopping` (no outcome within the wait;
    read the jobs API);
  - or under `notCancelled` as `finished`: it ended before the stop reached
    it, and its version stands.
- **Where a driver's build call has no cancel,** its query may run on in the
  database. No table of it is kept, and the build still fails as stopped.
  Checked on PostgreSQL alone.
- **A build the refresh worker queued comes back.** The worker's next run
  (every 30 s) finds the rollup still due, its refresh key unchanged, and
  queues it again, under the same key: the key is the refresh key's value.
  A jobs request's build doesn't come back.

#### `GET …/refresh-worker`

Each refresh worker's last run of each module of the model, as it recorded it
(within 5 s of the run), the model's current revision, and `rollupOnly` as
`GET …/revision` gives it:

```json
{ "model": "dev", "revision": 12, "rollupOnly": false, "workers": [{
  "instance": "worker-1/1/3dfa66", "revision": 12, "servedKey": "xcube:dev:12:…",
  "lastTickAt": "…", "modules": [{
    "module": "m1a2b3c4d5e", "revision": 12, "lastTickAt": "…", "finished": true,
    "lastOkAt": "…", "lastError": null
  }]
}] }
```

- **`finished`**: the last run ended, rather than stopped waiting on builds
  still running, which the next run waits on.
- **`lastError`** `{ message, at }` is the last run that failed (Cube's
  `Refresh Scheduler Error`: a compile, or a refresh key's query); the module
  recovered if `lastOkAt` is later. A rollup whose build fails isn't a failed
  run: Cube backs that rollup off and carries on.
- Modules of a revision the worker has moved past aren't listed. A worker
  that stopped is listed for a day, with its `lastTickAt`; each restart is
  another `instance`. `module` is `all` for a model served whole.

#### `PUT …/connections/{name}`

Stores a model's data source:

```json
{ "baseVersion": null, "folderId": "froot", "driver": "postgres", "authMethod": "password",
  "fields": { "host": "db", "port": 5432, "database": "sales", "user": "cube" },
  "sealed": { "password": { "v": 1, "kid": "…", "enc": "…", "ct": "…" } },
  "revisions": { "password": "<the client's revision id>" },
  "procedures": ["SALES.GET_ORDERS"] }
```

- **`{name}`** is the data source's name, one per model in any case, which
  never changes (R71). Its grammar is an item's (a letter, then letters,
  digits and single underscores, at most 40), without the reserved words.
  `default` is the root's alone.
- **`baseVersion`** (required) says what the request is (R71 2.5):
  - `null` creates it. It is refused while any data source holds the name, in
    any case, so a create never lands over another.
  - A version edits that version of it, in place or moved to another folder
    (`folderId`), to any folder. It is refused unless that is the stored version.

  Each check is made under the model's lock, which publishes take too.

- **`fields`** are the form's values, secrets excepted, exactly as the
  browser sealed with them.
- **`procedures`** (optional; none when left out, as every field of a `PUT`)
  are the routines a procedure run may call on it, each by its exact name:
  `schema.name`, or `catalog.schema.name` where the database takes one (TDV
  takes a longer path), each part 1 to 128 characters with no quote,
  bracket, backslash or control character. At most 10,000. It is the
  allow-list `POST …/connections/{name}/procedure` checks, so it belongs to
  whoever may edit the data source, never to a run. A linked run's
  procedure steps, and a procedure as its read, must be on it too.
- **`allowUpdates`** (optional; `false` when left out) lets a linked run
  (`POST …/connections/{name}/linked-run`) change the database through the
  connection's own login. Only the linked run reads it: the SQL runner,
  exports, describes and procedure runs stay read-only as before (see "A
  connection that allows updates loses that guarantee" under SQL runner).
  `true` on a driver without a linked run (`GET …/drivers`, `linkedRun`) is
  `400 invalid_connection`, with a problem naming `allowUpdates`.
- **`updates`** (optional; none when left out) are the step texts a linked
  run may run: each the lowercase hex SHA-256 of a step's `sql` exactly as
  the run sends it (UTF-8, its `{{name}}` placeholders unbound). At most
  10,000, without repeats. Like `procedures`, it belongs to whoever may edit
  the data source, never to a run.
- **Checks.** It is taken only when its fields are the driver's and auth
  method's, every required one is there, and every secret opens for its
  target. Nothing connects: that is the test route's job.
- **Answers.**
  - `200` with the connection, its secret fields named but never returned;
  - `400 invalid_connection` (`problems`); `400 invalid_connection_name`;
  - `400 default_outside_root`: `default` in another folder, or not in lower case;
  - `409 name_in_use`: a create of a name another holds, or an edit naming it in another case;
  - `409 conflict` with `currentVersion` (`null`: there is none): `baseVersion` isn't the stored version;
  - `422 invalid_secret`;
  - `409 driver_change`.
- **After storing,** every instance swaps it in as soon as it hears, or, for
  new settings of another target, once it serves them (see Serving).

#### `GET …/connections`, `DELETE …/connections/{name}`

The model's connections (no secrets), each with its `version`. Dropping one
answers `204`, and Cube refuses its queries at once; a connection published
cubes use can't be dropped (`409 in_use`, naming them). Its name may be used
again.

#### `GET …/connections/{name}/health`

`{ name, version, revisions, instances: [{ instance, version, state, error, reportedAt, current }] }`.
- Each instance that built a driver for the connection reports it: `live`,
  or `failed` with a redacted error.
- `current` says it serves the stored version.
- **Kept fresh.** While an instance holds a driver for the connection, it
  re-writes its report every `XCUBE_CONNECTION_HEARTBEAT_MS` (10 minutes),
  with the same version, state and error. A report within the hour therefore
  means a running instance; a stopped one's ages out.
  - An instance whose first driver for it failed holds none, so its `failed`
    report ages out too. Its next query tries again, and reports again.

#### `POST …/connections/test`

Tests a connection without storing it: `{ driver, authMethod, fields, sealed }`
→ `{ ok, checks: [{ id, status, durationMs, error? }] }`.

| Check | Does |
| --- | --- |
| `secrets` | Opens each secret for this target |
| `config` | Builds the driver's config |
| `connect` | Cube's `testConnection()`; Athena's checks the workgroup is enabled; DuckDB's sets the instance up and reads its source (see DuckDB) |
| `schemas` | Reads the catalog, where the driver can; Athena's lists the catalog's databases (no query, nothing scanned), the named one among them |

Every error has the connection's secrets taken out.

#### `POST …/connections/{name}/sql`

Runs read-only SQL on a stored connection (see SQL runner). With
`?overlay={id}`, on that overlay's own data source of that name instead.

```json
{ "sql": "SELECT … WHERE region = {{region}} AND placed > {{since}}", "runId": "<uuid>", "maxRows": 10000, "timeoutMs": 30000, "maxBytes": 10485760,
  "parameters": { "region": { "type": "text", "value": "EU" }, "since": { "type": "date", "value": "2026-01-01" } } }
```

**Bound parameters** (`parameters`, optional, at most 100). Each `{{name}}`
in the statement's code (`{{ name }}` too; a name of ASCII letters, digits
and `_`, not starting with a digit, case-sensitive) is bound to its value,
never written into the SQL.
- **Finding them.** xcube finds them with the database's own lexer, never in
  a string, a comment or a quoted name.
- **What runs.** It writes placeholders of its own in their places, each
  between spaces and typed:
  - PostgreSQL and Redshift: `$1::numeric`, `$1::timestamp`;
  - MySQL and Snowflake: `?`, cast where typed (`CAST(? AS DATETIME(6))`,
    `?::TIMESTAMP_NTZ`);
  - SQL Server: `@p1`, `CAST(@p1 AS DECIMAL(38, 2))`, `CAST(@p1 AS DATETIME2(6))`;
  - Oracle: `:p1`, `TO_NUMBER`/`TO_DATE`/`TO_TIMESTAMP` where typed;
  - BigQuery: `@p1`, with its `types` (`DATETIME` for a date and time) on
    the dry run and the job;
  - DuckDB: `$1`, `$1::DECIMAL(38, 2)`, `$1::DATE`, `$1::TIMESTAMP`, `$1::BOOLEAN`;
  - Teradata and TDV: `?`, typed as their connections above say;
  - Db2: `?`, every one typed (Db2 refuses a `?` whose type it can't tell):
    `CAST(? AS VARCHAR(32672))`, `CAST(? AS DECIMAL(31, 2))`,
    `CAST(? AS DATE)`, `CAST(? AS TIMESTAMP(6))` (sent with a space for the
    `T`), `CAST(? AS BOOLEAN)`. A number of more than 31 digits is refused
    (`invalid_value`): Db2's decimals hold no more.
  - ClickHouse: `{p1:String}`, `{p1:Decimal(38, 2)}`, `{p1:Date32}`,
    `{p1:DateTime64(6)}`, `{p1:Bool}`, as its query parameters. A date, or
    a date and time, outside 1900-01-01 to 2299-12-31 is refused
    (`invalid_value`): ClickHouse would take the nearest end.
  - **Trino, Athena, Hive (and Spark) and Impala bind nothing** (Trino's
    protocol and Athena's execution parameters take values as SQL text;
    HiveServer2 binds none): each value is written in as a typed literal of
    xcube's, checked to read as that literal alone. Trino and Athena:
    `'…'` with a quote doubled, `DECIMAL '…'`, `DATE '…'`, `TIMESTAMP '…'`,
    `TRUE`/`FALSE`. Hive and Impala: `'…'` escaped as the driver writes
    Cube's own values (a backslash and a quote escaped, no control
    character raw, a `$` as `\u0024`, so no `${…}` is written),
    `CAST('…' AS DECIMAL(38, s))`, `CAST('…' AS DATE)`,
    `CAST('…' AS TIMESTAMP)`, `TRUE`/`FALSE`.

  The read-only check reads the statement as it runs, so `redactedSql` is
  that, values left out. The values are never logged.
- **Values:**
  - `text`, a string;
  - `number`, a decimal string of at most 38 digits, at most 30 after the
    point;
  - `date`, `YYYY-MM-DD`;
  - `datetime`, `YYYY-MM-DDTHH:MM:SS` with up to 6 digits after the second
    and no zone: a wall-clock time, bound as the database's zoneless
    timestamp. Against a column holding an instant (timestamptz,
    TIMESTAMP_TZ/LTZ, BigQuery's TIMESTAMP, ClickHouse's DateTime) it is read
    as UTC: every run's session is UTC (see below);
  - `boolean`, `true` or `false`;
  - a list of any of them (a JSON array), bound as one value per item where
    `{{name}}` is all a parenthesis holds, as in `IN ({{name}})`; a one-item
    array is a list too. Its refusals and limits are an export's (below).
- **Every run's session is UTC** (R12): PostgreSQL, Redshift, MySQL and
  Snowflake were already, through their drivers; Oracle (`ALTER SESSION SET
  TIME_ZONE`), ClickHouse (`session_timezone`), Trino (the session's zone)
  and DuckDB (its instance's `TimeZone`) are now. BigQuery and SQL Server
  have no session zone; Athena's is UTC. So what depends on the session's
  zone (an instant's text, `now()`, `SESSIONTIMEZONE`, `current_timezone()`)
  reads in UTC on every database.
- **Without `parameters`,** `{{…}}` is the statement's own text, as before.
- **Where nothing binds:** Dremio and Cube Store take no values
  (`400 parameters_unsupported`). Oracle takes a Boolean only from 23ai.

→ `200`:

```json
{
  "columns": [{ "name": "id", "type": "int4" }],
  "rows": [[1]],
  "rowCount": 1,
  "truncated": null,
  "durationMs": 12,
  "statement": "select",
  "redactedSql": "SELECT id FROM t WHERE a = ?"
}
```

`truncated` is `rows`, `bytes` or `null`; `statement` is `select` or
`explain`. Otherwise `{ error, code, statement, redactedSql, durationMs? }`;
a `timeout` or `cancelled` also has the rows read before the stop:
`columns`, `rows`, `rowCount` and `truncated: "stopped"` (no columns when
none were known yet):

| Status | `code` | |
| --- | --- | --- |
| 400 | `not_read_only` | The check refused it; `statement` is its kind (`insert`, `select` …). Refused for a name, it carries `refused: { kind, name }`: `function` (lowercased, `url`), `table_function` (ClickHouse's, `mergetreeindex`) or `clause` (ClickHouse's `SETTINGS`, `FORMAT`; Hive's `TRANSFORM`, `MAP`, `REDUCE`, `FILE`, `|>`, `${`). Cube Store's router joins carry `reason: "cubestore_router_join"` |
| 400 | `several_statements` | |
| 400 | `invalid_parameters` | `reason`: `missing_value`, `unused_value`, `malformed_placeholder`, `placeholder_written` (a `$1`, `?`, `@x` or `:x` written by hand), `invalid_value` |
| 400 | `parameters_unsupported` | `reason`: `dremio`, `cubestore`, `oracle_boolean` |
| 400 | `cap_unsupported` | `reason`: `athena_workgroup_cutoff` (a `maxBytesBilled` on Athena) |
| 404 | `unknown_connection`, `unknown_overlay` | |
| 409 | `run_in_progress` | A run of this `runId` runs |
| 422 | `timeout`, `cancelled` | Stopped |
| 422 | `query_failed` | The database's message. DuckDB refusing a file or URL outside the source adds `reason: "outside_source"`; a write the read-only transaction refused (a function's or a procedure's), `reason: "read_only_violation"`: PostgreSQL's and Redshift's SQLSTATE 25006, MySQL's error 1792, Oracle's ORA-01456 |
| 502 | `connect_failed` | |
| 503 | `busy` | `Retry-After` |
| 503 | `driver_unavailable` | A JDBC type whose vendor jar isn't mounted here; the message names the type and directory. No `Retry-After` |

#### `POST …/connections/{name}/export`

Streams a whole table of a stored connection, for wechart's engine to load,
through the connection's own credentials: `{ runId, catalog?, schema?, table,
columns?, timeoutMs? }` (`src/sql/export.ts`).
- **Its statement is xcube's own:** `SELECT <columns, or *> FROM
  <schema>.<table>`, each name quoted for the database, exactly as given (Db2
  and Teradata fold an unquoted name to upper case: give the catalog's). A
  name holding a quote, bracket, backslash or control character is refused
  (`400 invalid_export`). `catalog` names a table in a TDV data source's
  published catalog, `"catalog"."schema"."table"`, or on SQL Server a table
  in another database on the server, `[catalog].[schema].[table]` (with its
  `schema`); on any other database it is refused.
- **It is a SQL run** (see SQL runner), with no row or byte cap: the same
  read-only layers, a connection of its own, the database's own statement
  timeout from `timeoutMs` (30 minutes by default, at most 6 hours), and a
  cancel by its `runId` from any instance (`POST …/sql/cancel`). A client that
  goes away cancels it. It counts among an instance's runs (`XCUBE_MAX_SQL_RUNS`).
- **The answer is NDJSON** (`application/x-ndjson`), gzipped where the
  request accepts it (`Accept-Encoding: gzip`): a `{"columns":[{name,type}]}`
  line, a JSON array per row, each cell as the SQL runner gives it, and a last
  line `{"end":{"rows","durationMs"}}`. An answer whose last line isn't `end`
  is incomplete.
- **A failure before the first line** is answered as a SQL run's is (status
  and `{ error, code }`). One after it ends the stream with
  `{"error":{"code","message","rows"}}` as the last line: `timeout`,
  `cancelled`, `query_failed`, or `client_too_slow` (below). Redshift words
  its statement timeout as a cancel (`Query (N) cancelled on user's
  request`): one that comes at the export's timeout is `timeout`, one before
  it a cancel from elsewhere (`query_failed`).
- **It is logged** as it starts (`xcube: export started`) and as it ends
  (`xcube: export`), with the model, connection, `runId`, `source` (the
  table's `schema.table`, or `statement`: never its SQL or values), the rows
  sent and the time taken. These print at `info`, the default
  `CUBEJS_LOG_LEVEL`, where Cube's own logger would show them only at
  `trace`. A failure prints at `error` with its message, and the database's
  own words as `databaseMessage` where its code is xcube's (`timeout`); a
  cancel is no failure.
- Rows are read as the database sends them, a page or a cursor's batch at a
  time, and written as they come: nothing holds the table.
- **Its batches are sized by bytes**, where the driver reads a batch per round
  trip (PostgreSQL and Redshift's cursor, BigQuery's pages, Oracle's fetches):
  1,000 rows first, then about `XCUBE_EXPORT_FETCH_BYTES` (16 MiB) of NDJSON
  by the rows' average size so far, at most `XCUBE_EXPORT_FETCH_ROWS`
  (50,000). A SQL run's own reads stay 500 rows (Oracle's 100). MySQL, SQL
  Server, Snowflake, ClickHouse and DuckDB stream, and Trino's server sizes
  its own pages, so there is no batch to size; Dremio's and Athena's APIs page
  at most 500 and 1,000 rows.
- **Its lines are written several at a time,** about `XCUBE_EXPORT_WRITE_BYTES`
  (64 KiB) a write, or one by one with `XCUBE_EXPORT_WRITE_BATCHING=false`; the
  text sent is the same. The `columns` line goes at once, and no row waits
  more than 200 ms for others. A procedure's rows and a linked run's are
  written the same way.
- **A client that falls behind pauses it:** before each batch, while more
  than `XCUBE_EXPORT_FETCH_BYTES` waits unsent, the export waits for the
  client to take it. It ends as `client_too_slow` once over 256 MB waits
  unsent (a stream that doesn't pause), or when the client takes nothing for
  5 minutes.
- **Or a statement:** `{ runId, sql, parameters?, timeoutMs? }` in place of
  `table` (never both, and `schema` and `columns` only with `table`) exports
  the rows of a caller's SELECT, answered as a table's is. It runs under the
  SQL runner's rules (one statement, read-only, `{{name}}` parameters bound
  with the database's own placeholders, never written into the SQL, never
  logged), and an EXPLAIN is refused (`400 not_select`). A refusal before the
  first line carries `statement` and `redactedSql` too.
- **A parameter's value may be a list** of its type: one placeholder per item,
  bound where `{{name}}` is all a parenthesis holds, as in `IN ({{name}})`
  (elsewhere, `list_outside_parentheses`). An empty list is refused
  (`empty_list`): `IN ()` is no database's SQL. So are more values than the
  database binds (`too_many_values`), counted per list and per statement (a
  list repeated on MySQL or Snowflake binds each time):

  | Dialect | Values in a statement | In one list | Whose limit |
  |---|---|---|---|
  | PostgreSQL, Redshift | 32,767 | 32,767 | The protocol's 16-bit count, as clients keep to it |
  | MySQL | 65,535 | 65,535 | A prepared statement's placeholders |
  | Snowflake | 16,384 | 16,384 | Expressions in a list |
  | BigQuery | 10,000 | 10,000 | Query parameters in a query |
  | SQL Server | 2,098 | 2,098 | 2,100 parameters in a request, two of them `sp_executesql`'s |
  | Oracle | 65,535 | 1,000 | ORA-01795: expressions in a list |
  | ClickHouse | 10,000 | 10,000 | xcube's: its parameters go in the URL, which the server caps (`http_max_uri_size`, 1 MiB by default) |
  | DuckDB, wechart's engine | 65,535 | 65,535 | xcube's |
  | Db2 | 32,767 | 32,767 | Host variable references in a statement |
  | Teradata | 2,048 | 2,048 | xcube's, below a request's USING |
  | TDV | 10,000 | 10,000 | xcube's |
  | Trino, Athena, Hive, Impala | 10,000 | 10,000 | xcube's: each value is written in as a literal |

  The refusals above are `400 invalid_parameters` with the reason, before
  anything connects. Dremio and Cube Store take no values, nor Oracle a
  Boolean before 23ai: `400 parameters_unsupported`.
- **Whether a deployment has the statement form:** `{ runId, sql: "SELECT 1" }`
  to a connection name that is valid but not there (`xcube_probe`) is
  `404 unknown_connection` here, and `400 bad_request` (its body invalid)
  on an image without it; nothing runs either way.

#### `POST …/connections/{name}/export-tickets`, `POST /v1/semantic/export-tickets/redeem`

An export ticket lets another process, such as wechart's engine pod, run one
export without holding the service key (wechart's AC-8975,
`src/security/tickets.ts`). The service credential mints the ticket for one
export, or one procedure's rows. The ticket alone then runs that export once,
on any instance, and the answer is exactly the export's.
- **Mint** (the service credential, as on every route of a model):
  `{ route: "export" | "procedure", request, ttlSeconds? }`. `request` is
  the body `…/export` or `…/procedure` takes, checked as that route checks
  it (`400 bad_request`), its `timeoutMs` default included. `ttlSeconds` is
  5 to 900 (120 by default). The answer is `201 { ticket, expiresAt, model,
  connection, route, runId }`, `Cache-Control: no-store`. A connection that
  isn't there is not checked at the mint; it is `404 unknown_connection` at
  the redeem, as on the export.
- **Redeem:** `POST {basePath}/v1/semantic/export-tickets/redeem` with
  `Authorization: Bearer xct_…` and no body (any body is ignored). The
  answer is the export's own: NDJSON with its `columns` line, rows and last
  `end` or `error` line, gzipped where `Accept-Encoding: gzip` asks, its
  failures before the first line answered with the export's statuses. A
  client that goes away cancels the run, and `POST …/sql/cancel` with the
  ticket's `runId` stops it.
- **Once:** the first redeem claims the ticket; any other redeem at the same
  time, or later, is `401 ticket_used`. A `503` answer (`busy` with
  `Retry-After`, or xcube's database out of reach) gives the ticket back, to
  be presented again until it expires. Any other answer spends it,
  successful or not.
- **Refused** with `401` and `WWW-Authenticate: Bearer`: `ticket_required`
  (no `Bearer xct_…`; a service or admin token is not a ticket),
  `invalid_ticket` (one xcube never minted), `ticket_expired` (mint
  another), `ticket_used`.
- **Stored** in `export_tickets` (migration 18) by the ticket's SHA-256
  alone. The export it names is sealed (AES-256-GCM) under a key derived
  from the ticket, so the store's rows can't redeem a ticket or show what it
  runs. A spent ticket's export is dropped at once, and its row an hour after
  it expires.
- **Logged** as `xcube: export ticket minted` (with model, connection,
  `runId`, route, source and expiry), and on the export's own `xcube: export
  started` and `xcube: export` lines, by `ticket`: the first 12 hex digits
  of its SHA-256, never the ticket itself. A refusal is `xcube: export ticket
  refused` with its reason.

#### `POST …/connections/{name}/describe`

A statement's result columns and their types, without its rows:
`{ runId, sql, parameters?, timeoutMs? }` → `{ columns: [{ name, type }],
method, durationMs, statement, redactedSql }`.

- **The statement** is an export's: one SELECT, checked read-only, its
  `{{name}}` values bound as the SQL runner binds them (lists too). An
  EXPLAIN is `400 not_select`.
- **`method`** says how its columns were found:
  - `describe`: the database's own, which runs nothing. Oracle parses it
    (`getStatementInfo`), MySQL prepares it, SQL Server describes it
    (`sp_describe_first_result_set`, a CTE and an `ORDER BY` included), and
    BigQuery dry-runs it (free).
  - `wrap`: on every other database, the statement run as
    `SELECT * FROM (<statement>) xcube_describe WHERE 1 = 0`, which planners
    prune before reading. Athena still bills its smallest query, and Hive may
    still plan a job.
- **Each type is named as a run names it** on that database (the SQL runner's
  and the export route's `columns`): SQL Server's without its length
  (`nvarchar`, not `nvarchar(50)`).
- **`422 describe_unsupported`**: the database's describe can't tell this
  statement's columns without running it (a SQL Server temp table or dynamic
  SQL; a BigQuery dry run without a schema). It is never run instead.
- **It is a SQL run**: it counts among the instance's runs, and stops at
  `timeoutMs` (30 s by default, at most 10 minutes).

#### `POST …/connections/{name}/procedure`

Streams the first result set of a stored procedure, or of a function that
returns rows, on a stored connection, as NDJSON exactly as the export route
streams a table (`src/sql/procedures.ts`):

```json
{ "runId": "<uuid>", "procedure": "SALES.GET_ORDERS",
  "arguments": [{ "name": "P_REGION", "type": "text", "value": "EU" }, { "name": "P_YEAR", "type": "longinteger", "value": "2024" }],
  "timeoutMs": 1800000 }
```

- **Only what the connection allows.** `procedure` must be one of the
  connection's `procedures`, exactly as listed: else `403
  procedure_not_allowed`. No SQL text of the client's runs: xcube reads the
  routine's arguments from the database's catalogue (their order, their
  modes, which one is the result's cursor), writes the call itself, and binds
  each value. Names and values are never logged; a failure's `redactedSql` is
  `CALL <procedure>(?, …)` and its `statement` is `call`.
- **`arguments`** (at most 1,000) are matched to the routine's by name, in
  any case, without SQL Server's `@`; a Postgres argument without a name is
  given as `$1`, `$2`… Each `type` is the SQL runner's (`text`, `number`,
  `date`, `datetime`, `boolean`) or Spotfire's `longinteger` (a whole
  number's decimal string) and `clob` (text of any length; a CLOB on
  Oracle). `value: null` passes SQL NULL. An argument the routine doesn't
  have, a missing one without a default, or a value not of its type is `400
  invalid_arguments` with its `reason` (`unknown_argument`, `missing_value`,
  `invalid_value`, `duplicate_argument`, `out_argument`, `cursor_argument`).
  OUT arguments, and the cursor, are xcube's to bind: they take no value.
- **Per database:**

  | Database | The routine | Its call |
  | --- | --- | --- |
  | Oracle | `SCHEMA.NAME`, a standalone procedure or function (`ALL_PROCEDURES`, `ALL_ARGUMENTS`) | A PL/SQL block, arguments by name; a `SYS_REFCURSOR` OUT (or IN OUT) argument, or a function's REF CURSOR result, read as the result set; else a result returned by `DBMS_SQL.RETURN_RESULT`. Other OUT arguments are bound and dropped |
  | SQL Server | `[catalog.]schema.name`: a procedure, or a table-valued function (`sys.parameters`); with a catalog, looked up in that database (`[catalog].sys.parameters`) and called by all three parts, as `EXEC catalog.schema.name` runs; a database the login can't open is `unknown_procedure` | A procedure as an RPC (`request.execute`), its values as text SQL Server converts to each parameter's type (a `datetime` to 3 digits after the second), OUTPUT parameters bound and dropped; a function as `SELECT * FROM f(…)`, `DEFAULT` for an argument not given |
  | PostgreSQL | `[catalog.]schema.name`, a function (`pg_proc`) | `SELECT * FROM f(name => value, …)`, each value cast to its declared type, a default left out; a function returning a `refcursor` is called, then its cursor fetched in the run's transaction |
  | MySQL | `database.name`, a procedure (`information_schema.PARAMETERS`) | `CALL p(…)`, every IN argument given (MySQL has no defaults), an OUT one into a session variable of xcube's |
  | TDV | its published path | `SELECT * FROM "path"."to"."proc"(…)`, as TDV calls a procedure returning a cursor; arguments in the order given (no catalogue is read) |

  Refused (`400 procedure_unsupported`, with `reason`): any other database
  (Redshift's procedures answer only through a cursor; `reason: redshift`),
  an Oracle package's routine (`package_or_catalog`), an overloaded name
  (`overloaded`), a PostgreSQL procedure (`postgres_procedure`), a VARIADIC or
  IN OUT argument of another type than a cursor (`variadic_argument`,
  `in_out_argument`), and a routine that answers no rows: a scalar function,
  or a call that opened no cursor and selected nothing (`no_result_set`). A
  routine the catalogue doesn't hold is `404 unknown_procedure`.
- **Result sets.** The first is streamed; any after it are read to their end
  (the routine runs to its end) and counted, unread:
  `{"end":{"rows","durationMs","ignoredResultSets"}}`. Its `columns` line
  names each type as the export route does on that database.
- **It is a SQL run,** as an export: a connection of its own, the
  database's read-only transaction where it has one (PostgreSQL, MySQL,
  Oracle), so a routine that writes fails: `422 query_failed` with `reason:
  "read_only_violation"`, or the last line's error, with that reason, once
  the columns are sent. SQL Server has no read-only transaction: a routine
  that writes runs, and what it wrote is rolled back with the run. An
  Oracle autonomous transaction, and what a routine reaches beyond its
  database, only the connection's grants stop: its login should hold
  EXECUTE on the allowed routines alone. It counts among the instance's runs
  (`XCUBE_MAX_SQL_RUNS`), stops at `timeoutMs` (30 minutes by default, at most
  6 hours), and is cancelled by its `runId` (`POST …/sql/cancel`) or when the
  client goes away.

#### `POST …/connections/{name}/linked-run`

A load that changes the database, as a Spotfire information link's pre- and
post-updates do (wechart's C13, `src/sql/linked.ts`). On one connection of
its own and in one transaction that isn't read-only, it runs the `before`
steps in order, then the read, streamed as the export route streams its rows,
then the `after` steps in order, then commits:

```json
{ "runId": "<uuid>",
  "before": [{ "sql": "INSERT INTO picks VALUES ({{id}}, {{who}})", "parameters": { "id": { "type": "number", "value": "7" }, "who": { "type": "text", "value": "ann" } } },
             { "procedure": "dbo.PREPARE", "arguments": [{ "name": "ids", "type": "number", "value": ["1", "2"] }], "each": ["ids"] }],
  "read": { "sql": "SELECT * FROM picks WHERE id IN ({{ids}})", "parameters": { "ids": { "type": "number", "value": ["7"] } } },
  "after": [{ "sql": "DELETE FROM picks WHERE id = {{id}}", "parameters": { "id": { "type": "number", "value": "7" } } }],
  "timeoutMs": 1800000 }
```

- **The read** is the export route's statement (`sql`, `parameters`) or
  table (`catalog`, `schema`, `table`, `columns`) form, or the procedure
  route's (`procedure`, `arguments`). It keeps the SQL runner's check (one
  statement, a SELECT), and runs in the run's transaction.
- **A step** (at most 100 before and 100 after) is SQL, `{ sql, parameters }`,
  or a procedure's call, `{ procedure, arguments, each? }`.
  - SQL is sent whole, never split, and isn't checked: one step may be a
    T-SQL batch with `BEGIN … END` blocks, or a PL/SQL block. Its `{{name}}`
    are bound as a SQL run binds them, lists included. Without values,
    PostgreSQL and Redshift run it by the simple protocol, so it may hold
    several statements, and SQL Server runs it as a batch. MySQL runs one
    statement per step.
  - A procedure is called as the procedure route calls one, on PostgreSQL
    (a procedure by `CALL`, without OUT arguments, or a function), SQL
    Server, MySQL and Oracle. It needs no result set, and any it answers are
    read past and dropped. `each` names the list arguments that make it run
    once per value. Lists of different lengths follow Spotfire's rule: a list
    of one value is repeated, and a shorter one is padded with null. An empty
    list is `400 invalid_arguments` (`reason: empty_list`), as is a list
    `each` doesn't name. A step makes at most 10,000 calls.
  - A statement's own `BEGIN TRAN`, `COMMIT` or `ROLLBACK` acts as the
    database makes it act. Each database keeps the run's statements after a
    step's own `COMMIT` in a transaction, as with autocommit off: PostgreSQL
    and Redshift begin one again (with a warning where one is open), SQL
    Server begins one where `@@TRANCOUNT` is 0, and MySQL, Oracle, Snowflake
    and Db2 have autocommit off. On SQL Server a step with values runs in
    `sp_executesql`: a `BEGIN TRAN` or `COMMIT TRAN` there changes the
    transaction count, and the error SQL Server raises for that (266) isn't
    a failure. A `#temp` table such a step makes is dropped as the call ends,
    so make one in a step without values. A step's own `ROLLBACK` on SQL
    Server ends the run's transaction, and the run fails.
- **Refused before anything connects**, in this order:
  `404 unknown_connection`; `400 linked_run_unsupported` (`reason`: the
  driver) on a driver without a linked run (`GET …/drivers`, `linkedRun`);
  `403 updates_off` where the connection's `allowUpdates` isn't `true`;
  `403 update_not_allowed` for a SQL step whose hash isn't on its `updates`,
  and `403 procedure_not_allowed` for a procedure step not on its
  `procedures`; then the read's and steps' own refusals (`not_read_only`,
  `not_select`, `invalid_parameters`, `invalid_arguments`,
  `procedure_unsupported`, …). Every refusal and failure names its `part`
  (`before`, `read`, `after`, or `commit`) and `index` (the step's place in
  its part, from 0; the read's is 0, the commit's `null`).
- **The answer** is NDJSON, as an export's. Its `end` line is written only
  after the commit, and adds what each step changed:
  `{"end":{"rows","durationMs","steps":[{"part","index","rowsAffected"}]}}`.
  `rowsAffected` is the database's count, all of a step's statements
  together. It is `null` where the database reports none: a procedure step,
  and a statement PostgreSQL tags SELECT (`CREATE TABLE … AS` among them).
- **Failure.** Any failure, cancel, timeout or disconnect rolls back, and
  nothing after it runs: a failed read runs no `after` step. Before the
  first line it is answered as a SQL run's failure, `{ error, code, part,
  index, … }`; after it, as the last line, `{"error":{"code","message",
  "rows","part","index"}}`. The rows already streamed then have no `end`
  line. What a statement committed itself stays committed: that is the
  database's rule. Once the commit is sent, neither a cancel nor the time
  cap stops it, so the answer says what the database did.
- **It is a SQL run:** it counts among the instance's runs
  (`XCUBE_MAX_SQL_RUNS`; `503 busy` before it connects), stops at
  `timeoutMs` (30 minutes by default, at most 6 hours, the whole run), and is
  cancelled by its `runId` (`POST …/sql/cancel`) or when the client goes
  away. xcube never retries it. Its log names the model, connection, run id,
  the steps it ran by part and index with their counts, and how it ended,
  never its SQL or values.

#### `POST …/cubestore/sql`

The same, on Cube Store, held to the model's own rollups (see SQL runner,
Cube Store).

#### `GET …/cubestore/tables`

The model's own tables in Cube Store, read by xcube from Cube Store's
catalog, so that no run need read the catalog of every model:
`{ model, schema, tables: [{ name, buildRangeEnd, sealAt }] }`, sorted by
name. `schema` is the model's rollup schema. `404 unknown_connection` when
this Cube has no Cube Store.

#### `POST …/sql/cancel`

`{ runId }` → `{ model, runId, found }`. It cancels the run on whichever
instance runs it. `found` says the run was running. The run's own request then
answers `cancelled`, with the rows it read before. A Cube Store run is answered
`cancelled` too, but Cube Store runs its query on (see SQL runner).

#### `GET …/sql/runs/{runId}`

`{ model, runId, state, endsBy? }`, from any instance. `state` is one of:
- `running`;
- `stopping`: a Cube Store run answered as stopped that Cube Store runs on,
  until `endsBy` at the latest, or, with no `endsBy`, to its end however long
  that takes;
- `ended`: it has ended, or never was.

#### `GET /v1/semantic/credential-keys`, `POST /v1/semantic/credentials/rewrap`

Not per model, so a service token naming a model can't use them:
- **`credential-keys`** answers `{ keys: [{ kid, x, active }] }`: the public
  keys the client seals to.
- **`rewrap`** takes `{ items: [{ ref, driver, field, fields, envelope }] }`
  (up to 1,000) and seals each to the active key with the same binding. It
  answers `{ items: [{ ref, envelope } | { ref, error }] }`, never anything
  opened.

#### `GET /v1/semantic/duckdb`

Not per model: this pod's DuckDB instances, `{ open, max, busy, waiting }`.
`open` counts those opening and closing too; `busy` the queries and runs
holding one; `waiting` those waiting for one.

#### `GET …/drivers`

The driver types a connection may use, for the client's catalog of what it
can offer: `{ drivers: [{ type, available, reason?, linkedRun }] }`, in the
order of `DRIVER_TYPES`. `linkedRun` says whether xcube runs a linked run on
the type (`POST …/connections/{name}/linked-run`), whether or not it is
available here: `postgres`, `redshift`, `mysql`, `mssql`, `oracle`,
`snowflake` and `db2`. The same for every model. Each driver in the image is
available; a JDBC type (`teradata`, `db2`, `tdv`) only where its vendor's jar is mounted
(`XCUBE_JDBC_DRIVERS_DIR`), with a `reason` naming the type and directory
where it isn't:
`{ "type": "db2", "available": false, "reason": "No driver jar is mounted for db2: this deployment sets no XCUBE_JDBC_DRIVERS_DIR" }`.
A connection test, a stored connection, a SQL run or an export on a type
that isn't available answers `503` with `code: "driver_unavailable"`.

#### `GET …/meta`

The model's field list for the client's own reads (jobs, schedules):
- as `/v1/meta` answers, merged across modules;
- with `?extended=true`, as `/v1/meta?extended` answers;
- but filtered by no one's policies, as it asks for no one.

Its public members only, unless `?hidden=true`: then every cube and member,
a cube set `public: false` too, each marked `"public": true` or `false`, so a
reader of the whole model (every rollup's schedule) finds them all. `403`/`503`
as queries for an unknown or not yet loaded model.

- **Read-your-writes.** `?revision=<n>` answers from that revision or a newer
  one. The instance waits for it as it does for a user token naming it
  (`XCUBE_CATCH_UP_MS`), else answers `503` with `Retry-After`.
- **Which revision.** Every answer names its revision in `x-xcube-revision`.

#### `POST …/changesets`

```json
{
  "baseRevision": 41,
  "upserts": [{ "folderId": "f7k2", "name": "orders", "kind": "cube", "yaml": "cubes:\n  - name: orders\n…" }],
  "deletes": [{ "folderId": "froot", "name": "old_orders" }],
  "source": { "reason": "publish" }
}
```

It applies the changes to the current items, resolves the changed ones,
compiles the result and stores it as the new current revision. It answers
like the snapshot import: `201` created, `200` the same items as now (a
retry), `409 conflict` on a stale base, `409 mode` for a model still in
files mode, `422 invalid_items` with `errors` of the form
`{ folderId, name, line?, column?, kind, message }`. Each changed item comes
back in `items` as `{ folderId, name, fullName, bindings, dataSource? }`:
- `fullName` is the name: names are one per model (R71);
- `bindings` is each item it refers to, `{ name: name }`, as `GET …/items` gives them;
- a cube's `dataSource` is the data source it queries, as in `GET …/items`, with `extends` naming the cube it extends.

R71's and R72's refusals are `errors` of their own kinds:

| `kind` | When | Names |
| --- | --- | --- |
| `name_in_use` | A name another item holds, in any case; a landed name sent in another case; two of one name in the changeset; a split view's name in use | The caller's item, never where the other is |
| `reference_range` | An item refers to one outside its folder and its ancestors | The referrer and what it refers to, never where that is |

The overlay push and the snapshot import answer the same way.

With `?dryRun=true` it only checks, and takes slice 2's `securityContext`
and `probes`; it answers `200` with `{ valid,
errors, probes, items, itemsHash, currentRevision }`.

**Another writer in between.** A check is made against the revision the
changeset came in on. If it fails while the model moved on meanwhile (for
example, another folder's cube and then its data source were removed), a
publish answers `409 conflict`, for the client to send again. A dry run is
checked once more against what is published now. Neither is refused over a
data source only a superseded revision used.

#### `PUT …/snapshot` with items

`{ baseRevision, folders, items, source }` replaces the whole folder tree and
item set: the first import, and a recovery. A model in items mode refuses a
file set (`409 mode`).

**It changes nothing published that it sends unchanged.** An item whose kind,
folder and authored YAML are what is published keeps what it was resolved to.
Only these are resolved afresh:
- items it adds, changes or moves to another folder;
- items that refer to an item it drops, which are refused then.

What it doesn't send goes, including items in folders its tree drops, which go
with them. An item it sends in a folder its tree lacks is refused (`422`,
kind `folder`).

Sent exactly as published, it answers `200` with nothing changed.

**The items hash** (`itemsHash`) is the SHA-256 of the items sorted by
`folderId + "/" + name` (byte order), as the JSON
`[{"folderId","name","kind","yaml"}, …]`; the client can compute it to know
whether xcube holds its items. Golden vector: the items
`froot/customers` (`"cubes:\n  - name: customers\n"`) and `fsales/orders`
(`"cubes:\n  - name: orders\n"`), both `kind: "cube"`, hash to
`49ef16c81790839fe68a0306e4942506ba81c09e060c18c32341864ff0ffeee4`.

**Errors from Cube's compile** name the item but carry no line: Cube reads
xcube's resolved rewrite of an item, whose lines aren't the author's. YAML
errors, found before anything is resolved, carry the author's line and
column.

#### `GET …/items`

Every item of the current revision:
`{ folderId, name, kind, fullName, bindings: { name: name }, dataSource?, extends? }`,
`fullName` being the name. A cube's `dataSource` is the one it queries, and
what a data source's "cubes that use it" lists (AC-157):
- the one it names, with `default` when it names none;
- for a cube that `extends` another, the one it inherits, however far up, with
  `extends` naming its parent.

It is `null` only when that can't be found.

#### `POST …/resolve`

`{ "folderId": "f7k2", "names": ["Orders", "nope"] }` →
`{ "names": { "Orders": "orders", "nope": null } }`: the item holding each
name, in any case, by its own name, or `null` when none does. Names are one
per model, so the folder changes nothing; it is only checked to be in the
tree. With `"overlay": "<id>"`, the overlay's items stand in for the
published ones of their names (a workspace's pickers, and its check that a
draft's name is free).

#### `GET …/revision`

```json
{
  "model": "dev",
  "generation": "8f0c6f0e-…",
  "current": { "revision": 42, "contentHash": "…", "files": 7, "bytes": 18234,
               "createdAt": "2026-09-26T10:00:00.000Z", "source": { "reason": "publish" } },
  "instance": { "revision": 42, "state": "active" }
}
```

`instance` is what the answering process serves: `active`, `activating`,
`failed` (with `error`) or `none`. `404` when there is no such model.

`rollupOnly` says whether the answering process answers the model's queries
in rollup-only mode: its `orchestratorOptions.rollupOnlyMode` for the model,
else `CUBEJS_ROLLUP_ONLY`, as Cube resolves it. Cube itself reports it
nowhere. Instances may differ: it is the answering one's. `null` where no
Cube is attached. In that mode, a query no pre-aggregation serves is refused
with *No pre-aggregation table has been built for this query yet*.

## Metrics

With `XCUBE_METRICS_PORT` set (9464 by convention), each process, API
instance and refresh worker alike, answers `GET /metrics` on that port in
Prometheus' text format, without auth: the port is for the cluster's scraper
alone, and Cube's API port never serves it. Cube Core exposes no metrics of
its own; xcube counts what Cube logs (`src/metrics/cube-events.ts`), and its
own work. Cube Store's metrics are its own StatsD packets (its select
workers send theirs too), for a `statsd_exporter`.

- **Labels.** `model` is the model a request, query or run is for: a
  Spotfire instance under multi-tenancy. It is one this process follows,
  `none` when nothing names one, and `other` for any else, so it stays
  bounded. A query of a model without connections runs on Cube's shared
  orchestrator, whose queue names no model: `none`. `datasource` is the data
  source's name, never query text, SQL or a security context. `outcome` is
  one of `ok`, `refused`, `error`, `timeout`, `cancelled`. Prometheus adds its
  own `instance`: the pod it scraped.
- **Buckets.** Durations in seconds: 0.005 to 300 s for requests, queries,
  compiles and runs; 1 s to 6 h for pre-aggregation builds.

| Family | Labels | What |
| --- | --- | --- |
| `xcube_build_info` | `version`, `commit`, `cube_version`, `role` (`api`, `refresh_worker`) | 1 |
| `xcube_process_*`, `xcube_nodejs_*` | | Node's own: CPU, memory, heap, GC, event-loop lag (prom-client's defaults) |
| `xcube_http_requests_total`, `xcube_http_request_duration_seconds` | `model`, `route`, `method`, `status_class` | Every request on Cube's API port, by Express's route template (`/cubejs-api/v1/load`, `/cubejs-api/v1/semantic/models/:model/connections/:name/sql`); `unmatched` for none |
| `xcube_http_requests_in_flight` | | Requests being answered |
| `xcube_queries_total`, `xcube_query_duration_seconds` | `model`, `datasource`, `datasource_kind`, `queue_kind`, `outcome` | Queries Cube ran through its queues (`Performing query completed`, `Error while querying`); `queue_kind` is `query`, `pre_aggregation` or `other` (Cube Store reads); the histogram without `datasource` |
| `xcube_queue_wait_seconds` | `model`, `queue_kind` | A query's wait in its queue (`timeInQueue`) |
| `xcube_queue_size`, `xcube_queue_active` | `model`, `queue_kind`, `datasource` | A queue's size as Cube last reported it; its queries running on this process |
| `xcube_continue_wait_total` | `model` | Requests answered `Continue wait` |
| `xcube_load_results_total` | `model`, `served_from` | `/load` requests answered: from a `pre_aggregation`, from the `cache` (the query found, never missed), or from the `source` |
| `xcube_query_cache_lookups_total` | `result` (`hit`, `miss`) | A request's main query looked up in Cube's result cache |
| `xcube_driver_pool_connections` | `model`, `datasource`, `state` (`active`, `idle`, `pending`) | Each live data source's pool, read at the scrape: generic-pool (Oracle, MySQL, PostgreSQL, Redshift), SQL Server's, and xcube's JDBC pool |
| `xcube_driver_pool_acquire_seconds` | `datasource_kind` | A wait for a connection, generic-pool drivers only (SQL Server's pool, the JDBC pool and drivers without one aren't timed) |
| `xcube_refresh_runs_total` | `model`, `outcome` | Scheduled refresh runs: finished `ok`; stopped waiting on builds still running `timeout`; failed `error` |
| `xcube_refresh_last_run_timestamp_seconds` | `model` | When a model's last refresh run ended |
| `xcube_pre_aggregation_builds_total`, `xcube_pre_aggregation_build_duration_seconds` | `model`, `outcome` | Build queries of the pre-aggregation queues, 1 s to 6 h buckets |
| `xcube_model_compiles_total`, `xcube_model_compile_duration_seconds` | `model`, `kind` (`activate`, `import`, `check`), `outcome` | Compiles in the compile lane, the wait for it not counted; a check that found errors is `refused`, as is one the full lane turned away |
| `xcube_compiled_models` | | Compiled revisions held: served, in their grace period, and overlays' |
| `xcube_changesets_total`, `xcube_changeset_duration_seconds` | `model`, `mode` (`apply`, `check`), `outcome` | `POST …/changesets`, compiles included |
| `xcube_token_verifications_total`, `xcube_token_verification_duration_seconds` | `model`, `role`, `outcome` | RS256 tokens on Cube's API: the model's key looked up, the signature checked |
| `xcube_sql_runs_total`, `xcube_sql_run_duration_seconds` | `model`, `kind` (`sql`, `cubestore`, `export`, `describe`, `procedure`, `linked`), `outcome` | SQL runner runs, connect included |

The Cube event names these read are pinned by `test/unit/metrics.test.ts`,
which finds each in the installed Cube's code: an upgrade that renames one
fails there. `test/image/serving.sh` scrapes the port in the image and
checks each family the checks before it moved.

## Introspection API

### Configuration

- **The `introspection` scope.** It is not among Cube's default scopes, so
  grant it with `contextToApiScopes` only to contexts that may see the data
  source's catalog. Cube refuses scopes it doesn't know; the package takes
  `introspection` out before Cube checks the rest.

  ```js
  // cube.js
  module.exports = {
    contextToApiScopes: async (securityContext, defaultScopes) =>
      securityContext.introspect ? ['introspection'] : defaultScopes,
  };
  ```

- **`CUBEJS_INTROSPECTION_MAX_TABLES`** (default `100`): the most tables one
  `/columns` or `/scaffold` request may name.

### Routes

All routes are under `{basePath}/v1/introspection/data-sources` (`basePath`
is `/cubejs-api` by default) and answer as Cube's other routes do: JSON,
`{ "error": … }` on failure.

Each request reads the data source's catalog as it is now. A request that
takes longer than the queue's wait timeout answers
`{ "error": "Continue wait" }` with status `200`, as `/v1/load` does, and
should be retried.

A data source can be browsed when it is declared in `CUBEJS_DATASOURCES` (or
is `default` when none are), or when the data model names it. An unknown data
source answers `404`.

**An overlay's own data source.** With `?overlay={id}`, the `schemas`,
`tables`, `columns` and `scaffold` routes browse a data source that overlay
brings, under the service credential alone, by its name.
- The request is pinned to the overlay's version, as a preview of it is, so
  its catalog is read on the overlay's own orchestrator and driver. A
  published connection of the same name is never used.
- Refusals are `{ "error": …, "code": … }`, as the SQL runner's:
  - `404 unknown_overlay` and `404 unknown_connection`;
  - `400 invalid_overlay_id`;
  - `400 bad_request` for a service token naming no model;
  - `403 forbidden` for any other credential.

Data sources whose driver doesn't load schemas incrementally (Druid, Dremio,
Firebolt, Hive, ksqlDB, MongoBI, Oracle, Pinot, QuestDB, SQLite, Vertica and
the generic JDBC driver) are read in full for each request, and their tables
have no `type`.

#### `GET …/data-sources`

The data sources that can be browsed.

```json
{ "dataSources": [{ "dataSource": "default", "dbType": "postgres" }] }
```

#### `GET …/data-sources/{dataSource}/schemas`

The data source's schemas, sorted by name. `search` keeps those whose name
contains it, ignoring case.

```json
{ "schemas": [{ "name": "public" }, { "name": "sales" }] }
```

#### `GET …/data-sources/{dataSource}/tables`

The tables and views in one or more schemas, sorted by schema and name.

| Parameter | Description | Required |
| --- | --- | --- |
| `schema` | A schema to list. Repeat it to list several | Yes |
| `search` | Keep tables whose name contains this, ignoring case | No |
| `type` | Keep tables of this type: `table`, `view`, `materialized_view` or `external`. Repeat it to keep several | No |
| `limit` | Most tables to return. By default, all | No |
| `offset` | Tables to skip. Defaults to `0` | No |

`type` is `null` when the driver can't tell, and `rawType` is the data
source's own word for it. `total` counts every table that matches, before
`limit` and `offset`.

```json
{
  "tables": [
    { "schema": "public", "name": "orders", "type": "table", "rawType": "BASE TABLE" },
    { "schema": "public", "name": "paid_orders", "type": "view", "rawType": "VIEW" }
  ],
  "total": 2
}
```

#### `POST …/data-sources/{dataSource}/columns`

The columns of up to `CUBEJS_INTROSPECTION_MAX_TABLES` tables, in the order
asked for. `schema` may be `""` for data sources without schemas. `type` is
the Cube type scaffolding gives the column, and a foreign key's `schema` is
`null` when the driver doesn't say. A table the data source doesn't have
answers `404`, naming it.

```json
{ "tables": [{ "schema": "public", "table": "orders" }] }
```

```json
{
  "tables": [{
    "schema": "public",
    "name": "orders",
    "columns": [
      { "name": "id", "rawType": "integer", "type": "number", "primaryKey": true, "foreignKeys": [] },
      { "name": "customer_id", "rawType": "integer", "type": "number", "primaryKey": false,
        "foreignKeys": [{ "schema": "public", "table": "customers", "column": "id" }] },
      { "name": "created_at", "rawType": "timestamp with time zone", "type": "time", "primaryKey": false, "foreignKeys": [] }
    ]
  }]
}
```

**Keys, by driver.**
- **PostgreSQL:** read from `pg_catalog.pg_constraint`, so a login that only
  reads a table sees its keys too. Its `information_schema` lists a table's
  constraints only to a login that owns it, or holds more than SELECT on it.
  A key over several columns pairs them by position.
- **MySQL:** read from `information_schema.KEY_COLUMN_USAGE`, for the tables
  the login can see.
- **None reported:** every other driver. Cube's Redshift driver turns its
  key queries off. SQL Server's, Oracle's, Snowflake's, BigQuery's, Dremio's,
  DuckDB's, Presto's, Trino's and Cube Store's drivers have none.

`foreignKeys` is then `[]` and `primaryKey` `false`. That holds for a stored
connection as for Cube's own data sources.

#### `POST …/data-sources/{dataSource}/scaffold`

A cube for each of the tables, as for `/columns`, returned and not saved.
`format` is `yaml` (the default) or `js`.

Each cube has a dimension per string, boolean, time and key column, a `sum`
for each number named like a measure (`amount`, `total`, `price`…), a
`count`, and joins to the other given tables that foreign keys or
`<table>_id` columns connect it to. `unmappedColumns` lists the table's
columns the cube leaves out, and why: `underscore_prefix`,
`numeric_not_measure` or `not_mapped`.

A cube is named after its table. Tables of the same name in different
schemas, such as `public.orders` and `sales.orders`, are named after both
instead (`public_orders`, `sales_orders`), and joins use those names.

A foreign key that names its target's schema joins the table in that schema,
and nothing when that table isn't given. A foreign key that names no schema,
and a `<table>_id` column, prefer a table in their own schema. Failing that,
such a foreign key joins the first given table of that name in another
schema, and a `<table>_id` column joins a table in another schema only when
it is the one table its name could mean.

Each member is named after its column, in snake_case. Where two members would
share a name, as for the columns `Amount` and `amount`, the first keeps it and
the other gets the lowest free numbered name (`amount_2`), never the
unnumbered name of another column's member. Dimensions are named before
measures, and `count` is kept for the count measure. A key column is one
dimension with `primary_key: true`, whatever its type.

```json
{
  "cubes": [{
    "cube": "orders",
    "fileName": "orders.yml",
    "content": "cubes:\n  - name: orders\n    sql_table: public.orders\n…",
    "table": { "schema": "public", "table": "orders" },
    "unmappedColumns": [
      { "name": "_etl_loaded_at", "rawType": "timestamp without time zone", "reason": "underscore_prefix" }
    ]
  }]
}
```

## Development

```sh
npm ci
npm run typecheck
npm test
```

The integration tests run DuckDB in process, and Postgres, MySQL and Trino
when these name a database to use: `XCUBE_TEST_DATABASE_URL` (a Postgres URL,
for xcube's schema; each suite uses a schema of its own), `INTROSPECTION_TEST_POSTGRES=host:port`
(user, password and database `test`), `INTROSPECTION_TEST_MYSQL=host:port`
(user `root`, password `test`, database `test`) and
`INTROSPECTION_TEST_TRINO=host:port` (its `tpch` catalog; run as
`USER=presto`).

`test/image/serving.sh <image>` boots an image serving models against a
Postgres, imports a snapshot and queries it; CI runs it on every build.

`test/image/duckdb.sh <image>` runs the image on a docker network with no way
out, beside an S3 store: DuckDB's extensions must load from the image, and
an S3 connection must read its own location and nothing else. CI doesn't run
it.

## Moving to another Cube version

xcube relies on parts of Cube that a release can change. Each has a check
that fails when it changes:

| What | Checked by |
| --- | --- |
| Every hook xcube overrides (server core, gateway, compiler API, server) | The typecheck: each is marked `override` (`noImplicitOverride`) |
| Protected members xcube reads (`compilerCache`, `QueryCache`'s `cachePrefix`) | The typecheck: each is read from a subclass, never through a cast |
| Deep imports (`CubePropContextTranspiler`, `transform-meta-extended`, `Python3Lexer`) | The typecheck |
| One Cube version everywhere: `peerDependencies`, `devDependencies`, what is installed, the `Dockerfile` | `test/unit/cube-contract.test.ts` |
| The environment variable names behind `getEnv` keys xcube sets or reads | `test/unit/cube-contract.test.ts` |
| The text of Cube's compile errors, which xcube places by file and line | `test/unit/errors.test.ts`, on a live compile |
| `prepareCompiler` building its join graph from the `JoinGraph` module's export; which measures make Cube refuse a keyless cube's joins (`buildJoinEdges`) and when it counts a cube's rows repeated (`findMultiplicationFactorFor`), both mirrored in `src/model/joins.ts` | `test/unit/joins.test.ts`, on live compiles, and `test/integration/keyless-joins.test.ts` on both planners |
| `prepareCompiler` building its validator from the `CubeValidator` module's export, which checks each pre-aggregation with its `meta` set aside | `test/unit/meta.test.ts`, on live compiles and both planners |
| Cube's transpiler finding a cube's `extends` by substring at any depth (`CubePropContextTranspiler.knownIdentifiersInjectVisitor`), and YAML's step reading any key named `extends` as the cube's (`YamlCompiler.transpileYaml`): `src/model/exact-extends.js` matches the cube's own key only, in the main thread and in Cube's transpiler worker pool (`workerpool.pool`, pointed at `transpile-worker.js`). A member named with "extends" no longer fails its model. Cube's native transpiler (`CUBEJS_TRANSPILATION_NATIVE`) isn't patched | `test/unit/extends.test.ts`, through the worker pool |
| Tesseract building a time series from the data with the DuckDB dialect's `generated_time_series_*` templates | `test/integration/duckdb-series.test.ts`, on an in-process DuckDB |
| Cube's legacy planner rendering measures (`renderSqlMeasure`), leaf measures (`collectLeafMeasures`) and multiplied cubes (`multipliedJoinRowResult`), which row-sets build on | `test/integration/rowset.test.ts`: aggregates over a row-set equal `/v1/load`'s, fan-out, policies and views included |
| `QueryCache.cacheRefreshKeyResult` taking `waitForRenew` for a refresh key, which an engine's refresh keys are read with | The typecheck, and `test/integration/engine-1j.test.ts` (C1 d: the first request past a new version is answered fresh) |
| Cube's queue keeping an error's message alone, which an engine error's code rides on | `test/integration/engine-1j.test.ts` (C6) |
| Tesseract compiling a member's SQL through the dialect's `compileMemberSql`, and the legacy planner through `autoPrefixAndEvaluateSql`, each with the member's own `sql` function, which zoneless dimensions are found by | `test/integration/engine-zoneless.test.ts`, on both planners (`/v1/load`, row-sets) |
| Cube's DuckDB cell encoding, which wechart's engine copies | `test/integration/engine.test.ts`, whose stand-in engine encodes with Cube's `Transform.ts` |
| The queue options Cube builds, with xcube's heartbeat | `test/unit/config.test.ts`, through Cube's own `OptsHandler` |
| A running query's cancel from an instance that hasn't opened its queues | `test/integration/builds.test.ts`, on the memory queue and Cube Store |
| Each driver's option names: every connection field reaches the driver, and no `CUBEJS_DB_*` or `PG*` value does | `test/image/drivers-env.js`, in the image (CI) |
| Policies, routing, overlays, connections and refresh, end to end | The integration tests and `test/image/serving.sh` |
| DuckDB's extensions for the image's platform, and its `allowed_directories` on `s3://` | `test/image/duckdb.sh`, in the image (by hand) |
| node-java (`jdbc/package-lock.json`) built against the image's JRE 21, the JVM started only with a JDBC connection, the helper's cells, binds, time limit and cancel | `test/image/jdbc.js`, in the image, offline and against a PostgreSQL through its JDBC driver (by hand) |

To move:

1. Set the new version in `peerDependencies`, `devDependencies` and the
   `Dockerfile`'s `CUBE_VERSION`, and `npm install`.
2. Run `npm run typecheck` and `npm test` with the integration databases
   (see Development), then build the image and run `test/image/serving.sh`
   and `test/image/drivers-env.js` in it.
3. Compare `src/scaffolding` with the new version's
   `packages/cubejs-schema-compiler/src/scaffolding`, and the queries in
   `src/catalog/views.ts` with the drivers', and carry over what changed.
