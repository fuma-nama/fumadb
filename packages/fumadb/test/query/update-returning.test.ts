import { expect, test } from "vitest";
import { fumadb, UniqueConstraintError } from "../../src";
import { kyselyAdapter } from "../../src/adapters/kysely";
import { fromPrisma } from "../../src/adapters/prisma/query";
import { mongoAdapter } from "../../src/adapters/mongodb";
import { type AbstractQuery, increment } from "../../src/query";
import { column, idColumn, schema, table } from "../../src/schema";
import {
  databases,
  drizzleTests,
  initDrizzleClient,
  initPrismaClient,
  kyselyTests,
  prismaTests,
  resetDB,
  resetMongoDB,
} from "../shared";

const v1 = schema({
  version: "1.0.0",
  tables: {
    links: table("links", {
      id: idColumn("id", "varchar(255)"),
      slug: column("slug", "varchar(255)").unique(),
      status: column("status", "varchar(255)"),
      downloads: column("downloads", "integer"),
      maxDownloads: column("max_downloads", "integer").nullable(),
      size: column("size", "bigint"),
      price: column("price", "decimal(10, 2)").nullable(),
      active: column("active", "bool"),
      expiresAt: column("expires_at", "timestamp").nullable(),
    }),
    clicks: table("clicks", {
      id: idColumn("id", "varchar(255)"),
      slug: column("slug", "varchar(255)"),
      hits: column("hits", "integer"),
    }),
  },
  relations: {
    links: (b) => ({
      clicks: b.many("clicks"),
    }),
    clicks: (b) => ({
      link: b.one("links", ["slug", "slug"]).foreignKey({ onUpdate: "CASCADE" }),
    }),
  },
});

const myDB = fumadb({
  namespace: "update_returning",
  schemas: [v1],
});

const expiresAt = new Date("2030-01-02T03:04:05.000Z");

/**
 * `updateMany().forceReturning()` returns the rows matched by the update, as the update left them.
 */
async function run(orm: AbstractQuery<typeof v1>) {
  await orm.createMany("links", [
    {
      id: "a",
      slug: "a",
      status: "pending",
      downloads: 0,
      maxDownloads: 2,
      size: 10n,
      price: 1.5,
      active: true,
      expiresAt,
    },
    {
      id: "b",
      slug: "b",
      status: "pending",
      downloads: 5,
      maxDownloads: null,
      size: 20n,
      price: null,
      active: false,
      expiresAt: null,
    },
    {
      id: "c",
      slug: "c",
      status: "done",
      downloads: 1,
      maxDownloads: 1,
      size: 30n,
      price: 12.25,
      active: true,
      expiresAt: null,
    },
  ]);

  const get = (id: string) => orm.findFirst("links", { where: (b) => b("id", "=", id) });
  const sorted = <T extends { id: string }>(rows: T[]) =>
    [...rows].sort((a, b) => a.id.localeCompare(b.id));

  // awaiting the query still resolves the matched count
  expect(
    await orm.updateMany("links", { where: (b) => b("id", "=", "c"), set: { size: 31n } }),
  ).toEqual({ count: 1 });

  // the query is lazy: it is only executed when awaited, once
  void orm.updateMany("links", { where: (b) => b("id", "=", "c"), set: { status: "lazy" } });
  const query = orm.updateMany("links", {
    where: (b) => b("id", "=", "c"),
    set: { downloads: increment(1) },
  });
  await query;
  await query;
  await expect(query.forceReturning()).rejects.toThrow("before awaiting");

  expect(await get("c")).toMatchObject({ status: "done", downloads: 2 });
  const returning = orm.updateMany("links", {
    where: (b) => b("id", "=", "c"),
    set: { downloads: increment(1) },
  });
  const [updated, count] = await Promise.all([returning.forceReturning(), returning]);
  expect(updated[0]!.downloads).toBe(3);
  expect(count).toEqual({ count: 1 });
  expect((await get("c"))!.downloads).toBe(3);
  await orm.updateMany("links", { where: (b) => b("id", "=", "c"), set: { downloads: 1 } });

  // the rows of the update, with every column, after the update
  const rows = await orm
    .updateMany("links", {
      where: (b) => b("status", "=", "pending"),
      set: { status: "done", price: 9.75, active: true, downloads: increment(1) },
    })
    .forceReturning();

  expect(sorted(rows)).toEqual([
    {
      id: "a",
      slug: "a",
      status: "done",
      downloads: 1,
      maxDownloads: 2,
      size: 10n,
      price: 9.75,
      active: true,
      expiresAt,
    },
    {
      id: "b",
      slug: "b",
      status: "done",
      downloads: 6,
      maxDownloads: null,
      size: 20n,
      price: 9.75,
      active: true,
      expiresAt: null,
    },
  ]);
  // the same rows as a read
  expect(sorted(rows)).toEqual(
    sorted(await orm.findMany("links", { where: (b) => b("id", "in", ["a", "b"]) })),
  );

  // a column set to null
  expect(
    (
      await orm
        .updateMany("links", { where: (b) => b("id", "=", "a"), set: { price: null } })
        .forceReturning()
    ).map((row) => row.price),
  ).toEqual([null]);
  // no matching row
  expect(
    await orm
      .updateMany("links", { where: (b) => b("id", "=", "nothing"), set: { status: "x" } })
      .forceReturning(),
  ).toEqual([]);
  expect(
    await orm.updateMany("links", { where: () => false, set: { status: "x" } }).forceReturning(),
  ).toEqual([]);
  expect(await orm.updateMany("links", { where: () => false, set: { status: "x" } })).toEqual({
    count: 0,
  });

  // a conditional write: it lands (and returns the row) until the limit is reached
  const limited = (id: string) =>
    orm
      .updateMany("links", {
        where: (b) =>
          b.and(
            b("id", "=", id),
            b.or(b.isNull("maxDownloads"), b("downloads", "<", b.ref("maxDownloads"))),
          ),
        set: { downloads: increment(1) },
      })
      .forceReturning();

  expect((await limited("a")).map((row) => row.downloads)).toEqual([2]);
  expect(await limited("a")).toEqual([]);
  expect((await limited("b")).map((row) => row.downloads)).toEqual([7]);
  expect(await limited("c")).toEqual([]);
  expect((await get("a"))!.downloads).toBe(2);

  // ten callers and three downloads left: exactly three of them land
  await orm.updateMany("links", {
    where: (b) => b("id", "=", "c"),
    set: { downloads: 0, maxDownloads: 3 },
  });
  const results = await Promise.all(Array.from({ length: 10 }, () => limited("c")));

  expect(results.filter((rows) => rows.length > 0)).toHaveLength(3);
  expect((await get("c"))!.downloads).toBe(3);

  // each concurrent write receives the value its own update produced
  await orm.create("clicks", { id: "counter", slug: "a", hits: 0 });
  const concurrent = await Promise.all(
    Array.from({ length: 10 }, () =>
      orm
        .updateMany("clicks", {
          where: (b) => b("id", "=", "counter"),
          set: { hits: increment(1) },
        })
        .forceReturning(),
    ),
  );
  expect(concurrent.every((result) => result.length === 1)).toBe(true);
  expect(concurrent.map(([row]) => row!.hits).sort((a, b) => a - b)).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
  ]);
  await orm.deleteMany("clicks", { where: (b) => b("id", "=", "counter") });

  // without `where`, every row
  const all = await orm.updateMany("links", { set: { status: "all", size: 1n } }).forceReturning();
  expect(sorted(all).map((row) => [row.id, row.status, row.size])).toEqual([
    ["a", "all", 1n],
    ["b", "all", 1n],
    ["c", "all", 1n],
  ]);

  // a transaction: the rows are returned inside it, and rolled back with it
  await expect(
    orm.transaction(async (tx) => {
      const [row] = await tx
        .updateMany("links", { where: (b) => b("id", "=", "a"), set: { status: "tx" } })
        .forceReturning();

      expect(row!.status).toBe("tx");
      throw new Error("rollback");
    }),
  ).rejects.toThrowError("rollback");
  expect((await get("a"))!.status).toBe("all");

  const inTransaction = await orm.transaction((tx) =>
    tx
      .updateMany("links", { where: (b) => b("id", "=", "a"), set: { status: "tx" } })
      .forceReturning(),
  );
  expect(inTransaction.map((row) => row.status)).toEqual(["tx"]);
  expect((await get("a"))!.status).toBe("tx");

  // the foreign keys of other tables follow the updated rows
  await orm.createMany("clicks", [
    { id: "1", slug: "a", hits: 0 },
    { id: "2", slug: "b", hits: 0 },
  ]);
  const renamed = await orm
    .updateMany("links", { where: (b) => b("id", "=", "a"), set: { slug: "renamed" } })
    .forceReturning();

  expect(renamed.map((row) => row.slug)).toEqual(["renamed"]);
  expect(
    (await orm.findMany("clicks", { orderBy: ["id", "asc"] })).map((click) => click.slug),
  ).toEqual(["renamed", "b"]);

  // Two callers try to rename the same referenced key. Only the winner may cascade.
  const claims = await Promise.all(
    ["first", "second"].map((slug) =>
      orm
        .updateMany("links", { where: (b) => b("slug", "=", "renamed"), set: { slug } })
        .forceReturning(),
    ),
  );
  const winners = claims.flat();
  expect(winners).toHaveLength(1);
  const winner = winners[0]!.slug;
  expect((await get("a"))!.slug).toBe(winner);
  expect((await orm.findFirst("clicks", { where: (b) => b("id", "=", "1") }))!.slug).toBe(winner);

  await expect(
    orm.transaction(async (tx) => {
      await tx.updateMany("links", {
        where: (b) => b("slug", "=", winner),
        set: { slug: "rolled-back" },
      });
      expect((await tx.findFirst("clicks", { where: (b) => b("id", "=", "1") }))!.slug).toBe(
        "rolled-back",
      );
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");

  // failures are still errors, and change nothing
  await expect(
    orm
      .updateMany("links", { where: (b) => b("id", "=", "a"), set: { slug: "b" } })
      .forceReturning(),
  ).rejects.toBeInstanceOf(UniqueConstraintError);
  expect((await get("a"))!.slug).toBe(winner);
  expect((await orm.findFirst("clicks", { where: (b) => b("id", "=", "1") }))!.slug).toBe(winner);
  // A new reference and a RESTRICT delete cannot both commit.
  const outcomes = await Promise.allSettled([
    orm.create("clicks", { id: "new-click", slug: "c", hits: 0 }),
    orm.deleteMany("links", { where: (b) => b("slug", "=", "c") }),
  ]);
  expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
  const child = await orm.findFirst("clicks", { where: (b) => b("id", "=", "new-click") });
  expect(Boolean(await get("c"))).toBe(Boolean(child));
}

test.each(kyselyTests)(
  "updateMany forceReturning kysely ($provider)",
  { timeout: Infinity },
  async (item) => {
    await resetDB(item.provider);
    const client = myDB.client(
      kyselyAdapter({
        db: item.db,
        provider: item.provider,
      }),
    );

    const migrator = await client.createMigrator();
    await migrator.migrateToLatest().then((res) => res.execute());

    await run(client.orm("1.0.0"));
  },
);

// MSSQL, MongoDB (and Drizzle on MSSQL) always use soft foreign keys, covered by the tests of their own
test.each(kyselyTests.filter((item) => ["postgresql", "mysql", "sqlite"].includes(item.provider)))(
  "updateMany forceReturning kysely with soft foreign keys ($provider)",
  { timeout: Infinity },
  async (item) => {
    await resetDB(item.provider);
    const client = myDB.client(
      kyselyAdapter({
        db: item.db,
        provider: item.provider,
        relationMode: "fumadb",
      }),
    );

    const migrator = await client.createMigrator();
    await migrator.migrateToLatest().then((res) => res.execute());

    const orm = client.orm("1.0.0");
    await run(orm);
    const claim = () =>
      orm
        .upsert("clicks", {
          where: (b) => b.and(b("id", "=", "1"), b("hits", "=", 0)),
          update: { hits: increment(1) },
          create: { id: "second", slug: "b", hits: 0 },
        })
        .forceReturning();
    const rows = await Promise.all([claim(), claim()]);
    expect(rows.map((row) => [row.id, row.hits]).sort()).toEqual([
      ["1", 1],
      ["second", 0],
    ]);
  },
);

test.each(drizzleTests)("updateMany forceReturning drizzle ($provider)", async (item) => {
  await resetDB(item.provider);
  const client = await initDrizzleClient(myDB, "1.0.0", item.provider);

  await run(client.orm("1.0.0"));
});

test.each(prismaTests)(
  "updateMany forceReturning prisma ($provider)",
  { timeout: Infinity },
  async (item) => {
    const client = await initPrismaClient(myDB, "1.0.0", item.provider);

    await run(client.orm("1.0.0"));
  },
);

test("updateMany forceReturning mongodb", { timeout: Infinity }, async () => {
  const mongodb = databases.find((db) => db.provider === "mongodb")!.create();
  await mongodb.connect();
  await resetMongoDB(mongodb);

  const instance = myDB.client(
    mongoAdapter({
      client: mongodb,
    }),
  );
  await (await instance.createMigrator().migrateToLatest()).execute();

  await run(instance.orm("1.0.0"));
  await mongodb.close();
});

test.each([false, true])(
  "Prisma partial bulk match rolls back (caller transaction: %s)",
  async (outer) => {
    let committed = 0;
    let attempts = 0;
    let writes = 0;
    const prisma = {
      links: {},
      async $transaction(run: (tx: unknown) => Promise<unknown>) {
        const staleRead = ++attempts === 1;
        let pending = committed;
        const value = await run({
          links: {
            findMany: async ({ select }: { select?: object }) =>
              select
                ? staleRead
                  ? [{ id: "a" }, { id: "b" }]
                  : [{ id: "a" }]
                : [{ id: "a", downloads: pending }],
            updateMany: async ({ where }: { where: { AND: unknown[] } }) => {
              expect(where.AND).toContainEqual({ status: "ready" });
              writes++;
              pending++;
              return { count: 1 };
            },
          },
        });
        committed = pending;
        return value;
      },
    };
    const orm = fromPrisma(v1, { provider: "mysql", prisma: prisma as never });
    const update = (tx: typeof orm) =>
      tx
        .updateMany("links", {
          where: (b) => b("status", "=", "ready"),
          set: { downloads: increment(1) },
        })
        .forceReturning();
    if (outer) {
      await expect(
        orm.transaction(async (tx) => {
          await expect(update(tx)).rejects.toThrow("Retry the transaction");
        }),
      ).rejects.toThrow("Retry the transaction");
      expect(committed).toBe(0);
      expect(writes).toBe(1);
    } else {
      expect(await update(orm)).toEqual([{ id: "a", downloads: 1 }]);
      expect(committed).toBe(1);
      expect(writes).toBe(2);
    }
  },
);
