---
packages:
  npm:fumadb: patch
---

## Conditional Updates on Prisma

When Prisma emulates `updateMany().forceReturning()`, it checks the original condition in one bulk update per attempt. A partial match rolls back. FumaDB retries standalone writes. Inside an explicit transaction, the caller receives a conflict and can retry the whole transaction.

## Soft Foreign Keys

Parent writes and their cascades run in the same transaction. Child inserts hold the parent reference through commit, and upserts recheck their condition when updating an existing row.

## Reusing a Write Query

Awaiting the same `updateMany()` or `upsert()` query and calling `forceReturning()` on it can no longer execute the write twice. Call `forceReturning()` first if you need the rows.

## Convex Transaction Rollback

Regenerate and deploy the Convex schema and handler before upgrading the client. Convex transactions still span multiple mutations. If another writer changes a document before rollback, rollback reports a conflict and leaves the writes in place.
