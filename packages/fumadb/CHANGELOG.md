## fumadb@0.9.1

### Conditional Updates on Prisma

When Prisma emulates `updateMany().forceReturning()`, it checks the original condition in one bulk update per attempt. A partial match rolls back. FumaDB retries standalone writes. Inside an explicit transaction, the caller receives a conflict and can retry the whole transaction.

### Soft Foreign Keys

Parent writes and their cascades run in the same transaction. Child inserts hold the parent reference through commit, and upserts recheck their condition when updating an existing row.

### Reusing a Write Query

Awaiting the same `updateMany()` or `upsert()` query and calling `forceReturning()` on it can no longer execute the write twice. Call `forceReturning()` first if you need the rows.

### Convex Transaction Rollback

Regenerate and deploy the Convex schema and handler before upgrading the client. Convex transactions still span multiple mutations. If another writer changes a document before rollback, rollback reports a conflict and leaves the writes in place.

## fumadb@0.9.0

### CLI for Several Libraries

`createCli()` takes several libraries: `createCli({ db: [chat, auth], ... })`. `generate` writes them into one file, and `migrate` migrates each of them.

### Return the Rows of `updateMany()`

- `updateMany()` returns a query with `forceReturning()`, which resolves to the matched rows after the update. Like `upsert()`, the query is lazy: an `updateMany()` that is never awaited doesn't run.
- Custom `ORMAdapter` implementations receive `returning` in `updateMany()`, and return the rows as `rows`. With Convex, redeploy your handler.

## fumadb@0.8.0

### Aggregation

- `aggregate()` counts rows and computes the `sum`, `avg`, `min` and `max` of columns in the database, on every adapter.
- `groupBy` aggregates each group of rows, a null is a group of its own.
- `orderBy`, `limit` and `offset` sort and page the groups, e.g. `orderBy: ["sum.size", "desc"]`.
- Nulls are skipped. When a column has no value, like SQL, its aggregates are `null`.
- Custom `ORMAdapter` implementations must implement `aggregate`.

### Compare Columns

- `b.ref()` references another column of the same table, as the right-hand side of `=`, `!=`, `>`, `>=`, `<` and `<=`: `b("downloadCount", "<", b.ref("maxDownloads"))`.
- Both columns must have the same value type. A null on either side never matches, on every adapter.
- The Prisma adapter uses Prisma field references, MongoDB uses `$expr`.

### Decimal Columns

- `decimal` columns are returned as numbers on every adapter. Kysely and Drizzle returned strings on PostgreSQL, CockroachDB, MySQL and MSSQL, and Prisma returned `Decimal` objects.

### Decimal Precision

- `decimal(p, s)` sets the precision and scale of a decimal column, e.g. `column("price", "decimal(10, 2)")`. Changing it in a new schema version migrates the column.
- A plain `decimal` is `decimal(38, 16)` on every SQL database. MySQL and MSSQL used to create `decimal(10, 0)` and `decimal(18, 0)`, which dropped the fractional part.
- Generated Drizzle, Prisma and TypeORM schemas use the same precision. TypeORM used to create an integer column, and Prisma on MongoDB now uses `Float`.
- On MySQL and MSSQL, the next migration in `from-database` mode alters existing `decimal` columns to `decimal(38, 16)`. With `from-schema`, they keep their type until you alter them.

### Integer Columns on Drizzle MySQL

- Generated Drizzle schemas for MySQL declare `integer` columns with `int()`. They used to call `integer()`, which `drizzle-orm/mysql-core` doesn't export, so importing the schema failed.

### Consistent Numbers & Nested Transactions

- Kysely returns `integer` columns as numbers on CockroachDB, and MongoDB returns `bigint` columns as `bigint`.
- A `transaction()` called inside a transaction joins it, on every adapter. MSSQL used to throw when an `updateMany` on a referenced table ran in a transaction.

### Generate Several Libraries

- `generateSchema()` from `fumadb` generates the Prisma, Drizzle or TypeORM schema of several libraries into one file: `generateSchema([chatClient, authClient])`.
- Shared code like `pgSchema()` and Drizzle `relations` is declared once, so libraries in the same PostgreSQL schema work with drizzle-kit.
- The `generateSchema` of a custom adapter receives the list of libraries to generate.

### Atomic Increment

- `increment(step)` from `fumadb/query` updates an `integer`, `bigint` or `decimal` column relative to its current value, in `updateMany` and in the `update` of `upsert`: `set: { viewCount: increment(1) }`.
- It runs in the same statement, so concurrent increments are never lost. A negative step decrements, and a null stays null.
- On Prisma, `updateMany` maps column names to Prisma field names, like the other queries.

### Matched Row Count

- `updateMany` and `deleteMany` resolve to `{ count }`, the number of rows matched by `where`, on every adapter.
- `updateMany` counts the rows it matched, also when the new values equal the current ones.
- Rows changed by cascading foreign keys are not counted.
- Custom `ORMAdapter` implementations must return `{ count }` from `updateMany` and `deleteMany`.

### Chaining Name Variants

- `names.schema()` and `names.prefix()` keep the names set by an earlier `names()` call. `names.schema()` used to reset the Drizzle and Prisma names of tables.
- Generated TypeORM relations refer to the entity class of the related table when its SQL name is overridden.

### Paging

- `findMany` with `offset` and no `limit` works on MySQL and SQLite, with Kysely and Drizzle.
- `findMany` with both `offset` and `limit` works on MSSQL with Kysely.
- MongoDB sorts the rows of `findMany` before applying `offset` and `limit`. It used to sort only the rows of the page.

## fumadb@0.7.3

### Literal Matching in String Operators

- On the Kysely and Drizzle adapters, `contains`, `starts with`, `ends with` and their `not` variants match `%` and `_` as literal characters instead of wildcards.
- On the MongoDB adapter, the same operators match regular expression characters like `.` and `[` as literal characters.
- Fix `b.not()` on the Prisma and MongoDB adapters.

## fumadb@0.7.2

### PostgreSQL Schema

- Place tables in a PostgreSQL schema by setting their SQL name to `schema.table`, or with `names.schema()` for all tables.
- The migrator creates the schema and moves existing tables into it. Generated Drizzle, Prisma and TypeORM schemas declare it.
- `from-database` migrations on PostgreSQL only introspect the current schema and the schemas of your tables.

### UTC Timestamps on Kysely

- On PostgreSQL and MySQL, the Kysely adapter stores and reads `timestamp` columns in UTC, the same as Drizzle and Prisma, whatever the time zone of the process is.
- Rows written by earlier versions in a process outside UTC keep their local time.

## fumadb@0.7.1

### Settings Table on Drizzle & Prisma

- The `value` column of the settings table is `text` in generated Drizzle and Prisma schemas, the same as the Kysely migrator.
- Generated Prisma schemas for MySQL use the expression form for defaults of `string` columns, which MySQL requires for `text` columns.

### Unique Constraint Errors

- `create`, `createMany`, `updateMany` and `upsert` throw a `UniqueConstraintError` (exported from `fumadb`) when a write violates a unique constraint or the primary key, on every adapter.
- `constraint` is the name of the violated unique constraint in the schema.
- The error from the database driver is now `cause`, so check driver error codes on `cause` instead of the thrown error.

## fumadb@0.7.0

### Consistent migrations and generated schemas across adapters

- `migrateTo()` and `migrateToLatest()` run the custom `up` (or `down`) of every schema between the current and target version, including the first schema on a fresh database.
- The settings table has the same `key`/`value` shape on Kysely, Drizzle and Prisma. Drizzle and Prisma read the version from the default value of `value` in the generated schema.
- Generated Drizzle schemas no longer import `fumadb/cuid`. The Drizzle adapter generates runtime default values like other adapters.
- Generated Drizzle schemas declare `bigint` columns with `{ mode: "bigint" }` on PostgreSQL and MySQL.
- SQLite stores `bigint` as `integer`, `json` as `text` and `timestamp` as epoch milliseconds on every adapter. The `now` default writes epoch milliseconds too. Existing `blob` bigints and `CURRENT_TIMESTAMP` strings are still readable.
- MySQL uses `datetime(3)` for `timestamp` on Kysely and Drizzle, and Prisma uses `@db.Text` for `string`.
- Generated Prisma and Drizzle schemas keep the names of unique constraints.
- `bigint` columns are read as `bigint` on every database.
- Fixed Drizzle `findMany()` and `findFirst()` without `where` on drizzle-orm 1.x.

### Support drizzle-orm 1.0.0-rc.5 on MSSQL

- The Drizzle adapter detects relations v2 (`defineRelations()`) from the drizzle instance, so MSSQL works with `drizzle({ connection, relations })` on drizzle-orm 1.0.0-rc.5.
- MSSQL instances on earlier 1.x releases keep using relations v1.

### Non-unique indexes, index prefix lengths and column collation

- `table.index(name, columns)` declares a non-unique index. It is created by the migrator, kept when SQLite recreates a table, and generated for Drizzle and Prisma.
- `unique()` and `index()` accept `{ length: { column: 512 } }` for MySQL index prefix lengths.
- `column.collate({ mysql: "utf8mb4_bin" })` sets the column collation per database. Prisma has no collation attribute, so Prisma schemas ignore it.

## fumadb@0.6.0

### Fix Convex adapter sending SQL table names, and make `upsert()` atomic

The Convex adapter addressed two of its operations by the table's SQL name while the mutation
handler looks tables up by their ORM name. Any table declared with a database name that differs
from its ORM key — `table("db_users", { ... })` — made every `deleteMany()` fail with
`Unknown table: db_users`. `upsert()` had the same defect, but could never surface it: the soft
transaction polyfill defines its own `upsert` and shadowed the adapter's, so Convex upserts always
took the polyfill's `findFirst` + `create`/`updateMany` path.

The adapter's `upsert()` now runs, and runs as a single Convex mutation. Convex executes each
mutation in its own transaction, so the row is looked up and written atomically instead of racing
between two round trips, and `forceReturning()` gets the row back from the same call rather than
issuing a follow-up query. The polyfill is still used inside `transaction()`, where the intermediate
writes have to be recorded so they can be rolled back.

Operations performed outside of `transaction()` no longer record undo entries that nothing could
ever roll back, which previously grew unboundedly for the lifetime of the process.

Convex functions must be pushed again after upgrading: the client now sends an upsert action, which
it never did before.

### Fix Kysely adapter failing to import on Kysely 0.29

Kysely 0.29 moved the migration API out of its root entry, so `DEFAULT_MIGRATION_TABLE` and
`DEFAULT_MIGRATION_LOCK_TABLE` no longer exist there at runtime — only as deprecated type-level
tombstones. Importing `fumadb/adapters/kysely` threw `SyntaxError: The requested module 'kysely'
does not provide an export named 'DEFAULT_MIGRATION_LOCK_TABLE'`. These constants are now imported
from `kysely/migration`.

Under bundlers such as Vite, the missing exports resolved to `undefined` instead of throwing. That
made the CockroachDB introspector filter on `relname != NULL`, which matches no rows — so
introspection reported every database as empty, and `from-database` migration generation emitted
`CREATE TABLE` for tables that already existed instead of altering them.

### Fix unresolvable peer dependency on npm

`npm install fumadb` failed outright with `ERESOLVE` unless `--legacy-peer-deps` was passed:
fumadb declares an optional peer of `typeorm: ^1`, but depended on `kysely-typeorm@^0.3.0`, whose
own peer is `typeorm: ">= 0.3.0 < 0.4.0"` — the two ranges are mutually unsatisfiable, and no
published version of kysely-typeorm supports TypeORM 1.x.

The TypeORM Kysely dialect is now vendored into the TypeORM adapter (a verbatim port of
kysely-typeorm v0.3.0, MIT, retyped against TypeORM 1.x) and the dependency has been dropped, so
fumadb installs cleanly on npm without any flags.

### Add `forceReturning()` to `upsert()`

`orm.upsert()` now returns a query that can produce the created/updated row:

```ts
const user = await orm
  .upsert("users", {
    where: (b) => b("id", "=", "bob"),
    create: { id: "bob", name: "Bob" },
    update: { name: "Bob" },
  })
  .forceReturning();
```

Databases with a returning clause (PostgreSQL, CockroachDB, SQLite and MS SQL Server on Kysely/Drizzle,
and every provider on Prisma) obtain the row from the write itself, saving a round trip. The others run
one extra query, so the method is available regardless of the database being used.

Awaiting `upsert()` without `forceReturning()` behaves as before and still returns `void`, but note the
query is now lazy: it is executed when the returned value is awaited.

## fumadb@0.5.1

### Update legacy usages of Kysely Introspector API

# fumadb

## 0.5.0

### Minor Changes

- 394ac42: Support Drizzle ORM v1, including MSSQL.

## 0.4.0

### Minor Changes

- 8c6d331: Update TypeORM optional peer dep to 1.0.0

### Patch Changes

- 8c6d331: Improve performance for migration engine

## 0.3.0

### Minor Changes

- d87478f: Support Prisma 7

## 0.2.2

### Patch Changes

- a262b62: fix: properly serialize JSON fields on insert

## 0.2.1

### Patch Changes

- bbd0ac4: fix: prismaAdapter to handle unique constraint violations gracefully

## 0.2.0

### Minor Changes

- 03ec630: feat: supports uuid column

## 0.1.2

### Patch Changes

- 51bd4a2: adapter expose name field

## 0.1.1

### Patch Changes

- f35742b: Simplify semver imports

## 0.1.0

### Minor Changes

- 155c48b: [breaking] Change syntax for column builder to simplify types

  ```ts
  import { table, column, idColumn } from "fumadb/schema";

  const users = table("users", {
    // `defaultTo# fumadb for generated default value
    id: idColumn("id", "varchar(255)").defaultTo$("auto"),
    timestamp: column("timestamp", "date").defaultTo$("now"),
    name: column("name", "string").defaultTo$(() => myFn()),

    // or database-level default value
    image: column("image", "string").defaultTo("haha"),

    // nullable
    email: column("email", "string").nullable(),
  });
  ```

### Patch Changes

- a681f98: Support composite unique constraints
- d8acc31: Improve `from-database` migration to introspect varchar length

## 0.0.9

### Patch Changes

- a1dc58c: disallow disabling tables to avoid breaking relations
- 94a6168: Support internal version control on all adapters
- 009d838: Support backward compatible `orm()` API, deprecate `abstract`
- 65d9e96: Migrate SQLite specific transformations to dedicated transformer
- a0b2a88: Default to drop unused tables to avoid conflicts with custom `up`/`down`
- 8525880: Support name variants migration on consumer-side without history.
- 6158b45: Fix condition builder types
- 65d9e96: Support migration transformer API

## 0.0.8

### Patch Changes

- e681b1a: Fix default value auto migration
- 5c702a1: [breaking] Require string table name instead of table object in relation builder
- 41336be: Improve CLI experience
- b217b3c: Introduce schema variants

## 0.0.7

### Patch Changes

- 691e0f9: Remove parameters from output migration SQL
- 849273e: MongoDB [breaking]: Use the missing field instead of using NULL
- 849273e: Drop SQL only `<>` operator
- 51f6494: Implement MongoDB migration engine
- 142cb38: Support `createAdapter()` API
- 51f6494: Make `createMigrator` sync

## 0.0.6

### Patch Changes

- a19ff3c: [Breaking] Remove abstract table/column API, use string instead
- 736c28c: Breaking: Redesign API to support adapters with `fumadb().client()` function, drop the old `configure()`
- aaf30ae: Support name variants API
- 5e675ee: Implement application-level foreign key layer for MongoDB

## 0.0.5

### Patch Changes

- cfbe836: Implement soft transaction + return ids on `createMany`
- 9c86db9: support duplicated null values for MongoDB
- 9c86db9: Support relation disambiguation

## 0.0.4

### Patch Changes

- 3eadb6d: Implement Binary type
- 115fe92: Use new migration strategy that compares with schema

## 0.0.3

### Patch Changes

- 537670c: reduce unnecessary size

## 0.0.2

### Patch Changes

- ca9bb6f: fix release

## 0.0.1

### Patch Changes

- 2f492a9: Initial release (Not ready for production use yet).
