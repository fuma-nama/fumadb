import type { AnySchema, AnyTable, ForeignKey } from "../../schema";
import { type Condition, ConditionType } from "../condition-builder";
import type { ORMAdapter } from "../orm";

export async function checkForeignKeyOnInsert(
  orm: ORMAdapter,
  key: ForeignKey,
  inserts: Record<string, unknown>[],
) {
  const ifMatchEntry: Condition[] = [];

  function shouldSkipChecking(insert: Record<string, unknown>) {
    for (const priorInsert of inserts) {
      if (priorInsert === insert) break;

      // duplicated referencing row to check
      if (key.columns.every((col) => insert[col.ormName] === priorInsert[col.ormName])) return true;

      // if in the same `createMany()` call, the referencing record is also created.
      if (
        key.table === key.referencedTable &&
        key.columns.every(
          (col, i) => insert[col.ormName] === priorInsert[key.referencedColumns[i].ormName],
        )
      ) {
        return true;
      }
    }

    return false;
  }

  for (const insert of inserts) {
    if (shouldSkipChecking(insert)) continue;

    const ifMatchColumn: Condition[] = [];
    let containsNull = false;

    for (let i = 0; i < key.columns.length; i++) {
      const col = key.columns[i];
      const referencedCol = key.referencedColumns[i];

      // ignore NULL/undefined values
      if (insert[col.ormName] == null) {
        containsNull = true;
        break;
      }

      ifMatchColumn.push({
        type: ConditionType.Compare,
        a: referencedCol,
        operator: "=",
        b: insert[col.ormName],
      });
    }

    if (!containsNull)
      ifMatchEntry.push({
        type: ConditionType.And,
        items: ifMatchColumn,
      });
  }

  if (ifMatchEntry.length === 0) return;
  const count = await orm.count(key.referencedTable, {
    where: {
      type: ConditionType.Or,
      items: ifMatchEntry,
    },
  });

  if (count < ifMatchEntry.length) errorForeignKey(key);
}

async function exists(orm: ORMAdapter, table: AnyTable, where: Condition) {
  const result = await orm.findFirst(table, {
    select: [table.getIdColumn().ormName],
    where,
  });

  return result !== null;
}

async function foreignKeyOnUpdate(
  orm: ORMAdapter,
  key: ForeignKey,
  set: Record<string, unknown>,
  targets: Record<string, unknown>[],
) {
  const isAffected: Condition = {
    type: ConditionType.Or,
    items: [],
  };

  // build filters to filter affected rows
  for (const target of targets) {
    const condition: Condition = {
      type: ConditionType.And,
      items: [],
    };

    let containsNull = false;

    for (let i = 0; i < key.columns.length; i++) {
      const col = key.columns[i];
      const referencedCol = key.referencedColumns[i];

      if (target[referencedCol.ormName] === null) {
        containsNull = true;
        break;
      }

      condition.items.push({
        type: ConditionType.Compare,
        a: col,
        operator: "=",
        b: target[referencedCol.ormName],
      });
    }

    if (!containsNull) isAffected.items.push(condition);
  }

  if (isAffected.items.length === 0) return;
  if (key.onUpdate === "RESTRICT") {
    if (await exists(orm, key.table, isAffected)) errorForeignKey(key);
    return;
  }

  const mappedSet: Record<string, unknown> = {};

  for (let i = 0; i < key.columns.length; i++) {
    const col = key.columns[i].ormName;
    const referencedCol = key.referencedColumns[i].ormName;

    mappedSet[col] = key.onUpdate === "CASCADE" ? set[referencedCol] : null;
  }

  await orm.updateMany(key.table, {
    where: isAffected,
    set: mappedSet as any,
  });
}

export function createSoftForeignKey(
  schema: AnySchema,
  {
    inTransaction,
    findWriteTargets,
    generateInsertValuesDefault,
    ...orm
  }: Omit<ORMAdapter, "upsert"> & {
    inTransaction: boolean;
    /** Read and lock the parent rows until the transaction finishes. */
    findWriteTargets?: (table: AnyTable, where?: Condition) => Promise<Record<string, unknown>[]>;
    /**
     * Soft foreign key requires generating default values for insert ahead of time.
     *
     * It will be automatically passed to your `create/createMany` functions.
     */
    generateInsertValuesDefault: (
      table: AnyTable,
      values: Record<string, unknown>,
    ) => Record<string, unknown>;
  },
): ORMAdapter {
  // table name -> foreign key referencing it
  const childForeignKeys = new Map<string, ForeignKey[]>();

  for (const table of Object.values(schema.tables)) {
    for (const key of table.foreignKeys) {
      const name = key.referencedTable.ormName;

      const list = childForeignKeys.get(name) ?? [];
      list.push(key);
      childForeignKeys.set(name, list);
    }
  }

  if (!orm.transaction) throw new Error("native `transaction` required for soft foreign key.");

  // MongoDB uses its transaction snapshot and retries conflicting writes.
  const readTargets =
    findWriteTargets ?? ((table, where) => orm.findMany(table, { select: true, where }));

  return {
    ...orm,
    async updateMany(table, { set, where, returning }) {
      // only the foreign keys referencing an updated column are affected
      const foreignKeys = childForeignKeys
        .get(table.ormName)
        ?.filter((key) => key.referencedColumns.some((col) => set[col.ormName] !== undefined));
      if (!foreignKeys?.length) return orm.updateMany(table, { set, where, returning });

      if (!inTransaction)
        return orm.transaction((tx) => tx.internal.updateMany(table, { set, where, returning }));

      const targets = await readTargets(table, where);
      if (targets.length === 0) return { count: 0, rows: [] };
      for (const key of foreignKeys) {
        await foreignKeyOnUpdate(this, key, set, targets);
      }

      const id = table.getIdColumn();
      const byId: Condition = {
        type: ConditionType.Compare,
        a: id,
        operator: "in",
        b: targets.map((row) => row[id.ormName]),
      };
      const result = await orm.updateMany(table, { set, where: byId });
      if (!returning) return result;
      const rows = await readTargets(table, byId);
      return { count: rows.length, rows };
    },
    // ignore original `upsert` so we can re-use our logic
    async upsert(table, v) {
      const target = await orm.findFirst(table, {
        select: true,
        where: v.where,
      });

      if (target === null) {
        if (v.returning) return await this.create(table, v.create);

        await this.createMany(table, [v.create]);
        return;
      }

      const idColumn = table.getIdColumn();
      const where: Condition = {
        type: ConditionType.Compare,
        a: table.columns[idColumn.ormName],
        operator: "=",
        b: target[idColumn.ormName],
      };

      await this.updateMany(table, {
        set: v.update,
        where,
      });

      // the updated values may be encoded/transformed by the database, always query them again
      if (v.returning) return (await orm.findFirst(table, { select: true, where })) ?? undefined;
    },
    async create(table, values) {
      values = generateInsertValuesDefault(table, values);

      await Promise.all(
        table.foreignKeys.map((key) => checkForeignKeyOnInsert(this, key, [values])),
      );
      return orm.create(table, values);
    },
    async createMany(table, values) {
      values = values.map((value) => generateInsertValuesDefault(table, value));

      await Promise.all(table.foreignKeys.map((key) => checkForeignKeyOnInsert(this, key, values)));
      return orm.createMany(table, values);
    },
    async deleteMany(table, v) {
      const foreignKeys = childForeignKeys.get(table.ormName);
      if (!foreignKeys) return orm.deleteMany(table, v);
      if (!inTransaction) return orm.transaction((tx) => tx.internal.deleteMany(table, v));
      const targets = await readTargets(table, v.where);
      if (targets.length === 0) return { count: 0 };

      for (const key of foreignKeys) {
        const isAffected: Condition = {
          type: ConditionType.Or,
          items: [],
        };

        for (const target of targets) {
          const isReferencingTarget: Condition = {
            type: ConditionType.And,
            items: [],
          };
          let containsNull = false;

          for (let i = 0; i < key.columns.length; i++) {
            const targetValue = target[key.referencedColumns[i].ormName];

            if (targetValue === null) {
              containsNull = true;
              break;
            }

            isReferencingTarget.items.push({
              type: ConditionType.Compare,
              a: key.columns[i],
              operator: "=",
              b: targetValue,
            });
          }

          if (!containsNull) isAffected.items.push(isReferencingTarget);
        }

        if (key.onDelete === "CASCADE") {
          await orm.deleteMany(key.table, {
            where: isAffected,
          });
        } else if (key.onDelete === "SET NULL") {
          const set: Record<string, unknown> = {};

          for (const col of key.columns) {
            set[col.ormName] = null;
          }

          await orm.updateMany(key.table, {
            set: set as any,
            where: isAffected,
          });
        } else if (await exists(this, key.table, isAffected)) {
          errorForeignKey(key);
        }
      }

      const idColumnName = table.getIdColumn().ormName;
      return orm.deleteMany(table, {
        where: {
          type: ConditionType.Compare,
          a: table.columns[idColumnName],
          operator: "in",
          b: targets.map((target) => target[idColumnName]),
        },
      });
    },
  };
}

function errorForeignKey(key: ForeignKey): never {
  throw new Error(`foreign constraint failed ${key.name}`);
}
