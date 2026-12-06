import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "./generated/prisma/client.ts";
import { config } from "./config.ts";

function adapterFromUrl(url: string): PrismaMariaDb {
  const u = new URL(url);
  return new PrismaMariaDb({
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ""),
    connectionLimit: Number(u.searchParams.get("connection_limit") ?? 10),
    // rox stores datetimes as naive local values; keep them as-is.
    timezone: "Z",
  });
}

export const prisma = new PrismaClient({
  adapter: adapterFromUrl(config.databaseUrl),
  log: process.env.LOG_QUERIES === "true" ? ["query"] : [],
});

export type Db = typeof prisma;
