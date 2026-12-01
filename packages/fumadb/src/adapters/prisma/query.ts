import { isDecimalType } from "../../utils/parse";
import type { AbstractQuery, AnySelectClause, FindManyOptions } from "../../query";
import { type AggregateRow, countAlias, decodeAggregateRow } from "../../query/aggregate";
import { type Condition, ConditionType } from "../../query/condition-builder";
import { Increment } from "../../query/increment";
import { type SimplifyFindOptions, toORM } from "../../query/orm";
import { checkForeignKeyOnInsert } from "../../query/polyfills/foreign-key";
import { type AnyColumn, type AnySchema, type AnyTable, Column } from "../../schema";
import type * as Prisma from "../../shared/prisma";
import type { PrismaConfig } from ".";

class PartialMatch extends Error {}

/**
 * @param toFieldRef - get the Prisma field reference (`prisma.model.fields.name`) of a column
 */
function buildWhere(condition: Condition, toFieldRef: (column: AnyColumn) => unknown): object {
  if (condition.type === ConditionType.Compare) {
    const column = condition.a;
    const value = condition.b;
    const name = column.names.prisma;

    if (value instanceof Column) {
      const ref = toFieldRef(value);

      switch (condition.operator) {
        case "=":
          return { [name]: { equals: ref } };
        // `not` doesn't accept a field reference
        case "!=":
          return { NOT: { [name]: { equals: ref } } };
        case ">":
          return { [name]: { gt: ref } };
        case ">=":
          return { [name]: { gte: ref } };
        case "<":
          return { [name]: { lt: ref } };
        case "<=":
          return { [name]: { lte: ref } };
        default:
          throw new Error(`Unsupported operator for a column reference: ${condition.operator}`);
      }
    }

    switch (condition.operator) {
      case "=":
      case "is":
        return { [name]: value };
      case "!=":
      case "is not":
        return { [name]: { not: value } };
      case ">":
        return { [name]: { gt: value } };
      case ">=":
        return { [name]: { gte: value } };
      case "<":
        return { [name]: { lt: value } };
      case "<=":
        return { [name]: { lte: value } };
      case "in":
        return { [name]: { in: value } };
      case "not in":
        return { [name]: { notIn: value } };
      case "starts with":
        return { [name]: { startsWith: value } };
      case "not starts with":
        return { NOT: { [name]: { startsWith: value } } };
      case "contains":
        return { [name]: { contains: value } };
      case "not contains":
        return { NOT: { [name]: { contains: value } } };
      case "ends with":
        return { [name]: { endsWith: value } };
      case "not ends with":
        return { NOT: { [name]: { endsWith: value } } };
      default:
        throw new Error(`Unsupported operator: ${condition.operator}`);
    }
  }

  if (condition.type === ConditionType.And) {
    return {
      AND: condition.items.map((item) => buildWhere(item, toFieldRef)),
    };
  }

  if (condition.type === ConditionType.Not) {
    return {
      NOT: buildWhere(condition.item, toFieldRef),
    };
  }

  return {
    OR: condition.items.map((item) => buildWhere(item, toFieldRef)),
  };
}

function mapSelect(select: AnySelectClause, table: AnyTable) {
  const out: Record<string, boolean> = {};

  if (select === true) {
    for (const col of Object.values(table.columns)) {
      out[col.names.prisma] = true;
    }
  } else {
    for (const col of select) {
      out[table.columns[col].names.prisma] = true;
    }
  }

  return out;
}

function mapOrderBy(orderBy: [column: AnyColumn, mode: "asc" | "desc"][]) {
  const out: Prisma.OrderBy = {};

  for (const [col, mode] of orderBy) {
    out[col.names.prisma] = mode;
  }

  return out;
}

function decodeValue(value: unknown, col: AnyColumn): unknown {
  // Prisma returns a `Decimal` object
  if (isDecimalType(col.type) && value != null) return Number(value);
  return value;
}

function mapResult(result: Record<string, unknown>, table: AnyTable) {
  const out: Record<string, unknown> = {};

  for (const k in result) {
    const value = result[k];

    if (k in table.relations) {
      const relation = table.relations[k];
      if (relation.type === "many") {
        out[k] = (value as Record<string, unknown>[]).map((v) => mapResult(v, relation.table));
      } else {
        out[k] = value ? mapResult(value as any, relation.table) : null;
      }

      continue;
    }

    const col = table.getColumnByName(k, "prisma");
    if (col) out[col.ormName] = decodeValue(value, col);
  }

  return out;
}

export function fromPrisma(
  schema: AnySchema,
  config: PrismaConfig & {
    transaction?: { failure?: Error };
  },
): AbstractQuery<AnySchema> {
  const {
    provider,
    prisma,
    relationMode = provider === "mongodb" ? "prisma" : "foreign-keys",
    db: internalClient,
    transaction,
  } = config;

  // replace index with partial index to ignore null values
  // see https://github.com/prisma/prisma/issues/3387
  async function initMongoDB() {
    if (!internalClient || transaction) return;
    const db = internalClient.db();

    async function initCollection(table: AnyTable) {
      const collection = db.collection(table.names.mongodb);
      const indexes = await collection.indexes();

      for (const index of indexes) {
        if (!index.unique || !index.name || index.sparse) continue;

        await collection.dropIndex(index.name);
        await collection.createIndex(index.key, {
          name: index.name,
          unique: true,
          sparse: true,
        });
      }
    }

    await Promise.all(Object.values(schema.tables).map(initCollection));
  }

  let mapped: Map<string, string> | undefined;

  function getPrismaModel(table: AnyTable) {
    if (!mapped) {
      mapped = new Map();
      for (const key in prisma) {
        mapped.set(key.toLowerCase(), key);
      }
    }

    const modelName = mapped.get(table.names.prisma.toLowerCase());

    if (!modelName) {
      throw new Error(
        `Prisma client is missing model delegate "${table.names.prisma}" for table "${table.ormName}".`,
      );
    }

    return prisma[modelName]!;
  }

  function toFieldRef(column: AnyColumn) {
    return getPrismaModel(column.table).fields[column.names.prisma];
  }

  const init = initMongoDB();
  const supportsUpdateManyAndReturn =
    provider === "postgresql" || provider === "cockroachdb" || provider === "sqlite";

  function createFindOptions(table: AnyTable, v: SimplifyFindOptions<FindManyOptions>) {
    const where = v.where ? buildWhere(v.where, toFieldRef) : undefined;
    const select: Record<string, unknown> = mapSelect(v.select, table);

    if (v.join) {
      for (const { relation, options: joinOptions } of v.join) {
        if (joinOptions === false) continue;

        select[relation.name] = createFindOptions(relation.table, joinOptions);
      }
    }

    return {
      where,
      select,
      skip: v.offset,
      take: v.limit,
      orderBy: v.orderBy ? mapOrderBy(v.orderBy) : undefined,
    };
  }

  function mapValues(table: AnyTable, values: Record<string, unknown>, generateDefault = false) {
    const out: Record<string, unknown> = {};

    for (const col of Object.values(table.columns)) {
      let value = values[col.ormName];
      if (value === undefined && generateDefault) value = col.generateDefaultValue();
      if (value instanceof Increment) value = { increment: value.step };

      out[col.names.prisma] = value;
    }

    return out;
  }

  const emulatedParents = new Set(
    relationMode === "prisma"
      ? Object.values(schema.tables).flatMap((table) =>
          table.foreignKeys.map((key) => key.referencedTable),
        )
      : [],
  );

  async function countParents(table: AnyTable, where: Condition) {
    const model = getPrismaModel(table);
    const filter = buildWhere(where, toFieldRef);
    if (provider !== "mongodb")
      return (await model.count({ where: filter, select: { _all: true } }))._all;

    // A MongoDB snapshot read alone can race with a delete of the parent document.
    const id = table.getIdColumn().names.prisma;
    const rows = await model.findMany({ where: filter, select: { [id]: true } });
    if (!rows.length) return 0;
    const marker = `_fumadbLock_${crypto.randomUUID().replaceAll("-", "")}`;
    const ids = { $in: rows.map((row) => row[id]) };
    const update = async (q: object, u: object) => {
      const result = await prisma.$runCommandRaw({
        update: table.names.mongodb,
        updates: [{ q, u, multi: true }],
      });
      if (result.ok !== 1 || result.writeErrors?.length)
        throw new Error("Could not lock foreign key parents.");
      return result.n;
    };
    const count = await update(
      { _id: ids, [marker]: { $exists: false } },
      { $set: { [marker]: true } },
    );
    await update({ _id: ids, [marker]: true }, { $unset: { [marker]: "" } });
    return count;
  }

  const result: AbstractQuery<AnySchema> = toORM({
    tables: schema.tables,
    async count(table, v) {
      await init;
      const model = getPrismaModel(table);

      return (
        await model.count({
          select: {
            _all: true,
          },
          where: v.where ? buildWhere(v.where, toFieldRef) : undefined,
        })
      )._all;
    },
    async aggregate(table, v) {
      await init;
      const model = getPrismaModel(table);
      const options: Prisma.PrismaAggregateOptions = { _count: { _all: true } };
      if (v.where) options.where = buildWhere(v.where, toFieldRef);

      for (const { kind, col } of v.selections) {
        if (kind !== "groupBy") (options[`_${kind}`] ??= {})[col.names.prisma] = true;
      }

      let results: Record<string, any>[];
      if (v.groupBy.length === 0) {
        results = [await model.aggregate(options)];
      } else {
        const by = v.groupBy.map((col) => col.names.prisma);
        const orderBy: object[] = v.orderBy.map(({ selection, mode }) => {
          // the row count is the count of the (non-null) id column
          if (!selection) return { _count: { [table.getIdColumn().names.prisma]: mode } };

          const field = selection.col.names.prisma;
          if (selection.kind === "groupBy") return { [field]: mode };
          return { [`_${selection.kind}`]: { [field]: mode } };
        });

        // Prisma requires `orderBy` with `take` and `skip`
        const paged = v.limit !== undefined || v.offset !== undefined;
        if (paged && orderBy.length === 0) orderBy.push(...by.map((field) => ({ [field]: "asc" })));

        // Prisma rejects undefined options
        results = await model.groupBy({
          ...options,
          by,
          ...(orderBy.length > 0 && { orderBy }),
          ...(v.limit !== undefined && { take: v.limit }),
          ...(v.offset !== undefined && { skip: v.offset }),
        });
      }

      return results.map((result) => {
        const row: AggregateRow = { [countAlias]: result._count._all };

        for (const { kind, col, alias } of v.selections) {
          const values = kind === "groupBy" ? result : result[`_${kind}`];
          row[alias] = values?.[col.names.prisma] ?? null;
        }

        return decodeAggregateRow(row, v, decodeValue);
      });
    },
    async findFirst(table, v) {
      await init;
      const model = getPrismaModel(table);
      const options = createFindOptions(table, v);
      delete options.take;

      const result = await model.findFirst({
        ...options,
        where: options.where!,
      });
      if (result) return mapResult(result, table);

      return null;
    },
    async findMany(table, v) {
      await init;
      const model = getPrismaModel(table);

      return (await model.findMany(createFindOptions(table, v))).map((v) => mapResult(v, table));
    },
    async updateMany(table, v) {
      await init;
      const model = getPrismaModel(table);
      if (
        !transaction &&
        provider !== "mongodb" &&
        emulatedParents.has(table) &&
        (!v.returning || (supportsUpdateManyAndReturn && model.updateManyAndReturn))
      )
        return this.transaction((tx) => tx.internal.updateMany(table, v));
      const where = v.where ? buildWhere(v.where, toFieldRef) : undefined;

      if (!v.returning) {
        const { count } = await model.updateMany({ where, data: mapValues(table, v.set) });
        return { count };
      }

      // other databases (and older Prisma versions) have no `UPDATE ... RETURNING` for several rows
      if (!supportsUpdateManyAndReturn || !model.updateManyAndReturn) {
        if (!transaction) {
          // Only replay the transaction owned by this one operation.
          for (let attempt = 0; ; attempt++) {
            try {
              return await this.transaction((tx) => tx.internal.updateMany(table, v));
            } catch (error) {
              if (!(error instanceof PartialMatch) || attempt >= 2) throw error;
            }
          }
        }

        const id = table.getIdColumn().names.prisma;
        const candidates = await model.findMany({ select: { [id]: true }, where });
        if (!candidates.length) return { count: 0, rows: [] };
        const byId = { [id]: { in: candidates.map((row) => row[id]) } };
        const { count } = await model.updateMany({
          where: where ? { AND: [byId, where] } : byId,
          data: mapValues(table, v.set),
        });
        if (!count) return { count, rows: [] };
        if (count !== candidates.length) {
          // A count alone cannot identify the winning subset. Never commit a partial attempt.
          transaction.failure = new PartialMatch(
            "Rows changed during updateMany(). Retry the transaction.",
          );
          throw transaction.failure;
        }
        const rows = await model.findMany({ where: byId });
        return { count, rows: rows.map((row) => mapResult(row, table)) };
      }

      const rows = await model.updateManyAndReturn({ where, data: mapValues(table, v.set) });
      return { count: rows.length, rows: rows.map((row) => mapResult(row, table)) };
    },
    async create(table, values) {
      await init;
      if (relationMode === "prisma" && table.foreignKeys.length) {
        if (!transaction) return this.transaction((tx) => tx.internal.create(table, values));
        for (const key of table.foreignKeys)
          await checkForeignKeyOnInsert(countParents, key, [values]);
      }

      values = mapValues(table, values, true);
      const model = getPrismaModel(table);
      return mapResult(
        await model.create({
          data: values,
        }),
        table,
      );
    },
    async createMany(table, values) {
      await init;
      const idField = table.getIdColumn().names.prisma;
      if (relationMode === "prisma" && table.foreignKeys.length) {
        if (!transaction) return this.transaction((tx) => tx.internal.createMany(table, values));
        for (const key of table.foreignKeys)
          await checkForeignKeyOnInsert(countParents, key, values);
      }

      values = values.map((value) => mapValues(table, value, true));
      await getPrismaModel(table).createMany({ data: values });
      return values.map((value) => ({ _id: value[idField] }));
    },
    async deleteMany(table, v) {
      await init;
      if (!transaction && provider !== "mongodb" && emulatedParents.has(table))
        return this.transaction((tx) => tx.internal.deleteMany(table, v));
      const model = getPrismaModel(table);
      const where = v.where ? buildWhere(v.where, toFieldRef) : undefined;

      const { count } = await model.deleteMany({ where });
      return { count };
    },
    async upsert(table, { where, ...v }) {
      await init;
      const checkReferences = relationMode === "prisma" && table.foreignKeys.length > 0;
      if (
        !transaction &&
        (checkReferences || (provider !== "mongodb" && emulatedParents.has(table)))
      )
        return this.transaction((tx) => tx.internal.upsert(table, { where, ...v }));

      // Prisma always returns the upserted record
      const result = await getPrismaModel(table).upsert({
        where: where ? buildWhere(where, toFieldRef) : {},
        create: mapValues(table, v.create, true),
        update: mapValues(table, v.update),
      });

      const row = mapResult(result, table);
      if (checkReferences) {
        try {
          for (const key of table.foreignKeys)
            await checkForeignKeyOnInsert(countParents, key, [row]);
        } catch (error) {
          // The upsert has already written. A caught validation error must still abort it.
          transaction!.failure = error instanceof Error ? error : new Error(String(error));
          throw error;
        }
      }
      if (v.returning) return row;
    },
    async transaction(run) {
      // join the current transaction
      if (transaction) return run(result);
      await init;

      return prisma.$transaction(
        async (tx) => {
          const state: { failure?: Error } = {};
          const value = await run(
            fromPrisma(schema, { ...config, prisma: tx, transaction: state }),
          );
          if (state.failure) throw state.failure;
          return value;
        },
        relationMode === "prisma" && provider !== "mongodb"
          ? { isolationLevel: "Serializable" }
          : undefined,
      );
    },
  });

  return result;
}
