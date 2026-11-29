---
packages:
  npm:fumadb: minor
---

## CLI for Several Libraries

- `createCli()` from `fumadb/cli` takes several libraries: `createCli({ db: [chat, auth], command: "my-app", version: "1.0.0" })`. A single `db` works as before.
- `generate` writes the libraries into one file: the schema of `generateSchema()` with Prisma and Drizzle, and the SQL of each library in order with Kysely and TypeORM.
- `migrate`, `migrate:up` and `migrate:down` migrate each library in order.
- The `[version]` argument is `latest` for every library, or one version for each library: `generate 1.0.0 latest`. The versions are checked before any library is migrated.
- `main()` takes optional arguments in the shape of `process.argv`, which is the default.
