import * as fs from "node:fs/promises";
import path from "node:path";
import { cancel, isCancel, select, text } from "@clack/prompts";
import { Command } from "commander";
import { type FumaDB, generateSchema } from "..";
import { assertSameAdapter } from "../shared/same-adapter";

export interface CliOptions {
  /**
   * The library to run the CLI for.
   *
   * Pass an array to run several libraries with one CLI. They are handled one after another, in the given order:
   *
   * - `generate` writes all of them into one file, they must use the same adapter. The default output path is named after `command`.
   * - `migrate`, `migrate:up` and `migrate:down` migrate each of them. If one fails, the libraries before it stay migrated.
   * - The `[version]` argument is `latest` (for every library), or one version for each library: `generate 1.0.0 latest`.
   */
  db: FumaDB<any> | readonly FumaDB<any>[];

  /**
   * CLI command name, must be lowercase without whitespaces.
   */
  command: string;
  description?: string;

  /**
   * CLI Version
   */
  version: string;
}

export function createCli(options: CliOptions) {
  const libraries = (Array.isArray(options.db) ? options.db : [options.db]) as readonly FumaDB[];
  if (libraries.length === 0)
    throw new Error("[FumaDB] `createCli()` requires at least one library.");

  const multiple = libraries.length > 1;
  // only needed to tell the libraries apart, and to check their versions
  const contexts = multiple ? libraries.map((db) => db.library("latest").context) : [];
  const names = contexts.map((context) => context.namespace);

  /**
   * Tell the library apart in the output, when there are several.
   */
  function label(index: number, message: string) {
    return multiple ? `${names[index]}: ${message}` : message;
  }

  /**
   * `[version]` for a single library, otherwise one version for each library.
   */
  function versionArgument(command: string) {
    return multiple ? `${command} [versions...]` : `${command} [version]`;
  }

  async function selectVersion(index: number, defaultValue?: string) {
    const schemas = libraries[index]!.schemas;
    const selected = await select({
      message: multiple
        ? `Select target schema version of ${names[index]}:`
        : "Select target schema version:",
      options: schemas.map((s, i) => {
        let hint: string | undefined;
        if (s.version === defaultValue) {
          hint = "current";
        } else if (i === schemas.length - 1) {
          hint = "latest";
        }

        return {
          value: s.version,
          label: s.version,
          hint,
        };
      }),
      initialValue: defaultValue,
    });

    if (isCancel(selected)) {
      cancel("Migration cancelled.");
      process.exit(0);
    }

    return selected;
  }

  /**
   * The target version of each library, from the arguments or by asking for them.
   *
   * Several libraries are checked before any of them is changed, so a typo in the last version doesn't leave the others migrated.
   */
  async function resolveVersions(
    args: string | string[] | undefined,
    getCurrentVersion?: (index: number) => Promise<string | undefined>,
  ) {
    const given = args === undefined ? [] : Array.isArray(args) ? args : [args];

    if (given.length === 1 && given[0] === "latest") return libraries.map(() => "latest");
    if (given.length > 0 && given.length !== libraries.length)
      throw new Error(
        `Expected a version for each of the ${libraries.length} libraries (${names.join(", ")}), or "latest" for all of them, received ${given.length}.`,
      );

    const versions = [...given];

    if (versions.length === 0) {
      for (let i = 0; i < libraries.length; i++) {
        versions.push(await selectVersion(i, await getCurrentVersion?.(i)));
      }
    }

    // a single library reports an invalid version itself
    if (multiple) {
      for (const [i, version] of versions.entries()) {
        const { initialVersion = "0.0.0" } = contexts[i]!;

        if (
          version !== "latest" &&
          version !== initialVersion &&
          !libraries[i]!.schemas.some((schema) => schema.version === version)
        )
          throw new Error(`Invalid version ${version} for ${names[i]}`);
      }
    }

    return versions;
  }

  async function inputOutputPath(type: "sql" | "orm", suggestion: string) {
    const result = await text({
      message:
        type === "sql"
          ? "Where to output the SQL migration file?"
          : "Where to output the generated schema? (it will override the destination)",
      defaultValue: suggestion,
      placeholder: suggestion,
    });

    if (isCancel(result)) {
      cancel("Migration cancelled.");
      process.exit(0);
    }

    return result;
  }

  /**
   * Move every library one version, the ones with no such version are skipped.
   */
  async function step(direction: "next" | "previous") {
    const migrators = libraries.map((db) => db.createMigrator());
    const targets: (Awaited<ReturnType<(typeof migrators)[number]["next"]>> | undefined)[] = [];
    for (const migrator of migrators) targets.push(await migrator[direction]());

    let migrated = false;

    for (const [i, migrator] of migrators.entries()) {
      const target = targets[i];
      if (!target) {
        console.log(label(i, direction === "next" ? "Already up to date." : "Cannot downgrade."));
        continue;
      }

      const result = await migrator.migrateTo(target.version);
      await result.execute();
      console.log(label(i, `Migration to ${target.version} executed.`));
      migrated = true;
    }

    if (!migrated) process.exit(1);
  }

  return {
    /**
     * @param argv - the command line arguments like `process.argv`, the executable and the script come first. `process.argv` by default
     */
    async main(argv: readonly string[] = process.argv) {
      const program = new Command();
      program
        .name(options.command)
        .description(options.description ?? "FumaDB CLI for migrations and schema generation")
        .version(options.version);

      program
        .command("migrate:up")
        .description("Migrate to the next schema version")
        .action(() => step("next"));

      program
        .command("migrate:down")
        .description("Rollback to the previous schema version")
        .action(() => step("previous"));

      program
        .command(versionArgument("migrate:to"))
        .alias("migrate")
        .description(
          multiple
            ? "Migrate to specific schema versions, one for each library (interactive if not provided)"
            : "Migrate to a specific schema version (interactive if not provided)",
        )
        .action(async (args: string | string[] | undefined) => {
          const migrators = libraries.map((db) => db.createMigrator());
          const versions = await resolveVersions(args, (i) => migrators[i]!.getVersion());

          for (const [i, migrator] of migrators.entries()) {
            const version = versions[i]!;
            const result =
              version === "latest"
                ? await migrator.migrateToLatest()
                : await migrator.migrateTo(version);

            await result.execute();
            console.log(label(i, `Migrated to version ${version}.`));
          }
        });

      program
        .command(versionArgument("generate"))
        .description("Output SQL (for Kysely) or database schema (for ORMs) for the migration.")
        .option("-o, --output <PATH>", "the output path of generated SQL/schema file")
        .action(async (args: string | string[] | undefined, { output }: { output?: string }) => {
          assertSameAdapter(libraries);
          const adapter = libraries[0]!.adapter;
          let generated: string;

          if (adapter.createMigrationEngine) {
            const migrators = libraries.map((db) => db.createMigrator());
            const versions = await resolveVersions(args, (i) => migrators[i]!.getVersion());
            const statements: string[] = [];

            for (const [i, migrator] of migrators.entries()) {
              const version = versions[i]!;
              const result =
                version === "latest"
                  ? await migrator.migrateToLatest()
                  : await migrator.migrateTo(version);

              if (!result.getSQL)
                throw new Error("The adapter doesn't support migration file generation.");

              statements.push(result.getSQL());
            }

            generated = statements.filter((sql) => sql.length > 0).join("\n\n");
            output ??= await inputOutputPath("sql", `./migrations/${Date.now()}.sql`);
          } else if (adapter.generateSchema) {
            const versions = await resolveVersions(args);
            const result = multiple
              ? generateSchema(
                  libraries.map((db, i) => ({ db, version: versions[i]! })),
                  options.command,
                )
              : libraries[0]!.generateSchema(versions[0]!);

            generated = result.code;
            output ??= await inputOutputPath("orm", result.path);
          } else {
            throw new Error("The adapter doesn't support migration generation.");
          }

          await fs.mkdir(path.dirname(output), { recursive: true });
          await fs.writeFile(output, generated);
          console.log("Successful.");
        });

      await program.parseAsync(argv);
    },
  };
}
