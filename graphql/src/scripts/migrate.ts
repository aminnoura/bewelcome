/**
 * Applies the SQL files in ../../sql (this service's own tables, next to rox's) in name order.
 * Each file is written to be run again safely (CREATE TABLE IF NOT EXISTS), so there is no
 * bookkeeping table: `npm run db:migrate` after every update.
 *
 * rox's Doctrine doesn't know these tables. Its `doctrine:migrations:diff` would offer to drop
 * them; leave those lines out of rox migrations (or add `schema_filter: ~^(?!api_)~` to rox's
 * doctrine.dbal config).
 */
import { readdir, readFile } from "node:fs/promises";
import { prisma } from "../db.ts";

const dir = new URL("../../sql/", import.meta.url);

const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
for (const file of files) {
  const sql = await readFile(new URL(file, dir), "utf8");
  // one statement per file part; comments dropped
  const statements = sql
    .split(/;\s*$/m)
    .map((s) => s.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean);
  for (const statement of statements) await prisma.$executeRawUnsafe(statement);
  console.log(`applied ${file}`);
}
await prisma.$disconnect();
