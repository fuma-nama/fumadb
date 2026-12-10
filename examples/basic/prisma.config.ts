import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "src/user-prisma",
  datasource: {
    url: process.env.DATABASE_URL!,
  },
});
