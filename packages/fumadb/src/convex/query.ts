import type { ConvexClient, ConvexHttpClient } from "convex/browser";
import type { ApiFromModules } from "convex/server";
import type { createHandler } from "./index";
import { type ORMAdapter, toORM } from "../query/orm";
import { createTransaction } from "../query/polyfills/transaction";
import type { AnySchema, AnyTable } from "../schema";
import { serializeSelect, serializeUpdateValues, serializeWhere } from "./serialize";

interface ConvexOptions {
  secret: string;
  client: ConvexClient | ConvexHttpClient;
  generatedAPI: Record<string, unknown>;
}

// TODO: join, sort
export function fromConvex(schema: AnySchema, options: ConvexOptions) {
  const { secret, client, generatedAPI } = options;
  const api = generatedAPI as ApiFromModules<{
    handler: ReturnType<typeof createHandler>;
  }>["handler"];

  async function updateMany(
    table: AnyTable,
    v: Parameters<ORMAdapter["updateMany"]>[1],
    before?: Record<string, unknown>[],
  ) {
    let result = await client.mutation(api.mutationHandler, {
      tableName: table.ormName,
      action: {
        type: "update",
        set: serializeUpdateValues(v.set),
        ...(before && { captureBefore: true }),
        where: v.where ? serializeWhere(v.where) : undefined,
        // a handler deployed before `returning` rejects unknown arguments, only send it when needed
        ...(v.returning && { returning: true }),
      },
      secret,
    });

    if (before) {
      const captured = result as {
        before: Record<string, unknown>[];
        rows: Record<string, unknown>[];
      };
      for (const row of captured.before) before.push(row);
      result = v.returning ? captured.rows : captured.before.length;
    }
    if (v.returning) {
      const rows = result as Record<string, unknown>[];
      return { count: rows.length, rows };
    }

    return { count: result as number };
  }

  async function deleteMany(
    table: AnyTable,
    v: Parameters<ORMAdapter["deleteMany"]>[1],
    before?: Record<string, unknown>[],
  ) {
    const count = await client.mutation(api.mutationHandler, {
      tableName: table.ormName,
      action: {
        type: "delete",
        ...(before && { captureBefore: true }),
        where: v.where ? serializeWhere(v.where) : undefined,
      },
      secret,
    });

    if (before) {
      const deleted = count as Record<string, unknown>[];
      for (const row of deleted) before.push(row);
      return { count: deleted.length };
    }
    return { count: count as number };
  }

  const adapter: Omit<ORMAdapter, "transaction"> = {
    tables: schema.tables,
    async count(table, v) {
      return (await client.query(api.queryHandler, {
        tableName: table.ormName,
        query: {
          type: "count",
          where: v.where ? serializeWhere(v.where) : undefined,
        },
        secret,
      })) as number;
    },
    async aggregate(table, v) {
      return (await client.query(api.queryHandler, {
        tableName: table.ormName,
        query: {
          type: "aggregate",
          where: v.where ? serializeWhere(v.where) : undefined,
          selections: v.selections.map(({ kind, col, alias }) => ({
            kind,
            name: col.ormName,
            alias,
          })),
          orderBy: v.orderBy.map(({ alias, mode }) => ({ alias, mode })),
          limit: v.limit,
          offset: v.offset,
        },
        secret,
      })) as Record<string, unknown>[];
    },
    async findFirst(table, v) {
      const result = await client.query(api.queryHandler, {
        tableName: table.ormName,
        query: {
          type: "find",
          select: serializeSelect(table, v.select),
          where: v.where ? serializeWhere(v.where) : undefined,
          limit: 1,
        },
        secret,
      });

      if (Array.isArray(result) && result.length > 0) return result[0] as Record<string, unknown>;
      return null;
    },
    async findMany(table, v) {
      const result = await client.query(api.queryHandler, {
        tableName: table.ormName,
        query: {
          type: "find",
          select: serializeSelect(table, v.select),
          where: v.where ? serializeWhere(v.where) : undefined,
          limit: v.limit,
          offset: v.offset,
        },
        secret,
      });

      if (Array.isArray(result)) return result as Record<string, unknown>[];
      return [];
    },
    updateMany,
    async create(table, values) {
      const result = await client.mutation(api.mutationHandler, {
        tableName: table.ormName,
        action: {
          type: "create",
          data: [values],
          returning: true,
        },
        secret,
      });

      return result?.[0];
    },
    async createMany(table, values) {
      const results = await client.mutation(api.mutationHandler, {
        tableName: table.ormName,
        action: {
          type: "create",
          data: values,
          returning: true,
        },
        secret,
      });

      if (!results) throw new Error("Failed to create records.");
      const idColumn = table.getIdColumn();
      return results.map((result: Record<string, unknown>) => ({
        _id: result[idColumn.ormName],
      }));
    },
    deleteMany,
    async upsert(table, v) {
      const result = await client.mutation(api.mutationHandler, {
        tableName: table.ormName,
        action: {
          type: "upsert",
          create: v.create,
          update: serializeUpdateValues(v.update),
          where: v.where ? serializeWhere(v.where) : undefined,
          returning: v.returning ?? false,
        },
        secret,
      });

      if (!v.returning) return;
      return (result as Record<string, unknown> | null) ?? undefined;
    },
  };

  return toORM({
    ...adapter,
    async transaction(run) {
      // Convex already runs each mutation in its own transaction, so the soft
      // transaction is only needed to tie multiple operations together.
      // It is deliberately not applied to `adapter` itself: it overrides `upsert`
      // with a rollback-aware (but non-atomic) polyfill, and outside of a
      // transaction we want the handler's atomic upsert instead.
      const ctx = createTransaction(adapter, { updateMany, deleteMany });

      try {
        return await run(toORM(ctx));
      } catch (e) {
        await ctx.rollback();
        throw e;
      }
    },
  });
}
