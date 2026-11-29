import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { select, text } from "@clack/prompts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { fumadb, generateSchema } from "../src";
import { drizzleAdapter } from "../src/adapters/drizzle";
import { kyselyAdapter } from "../src/adapters/kysely";
import { createCli } from "../src/cli";
import { column, idColumn, schema, table } from "../src/schema";
import { kyselyTests, resetDB } from "./shared";

vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  select: vi.fn(),
  text: vi.fn(),
}));

function createLibrary(namespace: string) {
  const items = (note: boolean) =>
    table(`${namespace}_items`, {
      id: idColumn("id", "varchar(255)").defaultTo$("auto"),
      ...(note && { note: column("note", "string").nullable() }),
    });

  return fumadb({
    namespace,
    schemas: [
      schema({ version: "1.0.0", tables: { items: items(false) } }),
      schema({ version: "2.0.0", tables: { items: items(true) } }),
    ],
  }).names({ items: { drizzle: `${namespace}_items` } });
}

const chatLibrary = createLibrary("chat");
const authLibrary = createLibrary("auth");
const kysely = kyselyAdapter(kyselyTests.find((t) => t.provider === "sqlite")!);
const chat = chatLibrary.client(kysely);
const auth = authLibrary.client(kysely);

let dir: string;
let logs: string[];

beforeEach(async () => {
  await resetDB("sqlite");
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fumadb-cli-"));
  logs = [];

  vi.mocked(select).mockReset();
  vi.mocked(text).mockReset();
  vi.spyOn(console, "log").mockImplementation((message: string) => logs.push(message));
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(db: Parameters<typeof createCli>[0]["db"], ...args: string[]) {
  return createCli({ db, command: "my-app", version: "0.0.0" }).main(["node", "my-app", ...args]);
}

function read(file: string) {
  return fs.readFileSync(path.join(dir, file), "utf8");
}

test("generate the SQL of each library into one file", async () => {
  await run([chat, auth], "generate", "1.0.0", "2.0.0", "-o", path.join(dir, "all.sql"));
  await run(chat, "generate", "1.0.0", "-o", path.join(dir, "chat.sql"));
  await run(auth, "generate", "2.0.0", "-o", path.join(dir, "auth.sql"));

  expect(read("all.sql")).toBe(`${read("chat.sql")}\n\n${read("auth.sql")}`);
});

test("generate the ORM schema of each library into one file", async () => {
  const adapter = drizzleAdapter({ db: undefined, provider: "postgresql" });
  const libraries = [chatLibrary.client(adapter), authLibrary.client(adapter)];
  vi.mocked(text).mockResolvedValue(path.join(dir, "all.ts"));

  await run(libraries, "generate", "latest");

  expect(read("all.ts")).toBe(generateSchema(libraries).code);
  expect(text).toHaveBeenCalledWith(expect.objectContaining({ defaultValue: "./db/my-app.ts" }));
});

test("migrate each library", async () => {
  vi.mocked(select).mockResolvedValueOnce("2.0.0").mockResolvedValueOnce("1.0.0");
  await run([chat, auth], "migrate");

  expect(vi.mocked(select).mock.calls.map(([options]) => options.message)).toEqual([
    "Select target schema version of chat:",
    "Select target schema version of auth:",
  ]);
  expect(logs).toEqual(["Migrated chat to version 2.0.0.", "Migrated auth to version 1.0.0."]);

  // only the libraries that can move
  logs.length = 0;
  await run([chat, auth], "migrate:up");
  expect(logs).toEqual(["Migrated auth to version 2.0.0."]);
  await expect(run([chat, auth], "migrate:up")).rejects.toThrowError("process.exit(1)");

  await run([chat, auth], "migrate:down");
  expect(await chat.version()).toBe("1.0.0");
  expect(await auth.version()).toBe("1.0.0");
});

test("invalid versions don't migrate any library", async () => {
  await expect(run([chat, auth], "migrate", "1.0.0", "3.0.0")).rejects.toThrowError(
    "Invalid version 3.0.0",
  );
  await expect(run([chat, auth], "migrate", "1.0.0", "1.0.0", "1.0.0")).rejects.toThrowError(
    "Expected one version, or a version for each library (chat, auth).",
  );

  await expect(chat.version()).rejects.toThrowError("not initialized");
});

test("a single library", async () => {
  await run(chat, "migrate", "latest");
  expect(await chat.version()).toBe("2.0.0");

  await expect(run(chat, "migrate:up")).rejects.toThrowError("process.exit(1)");
  expect(logs.at(-1)).toBe("Already up to date.");
});
