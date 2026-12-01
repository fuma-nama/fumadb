import type { ConvexClient, ConvexHttpClient } from "convex/browser";
import type { ApiFromModules } from "convex/server";
import type { createHandler, Undo } from "./index";
import { type ORMAdapter, toORM } from "../query/orm";
import type { AnySchema } from "../schema";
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

  type Action = (typeof api.mutationHandler)["_args"]["action"];
  type Journal = { changes: Undo[]; pending: Promise<unknown> };
  function adapter(journal?: Journal): ORMAdapter {
    function ordered<T>(run: () => Promise<T>): Promise<T> {
      if (!journal) return run();
      const result = journal.pending.then(run);
      journal.pending = result.catch(() => {});
      return result;
    }
    async function write(tableName: string, action: Action): Promise<any> {
      return ordered(async () => {
        const result = await client.mutation(api.mutationHandler, {
          secret,
          tableName,
          action,
          ...(journal && { revision: crypto.randomUUID() }),
        });
        if (!journal) return result;
        const { changes, value } = result as { changes: Undo[]; value: unknown };
        for (const change of changes) journal.changes.push(change);
        return value;
      });
    }
    return {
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
      async updateMany(table, v) {
        const value = await write(table.ormName, {
          type: "update",
          set: serializeUpdateValues(v.set),
          where: v.where && serializeWhere(v.where),
          ...(v.returning && { returning: true }),
        });
        return v.returning ? { count: value.length, rows: value } : { count: value };
      },
      async create(table, values) {
        const result = await write(table.ormName, {
          type: "create",
          data: [values],
          returning: true,
        });

        return result?.[0];
      },
      async createMany(table, values) {
        const results = await write(table.ormName, {
          type: "create",
          data: values,
          returning: true,
        });

        if (!results) throw new Error("Failed to create records.");
        const idColumn = table.getIdColumn();
        return results.map((result: Record<string, unknown>) => ({
          _id: result[idColumn.ormName],
        }));
      },
      async deleteMany(table, v) {
        return {
          count: await write(table.ormName, {
            type: "delete",
            where: v.where && serializeWhere(v.where),
          }),
        };
      },
      async upsert(table, v) {
        const result = await write(table.ormName, {
          type: "upsert",
          create: v.create,
          update: serializeUpdateValues(v.update),
          where: v.where ? serializeWhere(v.where) : undefined,
          returning: v.returning ?? false,
        });

        if (!v.returning) return;
        return (result as Record<string, unknown> | null) ?? undefined;
      },
      async transaction(run) {
        return ordered(async () => {
          const child: Journal = { changes: [], pending: Promise.resolve() };
          const { changes } = child;
          try {
            const result = await run(toORM(adapter(child)));
            await child.pending;
            if (journal) for (const change of changes) journal.changes.push(change);
            return result;
          } catch (error) {
            await child.pending;
            if (changes.length)
              await client.mutation(api.mutationHandler, {
                secret,
                tableName: changes[0].table,
                action: { type: "rollback", changes: changes.reverse() },
              });
            throw error;
          }
        });
      },
    };
  }
  return toORM(adapter());
}
