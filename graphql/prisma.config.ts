// The rox database is owned by the Symfony backend (Doctrine migrations).
// This service never migrates it: the Prisma schema is introspected with `npm run db:pull`.
import "dotenv/config";
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    // Only `db pull` needs it; `prisma generate` (npm install, Docker builds) runs without one.
    url: process.env["DATABASE_URL"],
  },
});
