import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { select, text } from "@clack/prompts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fumadb, generateSchema } from "../src";
import { drizzleAdapter } from "../src/adapters/drizzle";
import { kyselyAdapter } from "../src/adapters/kysely";
import { prismaAdapter } from "../src/adapters/prisma";
import { createCli } from "../src/cli";
import { column, idColumn, schema, table } from "../src/schema";
import { kyselyTests, resetDB } from "./shared";

vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  select: vi.fn(),
  text: vi.fn(),
}));

/**
 * A library with two schema versions, the second one adds the `note` column.
 */
function createLibrary(namespace: string) {
  const tableName = `${namespace}_items`;

  return fumadb({
    namespace,
    schemas: [
      schema({
        version: "1.0.0",
        tables: {
          items: table(tableName, {
            id: idColumn("id", "varchar(255)").defaultTo$("auto"),
            name: column("name", "string"),
          }),
        },
      }),
      schema({
        version: "2.0.0",
        tables: {
          items: table(tableName, {
            id: idColumn("id", "varchar(255)").defaultTo$("auto"),
            name: column("name", "string"),
            note: column("note", "string").nullable(),
          }),
        },
      }),
    ],
  }).names({ items: { drizzle: tableName, prisma: tableName } });
}

const chatLibrary = createLibrary("chat");
const authLibrary = createLibrary("auth");

const sqlite = kyselyTests.find((t) => t.provider === "sqlite")!;
const kysely = kyselyAdapter(sqlite);
const chat = chatLibrary.client(kysely);
const auth = authLibrary.client(kysely);

const command = "my-app";
const cliOptions = { command, version: "0.0.0" };

let dir: string;
let logs: string[];

beforeEach(async () => {
  await resetDB("sqlite");
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fumadb-cli-"));
  logs = [];

  vi.mocked(select).mockReset();
  vi.mocked(text).mockReset();
  vi.spyOn(console, "log").mockImplementation((message: string) => {
    logs.push(message);
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(cli: ReturnType<typeof createCli>, ...args: string[]) {
  return cli.main(["node", command, ...args]);
}

function read(file: string) {
  return fs.readFileSync(path.join(dir, file), "utf8");
}

describe("several libraries", () => {
  const cli = () => createCli({ ...cliOptions, db: [chat, auth] });

  test("generate the SQL of every library into one file", async () => {
    await run(cli(), "generate", "latest", "-o", path.join(dir, "all.sql"));

    const sql = read("all.sql");
    expect(sql).toContain("private_chat_settings");
    expect(sql).toContain("private_auth_settings");
    // in the given order
    expect(sql.indexOf("chat_items")).toBeGreaterThan(-1);
    expect(sql.indexOf("chat_items")).toBeLessThan(sql.indexOf("auth_items"));
    expect(logs).toEqual(["Successful."]);

    // the SQL of the library's own CLI, one after another
    await run(
      createCli({ ...cliOptions, db: chat }),
      "generate",
      "latest",
      "-o",
      path.join(dir, "chat.sql"),
    );
    await run(
      createCli({ ...cliOptions, db: auth }),
      "generate",
      "latest",
      "-o",
      path.join(dir, "auth.sql"),
    );
    expect(sql).toBe(`${read("chat.sql")}

${read("auth.sql")}`);
  });

  test("generate a version of each library", async () => {
    await run(cli(), "generate", "1.0.0", "2.0.0", "-o", path.join(dir, "all.sql"));
    await run(
      createCli({ ...cliOptions, db: chat }),
      "generate",
      "1.0.0",
      "-o",
      path.join(dir, "chat.sql"),
    );
    await run(
      createCli({ ...cliOptions, db: auth }),
      "generate",
      "2.0.0",
      "-o",
      path.join(dir, "auth.sql"),
    );

    expect(read("all.sql")).toBe(`${read("chat.sql")}

${read("auth.sql")}`);
    expect(read("chat.sql")).not.toContain("note");
    expect(read("auth.sql")).toContain("note");
  });

  test("generate the ORM schema of every library into one file", async () => {
    const adapter = drizzleAdapter({ db: undefined, provider: "postgresql" });
    const libraries = [chatLibrary.client(adapter), authLibrary.client(adapter)];
    vi.mocked(text).mockResolvedValue(path.join(dir, "schema", "all.ts"));

    await run(createCli({ ...cliOptions, db: libraries }), "generate", "latest");

    const generated = generateSchema(libraries);
    expect(read("schema/all.ts")).toBe(generated.code);
    expect(generated.code).toContain("chat_items");
    expect(generated.code).toContain("auth_items");
    // there is no namespace to name the file after
    expect(text).toHaveBeenCalledWith(
      expect.objectContaining({ defaultValue: `./db/${command}.ts` }),
    );
  });

  test("generate a version of each library into the ORM schema", async () => {
    const adapter = prismaAdapter({ prisma: {}, provider: "postgresql" });
    const libraries = [chatLibrary.client(adapter), authLibrary.client(adapter)];

    await run(
      createCli({ ...cliOptions, db: libraries }),
      "generate",
      "2.0.0",
      "1.0.0",
      "-o",
      path.join(dir, "schema.prisma"),
    );

    const generated = generateSchema([
      { db: libraries[0]!, version: "2.0.0" },
      { db: libraries[1]!, version: "1.0.0" },
    ]);
    expect(read("schema.prisma")).toBe(generated.code);
    expect(generated.code).toMatch(/model chat_items \{[^}]*note/);
    expect(generated.code).not.toMatch(/model auth_items \{[^}]*note/);
  });

  test("migrate every library to the latest version", async () => {
    await run(cli(), "migrate", "latest");

    expect(await chat.version()).toBe("2.0.0");
    expect(await auth.version()).toBe("2.0.0");
    expect(logs).toEqual([
      "chat: Migrated to version latest.",
      "auth: Migrated to version latest.",
    ]);

    // the tables of both libraries exist
    await chat.orm("2.0.0").create("items", { name: "hello", note: "world" });
    await auth.orm("2.0.0").create("items", { name: "hello" });
  });

  test("migrate every library to a version", async () => {
    await run(cli(), "migrate:to", "2.0.0", "1.0.0");

    expect(await chat.version()).toBe("2.0.0");
    expect(await auth.version()).toBe("1.0.0");
  });

  test("migrate up and down", async () => {
    await run(cli(), "migrate", "1.0.0", "2.0.0");
    logs.length = 0;

    // only the libraries that have a next version
    await run(cli(), "migrate:up");
    expect(logs).toEqual(["chat: Migration to 2.0.0 executed.", "auth: Already up to date."]);
    expect(await chat.version()).toBe("2.0.0");
    expect(await auth.version()).toBe("2.0.0");

    // the exit code tells that nothing happened
    await expect(run(cli(), "migrate:up")).rejects.toThrowError("process.exit(1)");

    logs.length = 0;
    await run(cli(), "migrate:down");
    expect(logs).toEqual([
      "chat: Migration to 1.0.0 executed.",
      "auth: Migration to 1.0.0 executed.",
    ]);
    expect(await chat.version()).toBe("1.0.0");
    expect(await auth.version()).toBe("1.0.0");

    await expect(run(cli(), "migrate:down")).rejects.toThrowError("process.exit(1)");
  });

  test("ask for the version of each library", async () => {
    vi.mocked(select).mockResolvedValueOnce("2.0.0").mockResolvedValueOnce("1.0.0");

    await run(cli(), "migrate");

    expect(vi.mocked(select).mock.calls.map(([options]) => options.message)).toEqual([
      "Select target schema version of chat:",
      "Select target schema version of auth:",
    ]);
    expect(await chat.version()).toBe("2.0.0");
    expect(await auth.version()).toBe("1.0.0");
  });

  test("invalid versions don't migrate any library", async () => {
    await expect(run(cli(), "migrate", "2.0.0")).rejects.toThrowError(
      'Expected a version for each of the 2 libraries (chat, auth), or "latest" for all of them, received 1.',
    );
    await expect(run(cli(), "migrate", "1.0.0", "3.0.0")).rejects.toThrowError(
      "Invalid version 3.0.0 for auth",
    );
    await expect(run(cli(), "generate", "1.0.0", "1.0.0", "2.0.0")).rejects.toThrowError(
      "received 3",
    );

    await expect(chat.version()).rejects.toThrowError("not initialized");
    await expect(auth.version()).rejects.toThrowError("not initialized");
  });

  test("generate requires the same adapter", async () => {
    const mixed = createCli({
      ...cliOptions,
      db: [chat, authLibrary.client(drizzleAdapter({ db: undefined, provider: "sqlite" }))],
    });

    await expect(run(mixed, "generate", "latest", "-o", path.join(dir, "x"))).rejects.toThrowError(
      "must use the same adapter",
    );
  });

  test("the help takes a version for each library", async () => {
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await expect(run(cli(), "migrate", "--help")).rejects.toThrowError("process.exit(0)");

    expect(output.mock.calls.join("")).toContain("migrate:to|migrate [options] [versions...]");
    expect(output.mock.calls.join("")).toContain("one for each library");
  });

  test("migrate back to the initial version", async () => {
    await run(cli(), "migrate", "latest");
    await run(cli(), "migrate", "0.0.0", "1.0.0");

    await expect(chat.orm("2.0.0").findMany("items")).rejects.toThrowError();
    expect(await auth.version()).toBe("1.0.0");
    await expect(auth.orm("1.0.0").findMany("items")).resolves.toEqual([]);
  });

  test("migrate down skips the libraries at their first version", async () => {
    await run(cli(), "migrate", "1.0.0", "2.0.0");
    logs.length = 0;

    await run(cli(), "migrate:down");
    expect(logs).toEqual(["chat: Cannot downgrade.", "auth: Migration to 1.0.0 executed."]);
  });

  test("a library without a migration engine stops migrate before any change", async () => {
    const orm = authLibrary.client(drizzleAdapter({ db: undefined, provider: "sqlite" }));
    const mixed = () => createCli({ ...cliOptions, db: [chat, orm] });

    for (const args of [["migrate:up"], ["migrate:down"], ["migrate", "latest"]])
      await expect(run(mixed(), ...args)).rejects.toThrowError("doesn't support migration engine");

    await expect(chat.version()).rejects.toThrowError("not initialized");
  });
});

describe("a single library", () => {
  const cli = () => createCli({ ...cliOptions, db: chat });

  test("generate SQL", async () => {
    await run(cli(), "generate", "1.0.0", "-o", path.join(dir, "chat.sql"));

    const sql = read("chat.sql");
    expect(sql).toContain("chat_items");
    expect(sql).not.toContain("note");
    expect(sql).not.toContain("auth_items");
  });

  test("generate the ORM schema, named after the library", async () => {
    const orm = chatLibrary.client(drizzleAdapter({ db: undefined, provider: "postgresql" }));
    vi.mocked(text).mockResolvedValue(path.join(dir, "chat.ts"));

    await run(createCli({ ...cliOptions, db: orm }), "generate", "latest");

    expect(read("chat.ts")).toBe(orm.generateSchema("latest").code);
    expect(text).toHaveBeenCalledWith(expect.objectContaining({ defaultValue: "./db/chat.ts" }));
  });

  test("migrate and ask for the version", async () => {
    await run(cli(), "migrate", "1.0.0");
    expect(await chat.version()).toBe("1.0.0");
    expect(logs).toEqual(["Migrated to version 1.0.0."]);

    vi.mocked(select).mockResolvedValueOnce("2.0.0");
    await run(cli(), "migrate");
    expect(await chat.version()).toBe("2.0.0");
    expect(vi.mocked(select).mock.calls[0]![0].message).toBe("Select target schema version:");

    logs.length = 0;
    await expect(run(cli(), "migrate:up")).rejects.toThrowError("process.exit(1)");
    expect(logs).toEqual(["Already up to date."]);

    await run(cli(), "migrate:down");
    expect(logs.at(-1)).toBe("Migration to 1.0.0 executed.");
    expect(await chat.version()).toBe("1.0.0");
  });

  test("takes one version", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await expect(run(cli(), "migrate", "1.0.0", "2.0.0")).rejects.toThrowError("process.exit(1)");
    await expect(run(cli(), "migrate", "3.0.0")).rejects.toThrowError(/^Invalid version 3\.0\.0$/);
  });

  test("migrate back to the initial version", async () => {
    await run(cli(), "migrate", "latest");
    await run(cli(), "migrate", "0.0.0");

    await expect(chat.orm("2.0.0").findMany("items")).rejects.toThrowError();
  });

  test("a list of one library works too", async () => {
    await run(createCli({ ...cliOptions, db: [chat] }), "migrate", "latest");
    expect(await chat.version()).toBe("2.0.0");
  });
});

test("require a library", () => {
  expect(() => createCli({ ...cliOptions, db: [] })).toThrowError("requires at least one library");
});
