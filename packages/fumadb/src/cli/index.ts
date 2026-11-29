import * as fs from "node:fs/promises";
import path from "node:path";
import { cancel, isCancel, select, text } from "@clack/prompts";
import { Command } from "commander";
import { type FumaDB, generateSchema } from "..";
import type { Migrator } from "../migration-engine/create";

export function createCli(options: {
  /**
   * The library, or several libraries to handle one after another.
   */
  db: FumaDB<any> | FumaDB<any>[];

  /**
   * CLI command name, must be lowercase without whitespaces.
   */
  command: string;
  description?: string;

  /**
   * CLI Version
   */
  version: string;
}) {
  const libraries = (Array.isArray(options.db) ? options.db : [options.db]) as FumaDB[];
  const namespaces = libraries.map((db) => db.library("latest").context.namespace);

  async function selectVersion(index: number, defaultValue?: string) {
    const schemas = libraries[index].schemas;
    const selected = await select({
      message: `Select target schema version of ${namespaces[index]}:`,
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
   * One version for every library, or a version for each library. Ask for them when not provided.
   */
  async function resolveVersions(versions: string[], migrators?: Migrator[]) {
    if (versions.length === 1) return libraries.map(() => versions[0]);
    if (versions.length > 0) {
      if (versions.length !== libraries.length)
        throw new Error(
          `Expected one version, or a version for each library (${namespaces.join(", ")}).`,
        );

      return versions;
    }

    for (let i = 0; i < libraries.length; i++) {
      versions.push(await selectVersion(i, await migrators?.[i].getVersion()));
    }
    return versions;
  }

  /**
   * Plan the migration of every library before any of them is executed, so an invalid version changes nothing.
   */
  function plan(migrators: Migrator[], versions: (string | undefined)[]) {
    return Promise.all(
      migrators.map((migrator, i) => {
        const version = versions[i];
        if (version === "latest") return migrator.migrateToLatest();
        if (version) return migrator.migrateTo(version);
      }),
    );
  }

  async function migrate(migrators: Migrator[], versions: (string | undefined)[]) {
    for (const [i, result] of (await plan(migrators, versions)).entries()) {
      if (!result) continue;

      await result.execute();
      console.log(`Migrated ${namespaces[i]} to version ${versions[i]}.`);
    }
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

  return {
    /**
     * @param argv - the command line arguments, `process.argv` by default
     */
    async main(argv: string[] = process.argv) {
      const program = new Command();
      program
        .name(options.command)
        .description(options.description ?? "FumaDB CLI for migrations and schema generation")
        .version(options.version);

      program
        .command("migrate:up")
        .description("Migrate to the next schema version")
        .action(async () => {
          const migrators = libraries.map((db) => db.createMigrator());
          const targets = await Promise.all(migrators.map((migrator) => migrator.next()));
          if (targets.every((target) => !target)) {
            console.log("Already up to date.");
            process.exit(1);
          }

          await migrate(
            migrators,
            targets.map((target) => target?.version),
          );
        });

      program
        .command("migrate:down")
        .description("Rollback to the previous schema version")
        .action(async () => {
          const migrators = libraries.map((db) => db.createMigrator());
          const targets = await Promise.all(migrators.map((migrator) => migrator.previous()));
          if (targets.every((target) => !target)) {
            console.log("Cannot downgrade.");
            process.exit(1);
          }

          await migrate(
            migrators,
            targets.map((target) => target?.version),
          );
        });

      program
        .command("migrate:to [versions...]")
        .alias("migrate")
        .description(
          "Migrate to a specific schema version, or one for each library (interactive if not provided)",
        )
        .action(async (versions: string[]) => {
          const migrators = libraries.map((db) => db.createMigrator());
          await migrate(migrators, await resolveVersions(versions, migrators));
        });

      program
        .command("generate [versions...]")
        .description("Output SQL (for Kysely) or database schema (for ORMs) for the migration.")
        .option("-o, --output <PATH>", "the output path of generated SQL/schema file")
        .action(async (versions: string[], { output }: { output?: string }) => {
          const adapter = libraries[0].adapter;
          let generated: string;

          if (adapter.createMigrationEngine) {
            const migrators = libraries.map((db) => db.createMigrator());
            const results = await plan(migrators, await resolveVersions(versions, migrators));

            generated = results
              .map((result) => {
                if (!result?.getSQL)
                  throw new Error("The adapter doesn't support migration file generation.");

                return result.getSQL();
              })
              .filter((sql) => sql.length > 0)
              .join("\n\n");
            output ??= await inputOutputPath("sql", `./migrations/${Date.now()}.sql`);
          } else if (adapter.generateSchema) {
            versions = await resolveVersions(versions);
            const result = generateSchema(
              libraries.map((db, i) => ({ db, version: versions[i] })),
              libraries.length > 1 ? options.command : namespaces[0],
            );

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
