---
packages:
  npm:fumadb: minor
---

## Return the Rows of `updateMany()`

- `updateMany()` returns a query with `forceReturning()`, which resolves to the rows matched by `where` with their values after the update: `await orm.updateMany("links", { where, set }).forceReturning()`. Awaiting the query still resolves `{ count }`.
- PostgreSQL, CockroachDB, SQLite and MS SQL Server (Kysely, Drizzle) and Prisma on PostgreSQL, CockroachDB and SQLite return the rows from the update statement itself. MySQL (Kysely, Drizzle) locks the matched rows, updates and reads them in a transaction, and MongoDB runs it in a transaction that conflicts with concurrent writes. Prisma on MySQL, MS SQL Server and MongoDB matches the rows before the update, so concurrent conditional writes may both land. With Convex, redeploy your handler.
- Like `upsert()`, the query is lazy: it is executed when awaited, so an `updateMany()` that is never awaited no longer runs. `UpsertQuery` and `UpdateManyQuery` are typed as a `Promise`, so they fit `transaction((tx) => tx.updateMany(...))`.
- On soft foreign keys (MSSQL, MongoDB), `updateMany()` only goes through the foreign key handling when it sets a referenced column, so other updates run as one statement.
- Custom `ORMAdapter` implementations receive `returning` in `updateMany()`, and return the rows as `rows`.
