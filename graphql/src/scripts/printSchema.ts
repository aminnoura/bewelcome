// Writes the GraphQL SDL to schema.graphql (for client codegen and review). No database needed.
import { writeFileSync } from "node:fs";
import { lexicographicSortSchema, printSchema } from "graphql";
import { createSchema } from "../app.ts";

const { schema } = createSchema();
const out = new URL("../../schema.graphql", import.meta.url);
writeFileSync(out, printSchema(lexicographicSortSchema(schema)) + "\n");
console.log(`Wrote ${out.pathname}`);
