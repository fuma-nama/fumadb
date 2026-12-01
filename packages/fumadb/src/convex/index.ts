import {
  type Expression,
  type FilterBuilder,
  type GenericTableInfo,
  mutationGeneric,
  queryGeneric,
} from "convex/server";
import { compareValues, type Value, ConvexError, type GenericId, v } from "convex/values";
import { countAlias } from "../query/aggregate";
import { type Condition, ConditionType, type Operator } from "../query/condition-builder";
import { isNumericType } from "../utils/parse";
import { type AnyColumn, type AnySchema, type AnyTable, Column } from "../schema";
import { deserializeSelect, deserializeWhere } from "./deserialize";
import { revisionField } from "./generate";
import { serializedSelect, serializedWhere } from "./serialize";

type Row = Record<string, any>;
export interface Undo {
  table: string;
  before: Row | null;
  after: Row | null;
}

function dataFields({ _id, _creationTime, ...fields }: Row) {
  return fields;
}

function publicRow(row: Row, revision: string) {
  if (!(revision in row)) return row;
  const { [revision]: _revision, ...values } = row;
  return values;
}

const mutationArgs = v.object({
  tableName: v.string(),
  secret: v.string(),
  revision: v.optional(v.string()),
  action: v.union(
    v.object({
      type: v.literal("rollback"),
      changes: v.array(
        v.object({
          table: v.string(),
          before: v.union(v.null(), v.record(v.string(), v.any())),
          after: v.union(v.null(), v.record(v.string(), v.any())),
        }),
      ),
    }),
    v.object({
      type: v.literal("create"),
      data: v.array(v.record(v.string(), v.any())),
      returning: v.boolean(),
    }),
    v.object({
      type: v.literal("update"),
      where: v.optional(v.any()),
      set: v.record(v.string(), v.any()),
      returning: v.optional(v.boolean()),
      captureBefore: v.optional(v.boolean()),
    }),
    v.object({
      type: v.literal("delete"),
      captureBefore: v.optional(v.boolean()),
      where: v.optional(v.any()),
    }),
    v.object({
      type: v.literal("upsert"),
      where: v.optional(v.any()),
      create: v.record(v.string(), v.any()),
      update: v.record(v.string(), v.any()),
      returning: v.boolean(),
    }),
  ),
});

const queryArgs = v.object({
  tableName: v.string(),
  secret: v.string(),
  query: v.union(
    v.object({
      type: v.literal("find"),
      where: v.optional(v.any()),
      select: v.any(),
      limit: v.optional(v.number()),
      offset: v.optional(v.number()),
    }),
    v.object({
      type: v.literal("count"),
      where: v.optional(v.any()),
    }),
    v.object({
      type: v.literal("aggregate"),
      where: v.optional(v.any()),
      selections: v.array(v.object({ kind: v.string(), name: v.string(), alias: v.string() })),
      orderBy: v.array(v.object({ alias: v.string(), mode: v.string() })),
      limit: v.optional(v.number()),
      offset: v.optional(v.number()),
    }),
  ),
});

interface ConvexAggregateOptions {
  selections: { kind: string; name: string; alias: string }[];
  orderBy: { alias: string; mode: string }[];
  limit?: number;
  offset?: number;
}

/**
 * Aggregate documents into rows keyed by alias, nulls (and missing fields) are skipped like SQL.
 */
function aggregateRecords(
  records: Record<string, unknown>[],
  { selections, orderBy, limit, offset = 0 }: ConvexAggregateOptions,
) {
  const groupBy = selections.filter((s) => s.kind === "groupBy");
  const groups = new Map<string, Record<string, unknown>[]>();

  for (const record of records) {
    const key = JSON.stringify(
      groupBy.map(({ name }) => {
        const value = record[name] ?? null;
        return [typeof value, typeof value === "bigint" ? String(value) : value];
      }),
    );
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }

  const rows = Array.from(groups.values(), (group) => {
    const row: Record<string, unknown> = { [countAlias]: group.length };

    for (const { kind, name, alias } of selections) {
      if (kind === "groupBy") {
        row[alias] = group[0]![name] ?? null;
        continue;
      }

      let result: any = null;
      let size = 0;
      for (const record of group) {
        const value = record[name] as any;
        if (value == null) continue;

        size++;
        if (result === null) result = kind === "avg" ? Number(value) : value;
        else if (kind === "sum") result += value;
        else if (kind === "avg") result += Number(value);
        else if (kind === "min" ? value < result : value > result) result = value;
      }

      row[alias] = kind === "avg" && result !== null ? result / size : result;
    }

    return row;
  });

  if (orderBy.length > 0)
    rows.sort((a, b) => {
      for (const { alias, mode } of orderBy) {
        const result = compareValues((a[alias] ?? null) as Value, (b[alias] ?? null) as Value);
        if (result !== 0) return mode === "asc" ? result : -result;
      }

      return 0;
    });

  return rows.slice(offset, limit === undefined ? undefined : offset + limit);
}

/**
 * Keep only the defined values of known columns.
 *
 * Undefined values are dropped rather than written as `null`: nullable columns are
 * generated as `v.optional(...)`, which accepts an absent field but not `null`.
 */
function mapValues(values: Record<string, unknown>, table: AnyTable): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k in table.columns) {
    if (values[k] === undefined) continue;

    out[k] = values[k];
  }
  return out;
}

/**
 * Apply the increments of update values (`{ increment: step }`, see `serializeUpdateValues()`) to a document.
 *
 * A null (or missing field) stays as it is, like SQL. The mutation runs in a transaction, so it is atomic.
 */
function applyIncrements(
  values: Record<string, unknown>,
  table: AnyTable,
  doc: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...values };

  for (const k in out) {
    const value = out[k];
    const col = table.columns[k];
    if (!col || !isNumericType(col.type)) continue;
    if (typeof value !== "object" || value === null || !("increment" in value)) continue;

    const current = doc[k] as any;
    if (current == null) delete out[k];
    else out[k] = current + (value.increment as any);
  }

  return out;
}

class DeferredFilter {
  filter: (record: Record<string, unknown>) => boolean;

  constructor(filter: (record: Record<string, unknown>) => boolean) {
    this.filter = filter;
  }

  static onField(colName: string, filter: (v: unknown) => boolean) {
    return new DeferredFilter((record) => filter(record[colName]));
  }

  inverse() {
    const filter = this.filter;
    return new DeferredFilter((record) => !filter(record));
  }
}

type Filter = (builder: FilterBuilder<GenericTableInfo>) => Expression<boolean>;

const columnComparisons = {
  "=": ["eq", (a: any, b: any) => a === b],
  "!=": ["neq", (a: any, b: any) => a !== b],
  ">": ["gt", (a: any, b: any) => a > b],
  ">=": ["gte", (a: any, b: any) => a >= b],
  "<": ["lt", (a: any, b: any) => a < b],
  "<=": ["lte", (a: any, b: any) => a <= b],
} as const;

/**
 * Compare two fields of a document, a null (or missing field) on either side never matches, like SQL.
 */
function compareColumns(
  left: AnyColumn,
  operator: Operator,
  right: AnyColumn,
  defer: boolean,
): Filter | DeferredFilter {
  if (!(operator in columnComparisons))
    throw new ConvexError(`Unsupported operator for a column reference: ${operator}`);
  const [method, compare] = columnComparisons[operator as keyof typeof columnComparisons];

  if (defer) {
    return new DeferredFilter((record) => {
      const a = record[left.ormName];
      const b = record[right.ormName];
      return a != null && b != null && compare(a, b);
    });
  }

  return (b) => {
    const a = b.field(left.ormName);
    const c = b.field(right.ormName);
    const notNull = (field: typeof a) =>
      b.and(b.neq<any>(field, null), b.neq<any>(field, undefined));

    return b.and(notNull(a), notNull(c), (b[method] as typeof b.eq)<any>(a, c));
  };
}

function buildFilter(where: Condition, defer = false): Filter | DeferredFilter {
  function autoField(builder: FilterBuilder<GenericTableInfo>, v: AnyColumn | unknown) {
    if (v instanceof Column) return builder.field(v.ormName);
    return v;
  }
  if (where.type === ConditionType.Compare) {
    const left = where.a;
    const right = where.b;
    const fieldName = left.ormName;
    if (right instanceof Column) return compareColumns(left, where.operator, right, defer);

    let inverse = false;
    switch (where.operator) {
      case "=":
      case "is":
        if (defer) return DeferredFilter.onField(fieldName, (v) => v === right);

        return (b) => b.eq<any>(autoField(b, left), autoField(b, right));
      case "!=":
      case "is not":
        if (defer) return DeferredFilter.onField(fieldName, (v) => v !== right);

        return (b) => b.neq<any>(autoField(b, left), autoField(b, right));
      case "<":
        if (defer)
          return DeferredFilter.onField(
            fieldName,
            (v) => typeof v === "number" && typeof right === "number" && v < right,
          );
        return (b) => b.lt<any>(autoField(b, left), autoField(b, right));
      case "<=":
        if (defer)
          return DeferredFilter.onField(
            fieldName,
            (v) => typeof v === "number" && typeof right === "number" && v <= right,
          );
        return (b) => b.lte<any>(autoField(b, left), autoField(b, right));
      case ">":
        if (defer)
          return DeferredFilter.onField(
            fieldName,
            (v) => typeof v === "number" && typeof right === "number" && v > right,
          );
        return (b) => b.gt<any>(autoField(b, left), autoField(b, right));
      case ">=":
        if (defer)
          return DeferredFilter.onField(
            fieldName,
            (v) => typeof v === "number" && typeof right === "number" && v >= right,
          );
        return (b) => b.gte<any>(autoField(b, left), autoField(b, right));
      case "not in":
        inverse = true;
      case "in":
        if (!Array.isArray(right))
          throw new ConvexError(
            "FumaDB doesn't support using `in` operator against non-literal values",
          );

        if (defer)
          return DeferredFilter.onField(fieldName, (v) =>
            inverse ? !right.includes(v) : right.includes(v),
          );

        return (b) => {
          const leftField = autoField(b, left);
          const filter = b.or(...right.map((item) => b.eq(leftField, item)));

          return inverse ? b.not(filter) : filter;
        };

      case "not contains":
        inverse = true;
      case "contains":
        return DeferredFilter.onField(fieldName, (v) => {
          if (typeof v !== "string" || typeof right !== "string") return false;
          const result = v.includes(right);
          return inverse ? !result : result;
        });
      case "not ends with":
        inverse = true;
      case "ends with":
        return DeferredFilter.onField(fieldName, (v) => {
          if (typeof v !== "string" || typeof right !== "string") return false;
          const result = v.endsWith(right);
          return inverse ? !result : result;
        });
      case "not starts with":
        inverse = true;
      case "starts with":
        return DeferredFilter.onField(fieldName, (v) => {
          if (typeof v !== "string" || typeof right !== "string") return false;
          const result = v.startsWith(right);
          return inverse ? !result : result;
        });
    }
  }

  if (where.type === ConditionType.Not) {
    const filter = buildFilter(where.item, defer);
    if (filter instanceof DeferredFilter) return filter.inverse();
    return (b) => b.not(filter(b));
  }

  const filters: Filter[] = [];
  const deferredFilters: DeferredFilter[] = [];
  let deferItem = defer;

  for (const item of where.items) {
    const filter = buildFilter(item, deferItem);

    if (filter instanceof DeferredFilter) {
      if (!deferItem) {
        deferItem = true;

        // add previous items back
        for (const prev of where.items) {
          if (prev === item) break;
          deferredFilters.push(buildFilter(prev, true) as DeferredFilter);
        }
      }

      deferredFilters.push(filter);
    } else {
      filters.push(filter);
    }
  }

  if (deferItem)
    return where.type === ConditionType.And
      ? new DeferredFilter((record) => {
          for (const item of deferredFilters) {
            if (!item.filter(record)) return false;
          }

          return true;
        })
      : new DeferredFilter((record) => {
          for (const item of deferredFilters) {
            if (item.filter(record)) return true;
          }

          return false;
        });

  return (b) =>
    where.type === ConditionType.And
      ? b.and(...filters.map((f) => f(b)))
      : b.or(...filters.map((f) => f(b)));
}

export function createHandler(options: {
  schema: AnySchema;
  /**
   * A secret key to ensure this action is only accessible for your backend server.
   *
   * **Please be careful, anyone with the secret may access your database**.
   */
  secret: string;
}) {
  const { schema, secret } = options;
  if (!secret) throw new ConvexError("`secret` must be provided.");

  return {
    mutationHandler: mutationGeneric({
      args: mutationArgs,
      handler: async (ctx, { tableName, action, ...args }) => {
        if (args.secret !== secret) throw new ConvexError("Invalid secret");

        if (action.type === "rollback") {
          // This whole compensation commits or conflicts as one Convex mutation.
          for (const { table: name, before, after } of action.changes) {
            const table = schema.tables[name];
            if (!table) throw new ConvexError(`Unknown table: ${name}`);
            const key = table.getIdColumn().ormName;
            const logicalId = (after ?? before)![key];
            // Re-inserting a deleted document allocates a new Convex system ID.
            let current = after && (await ctx.db.get(after._id));
            if (!current)
              current = await ctx.db
                .query(name)
                .filter((b) => b.eq(b.field(key), logicalId))
                .unique();
            if (
              after
                ? !current || compareValues(dataFields(current), dataFields(after)) !== 0
                : current
            )
              throw new ConvexError("Transaction rollback conflicted with another write.");
            if (!before) await ctx.db.delete(current!._id);
            else if (current) await ctx.db.replace(current._id, dataFields(before));
            else await ctx.db.insert(name, dataFields(before));
          }
          return;
        }

        const table = schema.tables[tableName];
        if (!table) throw new ConvexError(`Unknown table: ${tableName}`);
        const revision = revisionField(table);
        const changes: Undo[] = [];
        function finish(value: unknown) {
          return args.revision ? { value: value ?? null, changes } : value;
        }
        if (action.type === "create") {
          const rows = await Promise.all(
            action.data.map(async (values) => {
              const id = await ctx.db.insert(
                tableName,
                args.revision ? { ...values, [revision]: args.revision } : values,
              );
              if (!action.returning && !args.revision) return;
              const row = (await ctx.db.get(id))!;
              if (args.revision) changes.push({ table: tableName, before: null, after: row });
              return publicRow(row, revision);
            }),
          );
          return finish(action.returning ? rows : undefined);
        }

        if (action.type === "update" || action.type === "delete") {
          const query = ctx.db.query(tableName);
          const filter = action.where
            ? buildFilter(deserializeWhere(action.where, { schema }))
            : undefined;
          let targets: Record<string, any>[];

          if (filter instanceof DeferredFilter) {
            targets = (await query.collect()).filter((v) => filter.filter(v));
          } else if (filter) {
            targets = await query.filter(filter).collect();
          } else {
            targets = await query.collect();
          }

          if (action.type === "delete") {
            await Promise.all(
              targets.map((target) => ctx.db.delete(target._id as GenericId<string>)),
            );
            if (action.captureBefore) return targets.map((target) => mapValues(target, table));
            if (args.revision)
              for (const before of targets) changes.push({ table: tableName, before, after: null });
            return finish(targets.length);
          }

          const mappedValues = mapValues(action.set, table);
          const rows = await Promise.all(
            targets.map(async (target) => {
              const patch = applyIncrements(mappedValues, table, target);
              await ctx.db.patch(target._id, { ...patch, [revision]: args.revision });
              if (!args.revision && !action.returning) return;
              const after = { ...target, ...patch, [revision]: args.revision };
              if (args.revision) changes.push({ table: tableName, before: target, after });
              if (action.returning) return publicRow(after, revision);
            }),
          );
          if (action.captureBefore) return { before: targets, rows: action.returning ? rows : [] };
          return finish(action.returning ? rows : targets.length);
        }

        if (action.type === "upsert") {
          const query = ctx.db.query(tableName);
          const filter = action.where
            ? buildFilter(deserializeWhere(action.where, { schema }))
            : undefined;
          let target: Record<string, unknown> | null;

          if (filter instanceof DeferredFilter) {
            target = (await query.collect()).find((v) => filter.filter(v)) ?? null;
          } else if (filter) {
            target = await query.filter(filter).first();
          } else {
            target = await query.first();
          }

          let id: GenericId<string>;
          if (target) {
            id = target._id as GenericId<string>;
            await ctx.db.patch(id, {
              ...applyIncrements(mapValues(action.update, table), table, target),
              [revision]: args.revision,
            });
          } else {
            id = await ctx.db.insert(tableName, {
              ...mapValues(action.create, table),
              ...(args.revision && { [revision]: args.revision }),
            });
          }

          if (!action.returning && !args.revision) return;
          const after = (await ctx.db.get(id))!;
          if (args.revision) changes.push({ table: tableName, before: target, after });
          return finish(action.returning ? publicRow(after, revision) : undefined);
        }

        throw new ConvexError("Unhandled action type");
      },
    }),
    queryHandler: queryGeneric({
      args: queryArgs,
      handler: async (ctx, { tableName, query: options, ...args }) => {
        if (args.secret !== secret) throw new ConvexError("Invalid secret");

        const table = schema.tables[tableName];
        if (!table) throw new ConvexError(`Unknown table: ${tableName}`);

        if (options.type === "find") {
          const { where, offset = 0, limit } = options;
          const _select = deserializeSelect(serializedSelect.parse(options.select));

          const filter = where
            ? buildFilter(deserializeWhere(serializedWhere.parse(where), { schema }))
            : undefined;
          let query = ctx.db.query(tableName);
          let records: unknown[];

          if (filter instanceof DeferredFilter) {
            records = (await query.collect()).filter((v) => filter.filter(v));
            if (limit !== undefined) records = records.slice(offset, limit);
            else if (offset > 0) records = records.slice(offset);
          } else {
            if (filter) query = query.filter(filter);

            if (limit !== undefined) {
              records = await query.take(limit + offset);
            } else {
              records = await query.collect();
            }
            if (offset > 0) records = records.slice(offset);
          }

          const revision = revisionField(table);
          return records.map((row) => publicRow(row as Row, revision));
        }

        const { where } = options;
        const filter = where
          ? buildFilter(deserializeWhere(serializedWhere.parse(where), { schema }))
          : undefined;
        let query = ctx.db.query(tableName);
        let records: Record<string, unknown>[];

        // TODO: consider the Convex aggregate component, it currently needs some extra configure for user to enable it and with too much complexity
        if (filter instanceof DeferredFilter) {
          records = (await query.collect()).filter((v) => filter.filter(v));
        } else {
          if (filter) query = query.filter(filter);
          records = await query.collect();
        }

        if (options.type === "aggregate") return aggregateRecords(records, options);
        return records.length;
      },
    }),
  };
}
