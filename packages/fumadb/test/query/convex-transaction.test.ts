import { expect, test } from "vitest";
import { createHandler } from "../../src/convex";
import { fromConvex } from "../../src/convex/query";
import { column, idColumn, schema, table } from "../../src/schema";

test("Convex checks the guard and captures rollback values in the same mutation", async () => {
  const v1 = schema({
    version: "1.0.0",
    tables: {
      links: table("links", {
        id: idColumn("id", "varchar(255)"),
        status: column("status", "varchar(255)"),
      }),
    },
  });
  const docs = new Map([
    ["a", { _id: "a", id: "a", status: "ready" }],
    ["b", { _id: "b", id: "b", status: "busy" }],
  ]);
  const db = {
    query: () => ({
      filter: (predicate: (b: unknown) => boolean) => ({
        collect: async () =>
          [...docs.values()].filter((row) =>
            predicate({
              field: (key: keyof typeof row) => row[key],
              eq: (a: unknown, b: unknown) => a === b,
            }),
          ),
      }),
    }),
    patch: (id: string, set: { status: string }) => docs.set(id, { ...docs.get(id)!, ...set }),
    get: (id: string) => docs.get(id),
    delete: (id: string) => docs.delete(id),
    insert: (_table: string, data: { id: string; status: string }) => {
      expect(data).not.toHaveProperty("_id");
      docs.set(data.id, { ...data, _id: data.id });
      return data.id;
    },
  };
  const handler = createHandler({ schema: v1, secret: "test" }).mutationHandler;
  const orm = fromConvex(v1, {
    secret: "test",
    generatedAPI: {},
    client: {
      mutation: (_api: unknown, args: unknown) => (handler as any)._handler({ db }, args),
    } as any,
  });

  await expect(
    orm.transaction(async (tx) => {
      const claim = () =>
        tx
          .updateMany("links", {
            where: (b) => b("status", "=", "ready"),
            set: { status: "claimed" },
          })
          .forceReturning();
      expect(await claim()).toMatchObject([{ id: "a", status: "claimed" }]);
      expect(await claim()).toEqual([]);
      expect(await tx.deleteMany("links", { where: (b) => b("status", "=", "claimed") })).toEqual({
        count: 1,
      });
      expect(await tx.deleteMany("links", { where: (b) => b("status", "=", "claimed") })).toEqual({
        count: 0,
      });
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(docs.get("a")?.status).toBe("ready");
  expect(docs.get("b")?.status).toBe("busy");
});
