import { readFileSync } from "node:fs";

export interface DmField {
  name: string;
  kind: "scalar" | "object" | "enum" | "unsupported";
  type: string;
  isList: boolean;
  isRequired: boolean;
  isId: boolean;
  isUnique: boolean;
  hasDefaultValue: boolean;
  isUpdatedAt: boolean;
  isReadOnly: boolean;
  relationName: string | null;
  relationFromFields: string[];
  relationToFields: string[];
  nativeType: [string, string[]] | null;
}

export interface DmModel {
  name: string;
  dbName: string | null;
  primaryKey: string[] | null;
  uniqueFields: string[][];
  fields: DmField[];
}

export interface Datamodel {
  models: DmModel[];
  enums: { name: string; values: string[] }[];
}

/** Written by `prisma generate` (prisma/generators/datamodel.cjs). */
export function loadDatamodel(): Datamodel {
  const url = new URL("../generated/datamodel.json", import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Datamodel;
}

export function primaryKeyOf(model: DmModel): string[] {
  if (model.primaryKey?.length) return model.primaryKey;
  const ids = model.fields.filter((f) => f.isId).map((f) => f.name);
  if (ids.length) return ids;
  const unique = model.fields.find((f) => f.isUnique && f.isRequired && f.kind === "scalar");
  if (unique) return [unique.name];
  throw new Error(`Model ${model.name} has no primary key`);
}
