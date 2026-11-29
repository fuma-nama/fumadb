import type { AnyColumn, AnySchema, AnyTable, IdColumn, Relation } from "../schema/create";
import type {
  AggregateOptions,
  AggregateResult,
  AggregateValues,
  ComparableColumnKey,
  GroupableColumnKey,
  NumericColumnKey,
} from "./aggregate";
import type { Condition, ConditionBuilder } from "./condition-builder";
import type { Increment } from "./increment";
import type { ORMAdapter } from "./orm";

export { increment, Increment } from "./increment";
export type { AggregateOptions } from "./aggregate";

export type AnySelectClause = SelectClause<AnyTable>;

export type SelectClause<T extends AnyTable> = true | (keyof T["columns"])[];

type TableToColumnValues<T extends AnyTable> = {
  [K in keyof T["columns"]]: T["columns"][K]["$out"];
};

type PickNullable<T> = {
  [P in keyof T as null extends T[P] ? P : never]: T[P];
};

type PickNotNullable<T> = {
  [P in keyof T as null extends T[P] ? never : P]: T[P];
};

type TableToInsertValues<T extends AnyTable> = Partial<
  PickNullable<{
    [K in keyof T["columns"]]: T["columns"][K]["$in"];
  }>
> &
  PickNotNullable<{
    [K in keyof T["columns"]]: T["columns"][K]["$in"];
  }>;

/**
 * The value, or an `increment()` for numeric columns
 */
type UpdateValue<C extends AnyColumn> =
  | C["$in"]
  | (NonNullable<C["$in"]> extends number | bigint ? Increment<NonNullable<C["$in"]>> : never);

type TableToUpdateValues<T extends AnyTable> = {
  [K in keyof T["columns"]]?: T["columns"][K] extends IdColumn
    ? never
    : UpdateValue<T["columns"][K]>;
};

type MainSelectResult<S extends SelectClause<T>, T extends AnyTable> = S extends true
  ? TableToColumnValues<T>
  : S extends (keyof T["columns"])[]
    ? Pick<TableToColumnValues<T>, S[number]>
    : never;

export type JoinBuilder<T extends AnyTable, Out = {}> = {
  [K in keyof T["relations"]]: T["relations"][K] extends Relation<infer Type, infer Target>
    ? <Select extends SelectClause<Target> = true, JoinOut = {}>(
        options?: Type extends "many"
          ? FindManyOptions<Target, Select, JoinOut, false>
          : FindFirstOptions<Target, Select, JoinOut, false>,
      ) => JoinBuilder<
        T,
        Out & {
          [$K in K]: MapRelationType<
            SelectResult<Target, JoinOut, Select>,
            T["relations"][K]["implied"]
          >[Type];
        }
      >
    : never;
};

type SelectResult<T extends AnyTable, JoinOut, Select extends SelectClause<T>> = MainSelectResult<
  Select,
  T
> &
  JoinOut;

export type OrderBy<Column = string> = [columnName: Column, "asc" | "desc"];

export type FindFirstOptions<
  T extends AnyTable = AnyTable,
  Select extends SelectClause<T> = SelectClause<T>,
  JoinOut = {},
  IsRoot extends boolean = true,
> = Omit<
  FindManyOptions<T, Select, JoinOut, IsRoot>,
  IsRoot extends true ? "limit" : "limit" | "offset" | "orderBy"
>;

interface MapRelationType<Type, Implied extends boolean> {
  one: Implied extends true ? Type | null : Type;
  many: Type[];
}

export type FindManyOptions<
  T extends AnyTable = AnyTable,
  Select extends SelectClause<T> = SelectClause<T>,
  JoinOut = {},
  IsRoot extends boolean = true,
> = {
  select?: Select;
  where?: (eb: ConditionBuilder<T["columns"]>) => Condition | boolean;

  limit?: number;
  orderBy?: OrderBy<keyof T["columns"]> | OrderBy<keyof T["columns"]>[];
  join?: (builder: JoinBuilder<T, {}>) => JoinBuilder<T, JoinOut>;
} & (IsRoot extends true
  ? {
      // drizzle doesn't support `offset` in join queries (this may be changed in future, we can add it back)
      offset?: number;
    }
  : {});

/**
 * A pending `upsert` operation, executed when it's awaited.
 */
export interface UpsertQuery<Row> extends Promise<void> {
  /**
   * Execute the upsert, and return the created/updated row.
   *
   * Databases that support returning the affected row (e.g. PostgreSQL, SQLite and MS SQL Server) obtain it
   * from the write itself, others run one extra query.
   *
   * ```ts
   * const user = await orm
   *   .upsert("users", {
   *     where: (b) => b("id", "=", "bob"),
   *     create: { id: "bob", name: "Bob" },
   *     update: { name: "Bob" },
   *   })
   *   .forceReturning();
   * ```
   */
  forceReturning: () => Promise<Row>;
}

/**
 * A pending `updateMany` operation, executed when it's awaited.
 */
export interface UpdateManyQuery<Row> extends Promise<BatchResult> {
  /**
   * Execute the update, and return the rows matched by `where` with their values after the update, in no particular order. It's an empty array when no row matched.
   *
   * Databases that support returning the affected rows (e.g. PostgreSQL, SQLite and MS SQL Server) obtain them
   * from the write itself, others match the rows, update them and read them again in a transaction.
   *
   * Use it instead of awaiting the query: awaiting it and calling it executes the update twice.
   *
   * ```ts
   * const [link] = await orm
   *   .updateMany("links", {
   *     where: (b) => b.and(b("id", "=", id), b("downloads", "<", b.ref("maxDownloads"))),
   *     set: { downloads: increment(1) },
   *   })
   *   .forceReturning();
   * ```
   */
  forceReturning: () => Promise<Row[]>;
}

export interface AbstractQuery<S extends AnySchema> {
  internal: ORMAdapter;

  /**
   * The code in the transaction will receive a transaction query instance.
   *
   * If you use that instance to write the database (e.g. insert) and an error is thrown, FumaDB will automatically rollback the changes + rethrow the error.
   *
   * It works by using the transaction API that's natively available for the database/ORM, or falling back to the soft transaction layer built by FumaDB.
   */
  transaction: <T>(run: (orm: AbstractQuery<S>) => Promise<T>) => Promise<T>;

  /**
   * Count (all)
   */
  count: <TableName extends keyof S["tables"]>(
    table: TableName,
    v?: {
      where?: (eb: ConditionBuilder<S["tables"][TableName]["columns"]>) => Condition | boolean;
    },
  ) => Promise<number>;

  /**
   * Aggregate the rows matched by `where`, optionally in groups.
   *
   * ```ts
   * const { count, sum } = await orm.aggregate("files", {
   *   where: (b) => b("ownerId", "=", ownerId),
   *   count: true,
   *   sum: ["size"],
   * });
   *
   * const folders = await orm.aggregate("files", {
   *   groupBy: ["folderId"],
   *   count: true,
   *   max: ["createdAt"],
   * });
   * // [{ group: { folderId: "a" }, count: 3, max: { createdAt: Date } }, ...]
   * ```
   */
  aggregate: <
    TableName extends keyof S["tables"],
    Group extends GroupableColumnKey<S["tables"][TableName]>[] | undefined = undefined,
    Count extends boolean = false,
    Sum extends NumericColumnKey<S["tables"][TableName]> = never,
    Avg extends NumericColumnKey<S["tables"][TableName]> = never,
    Min extends ComparableColumnKey<S["tables"][TableName]> = never,
    Max extends ComparableColumnKey<S["tables"][TableName]> = never,
  >(
    table: TableName,
    options: AggregateOptions<S["tables"][TableName], Group, Count, Sum, Avg, Min, Max>,
  ) => Promise<
    AggregateResult<
      S["tables"][TableName],
      Group,
      AggregateValues<S["tables"][TableName], Count, Sum, Avg, Min, Max>
    >
  >;

  findFirst: <
    TableName extends keyof S["tables"],
    JoinOut = {},
    Select extends SelectClause<S["tables"][TableName]> = true,
  >(
    table: TableName,
    v: FindFirstOptions<S["tables"][TableName], Select, JoinOut>,
  ) => Promise<SelectResult<S["tables"][TableName], JoinOut, Select> | null>;

  findMany: <
    TableName extends keyof S["tables"],
    JoinOut = {},
    Select extends SelectClause<S["tables"][TableName]> = true,
  >(
    table: TableName,
    v?: FindManyOptions<S["tables"][TableName], Select, JoinOut>,
  ) => Promise<SelectResult<S["tables"][TableName], JoinOut, Select>[]>;

  /**
   * Upsert a **single row**.
   *
   * For ORMs:
   * - use built-in method whenever possible.
   *
   * Otherwise:
   * - run `update`.
   * - if updated zero rows, run `create`.
   *
   * The query is executed when awaited, use `.forceReturning()` to receive the upserted row instead.
   */
  upsert: <TableName extends keyof S["tables"]>(
    table: TableName,
    v: {
      where: (eb: ConditionBuilder<S["tables"][TableName]["columns"]>) => Condition | boolean;
      update: TableToUpdateValues<S["tables"][TableName]>;
      create: TableToInsertValues<S["tables"][TableName]>;
    },
  ) => UpsertQuery<TableToColumnValues<S["tables"][TableName]>>;

  /**
   * Resolves to the number of rows matched by `where`.
   *
   * The query is executed when awaited, use `.forceReturning()` to receive the updated rows instead.
   *
   * Note: you cannot update the id of a row, some databases don't support that (including MongoDB).
   */
  updateMany: <TableName extends keyof S["tables"]>(
    table: TableName,
    v: {
      where?: (eb: ConditionBuilder<S["tables"][TableName]["columns"]>) => Condition | boolean;
      set: TableToUpdateValues<S["tables"][TableName]>;
    },
  ) => UpdateManyQuery<TableToColumnValues<S["tables"][TableName]>>;

  createMany: <TableName extends keyof S["tables"]>(
    table: TableName,
    values: TableToInsertValues<S["tables"][TableName]>[],
  ) => Promise<
    {
      _id: string;
    }[]
  >;

  /**
   * Note: when you don't need to receive the result, always use `createMany` for better performance.
   */
  create: <TableName extends keyof S["tables"]>(
    table: TableName,
    values: TableToInsertValues<S["tables"][TableName]>,
  ) => Promise<TableToColumnValues<S["tables"][TableName]>>;

  /**
   * Resolves to the number of rows matched by `where`.
   */
  deleteMany: <TableName extends keyof S["tables"]>(
    table: TableName,
    v: {
      where?: (eb: ConditionBuilder<S["tables"][TableName]["columns"]>) => Condition | boolean;
    },
  ) => Promise<BatchResult>;
}

/**
 * The result of `updateMany` and `deleteMany`.
 */
export interface BatchResult {
  /**
   * The number of rows matched by the `where` condition, including the rows that `updateMany` set to the values they already had.
   */
  count: number;
}
