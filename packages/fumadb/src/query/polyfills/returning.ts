import type { AnyTable } from "../../schema";
import { type Condition, ConditionType } from "../condition-builder";
import type { ORMAdapter, UpdateManyResult } from "../orm";

/**
 * `updateMany()` that returns the updated rows, for databases without a returning clause for several rows.
 *
 * It matches the ids of the rows, updates them by id and reads them again, in one transaction.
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
    if (targets.length === 0) return { count: 0, rows: [] };

    const where: Condition = {
      type: ConditionType.Compare,
      a: idColumn,
      operator: "in",
      b: targets.map((target) => target[idColumn.ormName]),
    };

    await tx.updateMany(table, { set: v.set, where });
    const rows = await tx.findMany(table, { select: true, where });
    return { count: rows.length, rows };
  });
}
