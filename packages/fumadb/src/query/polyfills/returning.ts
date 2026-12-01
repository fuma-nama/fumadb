import type { AnyTable } from "../../schema";
import { type Condition, ConditionType } from "../condition-builder";
import type { ORMAdapter, UpdateManyResult } from "../orm";

/**
 * `updateMany()` that returns the updated rows, for databases without a returning clause for several rows.
 *
 * Each write rechecks the condition so we can read back only the rows it matched.
 */
export function updateManyAndRead(
  orm: Pick<ORMAdapter, "transaction">,
  table: AnyTable,
  v: {
    where?: Condition;
    set: Record<string, unknown>;
  },
): Promise<UpdateManyResult> {
  return orm.transaction(async ({ internal: tx }) => {
    const idColumn = table.getIdColumn();
    const targets = await tx.findMany(table, {
      select: [idColumn.ormName],
      where: v.where,
    });
    const updatedIds: unknown[] = [];
    for (const target of targets) {
      const id = target[idColumn.ormName];
      const byId: Condition = { type: ConditionType.Compare, a: idColumn, operator: "=", b: id };
      const { count } = await tx.updateMany(table, {
        set: v.set,
        where: v.where ? { type: ConditionType.And, items: [byId, v.where] } : byId,
      });
      if (count > 0) updatedIds.push(id);
    }
    if (updatedIds.length === 0) return { count: 0, rows: [] };

    const rows = await tx.findMany(table, {
      select: true,
      where: { type: ConditionType.Compare, a: idColumn, operator: "in", b: updatedIds },
    });
    return { count: rows.length, rows };
  });
}
