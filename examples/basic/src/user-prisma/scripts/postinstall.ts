import * as fs from "node:fs/promises";
import { prismaAdapter } from "fumadb/adapters/prisma";
import { myLib } from "../../lib";

// `../db` imports the generated Prisma Client, which doesn't exist before `prisma generate`,
// and generating the schema doesn't need one
const schema = myLib
  .client(prismaAdapter({ provider: "mysql", prisma: {} }))
  .generateSchema("1.0.0").code;

// re-generate schema after install, next to `schema.prisma`
await fs.mkdir("src/user-prisma/models", { recursive: true });
await fs.writeFile("src/user-prisma/models/lib.prisma", schema);
