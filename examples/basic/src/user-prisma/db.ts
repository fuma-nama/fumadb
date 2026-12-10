import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { prismaAdapter } from "fumadb/adapters/prisma";
import { myLib, createMyLib } from "../lib";
import { PrismaClient } from "./generated/client";

const prisma = new PrismaClient({
  adapter: new PrismaMariaDb(process.env.DATABASE_URL!),
});

export const myLibStorage = myLib.client(
  prismaAdapter({
    provider: "mysql",
    prisma,
  }),
);

const instance = createMyLib({
  db: myLibStorage,
});

console.log(await instance.getUser());

// the driver adapter keeps its connection pool open, close it to let the process exit
await prisma.$disconnect();
