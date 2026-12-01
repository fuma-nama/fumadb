import type { AnyTable } from "../../schema";
import { type Condition, ConditionType } from "../condition-builder";
import { type ORMAdapter, toORM } from "../orm";

enum ActionType {
  Insert,
  Update,
  Delete,
  Sub,
}

type Action =
  | {
      type: ActionType.Delete;
      table: AnyTable;
      values: Record<string, unknown>;
    }
  | {
      type: ActionType.Insert;
      table: AnyTable;
      id: unknown;
    }
  | {
      type: ActionType.Update;
      id: unknown;
      table: AnyTable;
      updatedFields: string[];
      beforeUpdate: Record<string, unknown>;
    }
  | {
      type: ActionType.Sub;
      ctx: TransactionQuery;
    };

type TransactionQuery = ORMAdapter & {
  rollback: () => Promise<void>;
};

/**
 * Soft transaction support, doesn't support OCC.
 *
 * It works by reverting your operations when rollback, and during the process concurrent requests may conflict, hence it can be dangerous.
 *
 */
export function createTransaction(
  orm: Omit<ORMAdapter, "transaction">,
  writes: {
    [K in "updateMany" | "deleteMany"]: (
      ...args: [...Parameters<ORMAdapter[K]>, before: Record<string, unknown>[]]
    ) => ReturnType<ORMAdapter[K]>;
  },
): TransactionQuery {
  const stack: Action[] = [];

  return {
    ...orm,
    async rollback() {
      while (stack.length > 0) {
        const entry = stack.pop()!;
        if (entry.type === ActionType.Sub) {
          await entry.ctx.rollback?.();
          continue;
        }

        const table = entry.table;
        const idCol = table.getIdColumn();

        switch (entry.type) {
          case ActionType.Insert:
            await orm.deleteMany(table, {
              where: {
                type: ConditionType.Compare,
                a: idCol,
                operator: "=",
                b: entry.id,
              },
            });
            break;
          case ActionType.Update: {
            const set: Record<string, unknown> = {};
            for (const key of entry.updatedFields) {
              set[key] = entry.beforeUpdate[key];
            }
            await orm.updateMany(table, {
              where: {
                type: ConditionType.Compare,
                a: idCol,
                operator: "=",
                b: entry.id,
              },
              set: set as any,
            });
            break;
          }
          case ActionType.Delete:
            await orm.createMany(table, [entry.values]);
            break;
        }
      }
    },
    async create(table, values) {
      const result = await orm.create(table, values);
      const idField = table.getIdColumn().ormName;

      stack.push({ type: ActionType.Insert, id: result[idField], table });

      return result;
    },
    async createMany(table, values) {
      const result = await orm.createMany(table, values);

      for (const value of result) {
        stack.push({
          type: ActionType.Insert,
          table,
          id: value._id,
        });
      }

      return result;
    },
    async deleteMany(table, v) {
      const targets: Record<string, unknown>[] = [];
      const result = await writes.deleteMany(table, v, targets);

      for (const target of targets) {
        stack.push({
          type: ActionType.Delete,
          values: target,
          table,
        });
      }

      return result;
    },
    async updateMany(table, v) {
      const idCol = table.getIdColumn();
      const targets: Record<string, unknown>[] = [];
      const result = await writes.updateMany(table, v, targets);

      const updatedFields = Object.keys(v.set);
      for (const target of targets) {
        stack.push({
          type: ActionType.Update,
          id: target[idCol.ormName],
          beforeUpdate: target,
          table,
          updatedFields,
        });
      }

      return result;
    },
    async upsert(table, v) {
      const idCol = table.getIdColumn();

      const target = await orm.findFirst(table, {
        select: [idCol.ormName],
        where: v.where,
      });

      if (!target) {
        if (v.returning) return await this.create(table, v.create);

        await this.createMany(table, [v.create]);
        return;
      }

      const where: Condition = {
        type: ConditionType.Compare,
        a: idCol,
        operator: "=",
        b: target[idCol.ormName],
      };

      await this.updateMany(table, {
        where,
        set: v.update,
      });

      if (v.returning) return (await orm.findFirst(table, { select: true, where })) ?? undefined;
    },
    async transaction(run) {
      const ctx = createTransaction(orm, writes);

      try {
        const result = await run(toORM(ctx));

        stack.push({
          type: ActionType.Sub,
          ctx,
        });

        return result;
      } catch (e) {
        await ctx.rollback();
        throw e;
      }
    },
  };
}
