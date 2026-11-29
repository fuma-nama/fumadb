import type { AnyColumn, AnyRelation, AnySchema, AnyTable } from "../../schema";
import type {
  AbstractQuery,
  AnySelectClause,
  BatchResult,
  FindFirstOptions,
  FindManyOptions,
  JoinBuilder,
  OrderBy,
} from "..";
import { toUniqueConstraintError } from "../../shared/errors";
import {
  type AggregateRow,
  type AnyAggregateOptions,
  resolveAggregateOptions,
  type SimplifiedAggregateOptions,
  toAggregateResult,
} from "../aggregate";
import { buildCondition, type Condition } from "../condition-builder";
import { assertNoIncrements, normalizeIncrements } from "../increment";

export interface CompiledJoin {
  relation: AnyRelation;
  options: SimplifyFindOptions<FindManyOptions> | false;
}

export interface SimplifiedCountOptions {
  where?: Condition | undefined;
}

export interface UpdateManyResult extends BatchResult {
  /**
   * The matched rows after the update, only when `returning` is enabled.
   */
  rows?: Record<string, unknown>[];
}

/**
 * A query that is executed when awaited, `forceReturning()` executes it with a returning clause instead.
 *
 * It's lazy so that the adapters know how it will be consumed, and can obtain the rows from the write itself.
 */
function createLazyQuery<T, Returned>(
  execute: () => Promise<T>,
  executeReturning: () => Promise<Returned>,
) {
  let executed: Promise<T> | undefined;
  let executedReturning: Promise<Returned> | undefined;

  const run = () => (executed ??= execute());

  return {
    then: ((onfulfilled, onrejected) => run().then(onfulfilled, onrejected)) as Promise<T>["then"],
    catch: ((onrejected) => run().catch(onrejected)) as Promise<T>["catch"],
    finally: ((onfinally) => run().finally(onfinally)) as Promise<T>["finally"],
    [Symbol.toStringTag]: "Promise" as const,
    forceReturning: () => (executedReturning ??= executeReturning()),
  };
}

function isOrderByArray(v: OrderBy | OrderBy[]): v is OrderBy[] {
  return Array.isArray(v) && Array.isArray(v[0]);
}

function simplifyOrderBy(
  columns: Record<string, AnyColumn>,
  orderBy: OrderBy | OrderBy[] | undefined,
): OrderBy<AnyColumn>[] | undefined {
  if (!orderBy || orderBy.length === 0) return;

  if (!isOrderByArray(orderBy)) orderBy = [orderBy];
  return orderBy.map(([name, value]) => {
    const col = columns[name];
    if (!col) throw new Error(`[FumaDB] unknown column name ${name}.`);

    return [col, value];
  });
}

function buildFindOptions(
  table: AnyTable,
  { select = true, where, orderBy, join, ...options }: FindManyOptions,
): SimplifyFindOptions<FindManyOptions> | false {
  let conditions = where ? buildCondition(table.columns, where) : undefined;
  if (conditions === true) conditions = undefined;
  if (conditions === false) return false;

  return {
    select,
    where: conditions,
    orderBy: simplifyOrderBy(table.columns, orderBy),
    join: join ? buildJoin(table, join) : undefined,
    ...options,
  };
}

function buildJoin<T extends AnyTable>(
  table: AnyTable,
  fn: (builder: JoinBuilder<T, {}>) => JoinBuilder<T, unknown>,
): CompiledJoin[] {
  const compiled: CompiledJoin[] = [];
  const builder: Record<string, unknown> = {};

  for (const name in table.relations) {
    const relation = table.relations[name]!;

    builder[name] = (options: FindFirstOptions | FindManyOptions = {}) => {
      compiled.push({
        relation,
        options: buildFindOptions(relation.table, options),
      });

      delete builder[name];
      return builder;
    };
  }

  fn(builder as JoinBuilder<T, {}>);
  return compiled;
}

export type SimplifyFindOptions<O> = Omit<O, "where" | "orderBy" | "select" | "join"> & {
  select: AnySelectClause;
  where?: Condition | undefined;
  orderBy?: OrderBy<AnyColumn>[];
  join?: CompiledJoin[];
};

export interface ORMAdapter {
  tables: Record<string, AnyTable>;
  count: (table: AnyTable, v: SimplifiedCountOptions) => Promise<number>;

  /**
   * Always count the rows, and return the groups with at least one row.
   */
  aggregate: (table: AnyTable, v: SimplifiedAggregateOptions) => Promise<AggregateRow[]>;

  findFirst: (
    table: AnyTable,
    v: SimplifyFindOptions<FindFirstOptions>,
  ) => Promise<Record<string, unknown> | null>;

  findMany: (
    table: AnyTable,
    v: SimplifyFindOptions<FindManyOptions>,
  ) => Promise<Record<string, unknown>[]>;

  /**
   * Resolve to the number of rows matched by `where`, not only the rows whose values changed.
   *
   * When `returning` is enabled, it must also return the matched rows (`rows`) with all columns selected, as the update left them.
   *
   * Prefer the database's returning clause (e.g. `RETURNING`/`OUTPUT`) when supported, otherwise match, update and read the rows in a transaction, see `updateManyAndRead()`.
   */
  updateMany: (
    table: AnyTable,
    v: {
      where?: Condition;
      set: Record<string, unknown>;
      returning?: boolean;
    },
  ) => Promise<UpdateManyResult>;

  /**
   * When `returning` is enabled, it must return the created/updated row with all columns selected.
   *
   * Prefer the database's returning clause (e.g. `RETURNING`/`OUTPUT`) when supported, otherwise run an extra query.
   */
  upsert: (
    table: AnyTable,
    v: {
      where: Condition | undefined;
      update: Record<string, unknown>;
      create: Record<string, unknown>;
      returning?: boolean;
    },
  ) => Promise<Record<string, unknown> | void>;

  create: (table: AnyTable, values: Record<string, unknown>) => Promise<Record<string, unknown>>;

  createMany: (
    table: AnyTable,
    values: Record<string, unknown>[],
  ) => Promise<
    {
      _id: unknown;
    }[]
  >;

  /**
   * Resolve to the number of deleted rows.
   */
  deleteMany: (
    table: AnyTable,
    v: {
      where?: Condition;
    },
  ) => Promise<BatchResult>;

  /**
   * Override this to support native transaction, otherwise use soft transaction.
   */
  transaction: <T>(
    run: (transactionInstance: AbstractQuery<AnySchema>) => Promise<T>,
  ) => Promise<T>;
}

export function toORM<S extends AnySchema>(adapter: ORMAdapter): AbstractQuery<S> {
  function toTable(name: unknown) {
    const table = adapter.tables[name as string];
    if (!table) throw new Error(`[FumaDB] Invalid table name ${name}.`);

    return table;
  }

  async function write<T>(table: AnyTable, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      throw toUniqueConstraintError(table, e) ?? e;
    }
  }

  return {
    internal: adapter,
    async count(name, { where } = {}) {
      const table = toTable(name);
      let conditions = where ? buildCondition(table.columns, where) : undefined;
      if (conditions === true) conditions = undefined;
      if (conditions === false) return 0;

      return await adapter.count(table, {
        where: conditions,
      });
    },
    async aggregate(name, options) {
      const table = toTable(name);
      const resolved = resolveAggregateOptions(table, options as AnyAggregateOptions);
      let conditions = options.where ? buildCondition(table.columns, options.where) : undefined;
      if (conditions === true) conditions = undefined;
      if (conditions === false)
        return toAggregateResult(options as AnyAggregateOptions, resolved, []);

      // without columns to group by, there's at most one group: page it here
      const { limit, offset = 0 } = resolved;
      const pageHere = options.groupBy !== undefined && resolved.groupBy.length === 0;
      const rows = await adapter.aggregate(table, {
        ...resolved,
        where: conditions,
        ...(pageHere && { orderBy: [], limit: undefined, offset: undefined }),
      });
      const result = toAggregateResult(options as AnyAggregateOptions, resolved, rows);
      if (!pageHere) return result as any;

      return (result as unknown[]).slice(
        offset,
        limit === undefined ? undefined : offset + limit,
      ) as any;
    },
    upsert(name, { where, ...options }) {
      async function run(returning: boolean) {
        const table = toTable(name);
        const conditions = where ? buildCondition(table.columns, where) : undefined;
        assertNoIncrements(options.create);

        // the `where` condition never matches, hence no row to update
        if (conditions === false) {
          if (returning)
            throw new Error(
              "[FumaDB] cannot return the upserted row of `upsert()`, its `where` condition never matches any row.",
            );

          return;
        }

        return write(table, () =>
          adapter.upsert(table, {
            ...options,
            update: normalizeIncrements(table, options.update),
            where: conditions === true ? undefined : conditions,
            returning,
          }),
        );
      }

      // the query is lazy, so that `forceReturning()` can be handled by adapters natively
      return createLazyQuery(
        () => run(false).then(() => undefined),
        () =>
          run(true).then((result) => {
            if (result === undefined)
              throw new Error("[FumaDB] the database adapter didn't return the upserted row.");

            return result;
          }),
      );
    },
    async create(name, values) {
      const table = toTable(name);
      assertNoIncrements(values);
      return write(table, () => adapter.create(table, values));
    },
    async createMany(name, values) {
      const table = toTable(name);
      for (const v of values) assertNoIncrements(v);
      return write(table, () => adapter.createMany(table, values));
    },
    async deleteMany(name, { where }) {
      const table = toTable(name);
      let conditions = where ? buildCondition(table.columns, where) : undefined;
      if (conditions === true) conditions = undefined;
      if (conditions === false) return { count: 0 };

      return await adapter.deleteMany(table, { where: conditions });
    },
    async findMany(name, options = {}) {
      const table = toTable(name);
      const compiledOptions = buildFindOptions(table, options as FindManyOptions);
      if (compiledOptions === false) return [];

      return await adapter.findMany(table, compiledOptions);
    },
    async findFirst(name, options) {
      const table = toTable(name);
      const compiledOptions = buildFindOptions(table, options as FindFirstOptions);
      if (compiledOptions === false) return null;

      return await adapter.findFirst(table, compiledOptions);
    },
    updateMany(name, { set, where }) {
      async function run(returning: boolean): Promise<UpdateManyResult> {
        const table = toTable(name);
        let conditions = where ? buildCondition(table.columns, where) : undefined;
        if (conditions === true) conditions = undefined;
        if (conditions === false) return returning ? { count: 0, rows: [] } : { count: 0 };

        return write(table, () =>
          adapter.updateMany(table, {
            set: normalizeIncrements(table, set),
            where: conditions,
            returning,
          }),
        );
      }

      return createLazyQuery(
        () => run(false),
        async () => {
          const { rows } = await run(true);
          if (rows === undefined)
            throw new Error("[FumaDB] the database adapter didn't return the updated rows.");

          return rows;
        },
      );
    },
    async transaction(run) {
      return adapter.transaction(run as any);
    },
  } as AbstractQuery<S>;
}
