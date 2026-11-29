---
packages:
  npm:fumadb: minor
---

## Return the Rows of `updateMany()`

- `updateMany()` returns a query with `forceReturning()`, which resolves to the matched rows after the update. Like `upsert()`, the query is lazy: an `updateMany()` that is never awaited doesn't run.
- Custom `ORMAdapter` implementations receive `returning` in `updateMany()`, and return the rows as `rows`. With Convex, redeploy your handler.
