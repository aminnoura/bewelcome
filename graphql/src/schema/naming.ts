/**
 * Turns database names into GraphQL names:
 *   table forum_post            -> type ForumPost, queries forumPost / forumPostList / forumPostCount
 *   column IdMember, Username   -> idMember, username
 *   FK column receiver_id       -> relation `receiver` (scalar stays receiverId)
 *   FK column location (no _id) -> relation `location`, scalar renamed locationId
 *   back relations              -> `<model>List`, or `<model>ListBy<Fk>` when one model
 *                                  points here through several columns
 * Every name is checked for clashes; the builder refuses to start on one.
 */
import type { DmField, DmModel } from "./datamodel.ts";

function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

export function pascal(name: string): string {
  return words(name)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join("");
}

export function camel(name: string): string {
  const p = pascal(name);
  return p.charAt(0).toLowerCase() + p.slice(1);
}

/** receiver_id -> receiver, IdMember -> member, user_id_foreign -> user; null when nothing to strip. */
export function stripFk(column: string): string | null {
  const stripped = column
    .replace(/_id_foreign$/i, "")
    .replace(/(_id|Id|_foreign)$/, "")
    .replace(/^Id(?=[A-Z])/, "")
    .replace(/^id_/, "");
  return stripped && stripped !== column ? stripped : null;
}

export interface ModelNames {
  type: string;
  single: string;
  list: string;
  count: string;
  /** Prisma field name -> GraphQL field name, for scalars and relations. */
  fields: Map<string, string>;
}

export function nameModels(models: DmModel[], include: (m: DmModel) => boolean): Map<string, ModelNames> {
  const result = new Map<string, ModelNames>();
  const included = models.filter(include);
  const includedNames = new Set(included.map((m) => m.name));

  for (const model of included) {
    const type = pascal(model.name);
    const fields = new Map<string, string>();
    const taken = new Set<string>();
    const claim = (prismaName: string, gqlName: string) => {
      if (taken.has(gqlName)) throw new Error(`GraphQL name clash on ${type}.${gqlName} (${prismaName})`);
      taken.add(gqlName);
      fields.set(prismaName, gqlName);
    };

    const relations = model.fields.filter((f) => f.kind === "object" && includedNames.has(f.type));
    const fkOwners = relations.filter((f) => f.relationFromFields.length > 0);

    // Single-column FKs without an id suffix: the relation takes the column's name.
    // (location.country -> relation `country`, scalar `countryId`; but location also has a
    // country_id column, so there the scalar stays `country` and the relation is `countryLocation`.)
    const scalarNames = new Set(model.fields.filter((f) => f.kind === "scalar").map((f) => camel(f.name)));
    const renamedScalars = new Map<string, string>();
    const relationNames = new Map<string, string>();
    for (const rel of fkOwners) {
      if (rel.relationFromFields.length !== 1) continue;
      const column = rel.relationFromFields[0]!;
      const base = stripFk(column);
      if (base) {
        relationNames.set(rel.name, camel(base));
      } else if (!scalarNames.has(camel(column) + "Id")) {
        relationNames.set(rel.name, camel(column));
        renamedScalars.set(column, camel(column) + "Id");
      } else {
        relationNames.set(rel.name, camel(column) + pascal(rel.type));
      }
    }

    for (const f of model.fields) {
      if (f.kind !== "scalar" && f.kind !== "enum") continue;
      claim(f.name, renamedScalars.get(f.name) ?? camel(f.name));
    }

    // How many relations point at each other model, to decide when to disambiguate.
    const perTarget = new Map<string, number>();
    for (const rel of relations) perTarget.set(rel.type, (perTarget.get(rel.type) ?? 0) + 1);

    for (const rel of relations) {
      let name = relationNames.get(rel.name);
      if (!name) {
        const target = models.find((m) => m.name === rel.type)!;
        const base = camel(rel.type) + (rel.isList ? "List" : "");
        if (rel.relationFromFields.length > 0) {
          name = camel(rel.type);
        } else if ((perTarget.get(rel.type) ?? 0) > 1 || rel.type === model.name) {
          const back = backReference(target, rel);
          const fk = back?.relationFromFields.length === 1 ? back.relationFromFields[0]! : back?.name ?? rel.name;
          name = base + "By" + pascal(stripFk(fk) ?? fk);
        } else {
          name = base;
        }
      }
      if (taken.has(name)) name = name + "Rel";
      claim(rel.name, name);
    }

    result.set(model.name, {
      type,
      single: camel(model.name),
      list: camel(model.name) + "List",
      count: camel(model.name) + "Count",
      fields,
    });
  }

  const types = new Map<string, string>();
  for (const [model, names] of result) {
    const other = types.get(names.type);
    if (other) throw new Error(`GraphQL type clash: ${model} and ${other} both map to ${names.type}`);
    types.set(names.type, model);
  }
  return result;
}

/** The field on the other side of a relation (the one holding the foreign key). */
export function backReference(target: DmModel, rel: DmField): DmField | undefined {
  return target.fields.find((f) => f.relationName === rel.relationName && f !== rel && f.kind === "object");
}
