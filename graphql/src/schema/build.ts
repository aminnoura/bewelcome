/**
 * Builds the GraphQL schema for every table at startup, from the datamodel Prisma
 * introspected. Per model `forum_post` (type ForumPost) it adds:
 *
 *   Query.forumPost(id)                         one row by primary key
 *   Query.forumPostList(where, orderBy, take, skip)
 *   Query.forumPostCount(where)
 *   Mutation.createForumPost / updateForumPost / deleteForumPost   (admins only)
 *
 * and on the type, every visible column plus its relations (to-one, and to-many with the
 * same where/orderBy/take/skip arguments). src/policy.ts decides what each viewer sees;
 * it is enforced on every entry point, relations included.
 */
import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  type GraphQLFieldConfig,
  type GraphQLFieldConfigMap,
  type GraphQLInputFieldConfigMap,
  type GraphQLInputType,
  type GraphQLOutputType,
} from "graphql";
import { config } from "../config.ts";
import { badInput, forbidden, requireViewer, type Context } from "../context.ts";
import { policyFor, type ModelPolicy, type Row, type Where } from "../policy.ts";
import type { Viewer } from "../auth/viewer.ts";
import { primaryKeyOf, type Datamodel, type DmField, type DmModel } from "./datamodel.ts";
import { backReference, nameModels, type ModelNames } from "./naming.ts";
import { delegate } from "./loader.ts";
import { scalarFor } from "./scalars.ts";
import { prismaErrorToGraphQL } from "./errors.ts";

type Resolver = GraphQLFieldConfig<Row, Context>["resolve"];
/** The generated root fields plus the hand-written ones; a name used twice is a bug, not an override. */
function merge<T>(root: string, generated: Record<string, T>, extra: Record<string, T>): Record<string, T> {
  const clash = Object.keys(extra).filter((name) => name in generated);
  if (clash.length) throw new Error(`${root} fields defined twice: ${clash.join(", ")}`);
  return { ...extra, ...generated };
}

export type ExtraFields = {
  query: (types: Map<string, GraphQLObjectType>) => GraphQLFieldConfigMap<unknown, Context>;
  mutation: (types: Map<string, GraphQLObjectType>) => GraphQLFieldConfigMap<unknown, Context>;
  /** Hand-written subscriptions (served over SSE); the schema has a Subscription type only with some. */
  subscription?: (types: Map<string, GraphQLObjectType>) => GraphQLFieldConfigMap<unknown, Context>;
  /** Computed fields on the generated types, by Prisma model name (member: { avatarUrl }). */
  typeFields?: () => Record<string, GraphQLFieldConfigMap<Row, Context>>;
};

/** Where a viewer may read in a model: a Prisma where, or false for "nothing". */
export function readScope(model: string, viewer: Viewer): Where | false {
  const policy = policyFor(model);
  if (viewer.isAdmin) return {};
  if (policy.access === "admin" || policy.access === "hidden") return false;
  return policy.scope ? policy.scope(viewer) : {};
}

function and(...parts: (Where | undefined)[]): Where {
  const nonEmpty = parts.filter((p): p is Where => !!p && Object.keys(p).length > 0);
  if (nonEmpty.length === 0) return {};
  if (nonEmpty.length === 1) return nonEmpty[0]!;
  return { AND: nonEmpty };
}

function canSeePrivate(policy: ModelPolicy, row: Row, viewer: Viewer): boolean {
  return viewer.isAdmin || (policy.owner ? policy.owner(row, viewer) : false);
}

const FILTER_OPS = ["equals", "not", "in", "notIn", "lt", "lte", "gt", "gte"] as const;
const STRING_OPS = ["contains", "startsWith", "endsWith"] as const;

export function buildSchema(dm: Datamodel, extra: ExtraFields): { schema: GraphQLSchema; names: Map<string, ModelNames> } {
  const models = new Map(dm.models.map((m) => [m.name, m]));
  const names = nameModels(dm.models, (m) => policyFor(m.name).access !== "hidden");
  const visible = [...names.keys()].map((n) => models.get(n)!);

  const isVisibleField = (model: DmModel, f: DmField) => {
    if (f.kind === "unsupported") return false;
    if (policyFor(model.name).hiddenFields?.includes(f.name)) return false;
    if (f.kind === "object") return names.has(f.type);
    return true;
  };
  const scalarFields = (model: DmModel) => model.fields.filter((f) => (f.kind === "scalar") && isVisibleField(model, f));
  const gqlName = (model: DmModel, field: string) => names.get(model.name)!.fields.get(field)!;

  // ---------- shared inputs
  const SortDirection = new GraphQLEnumType({
    name: "SortDirection",
    values: { ASC: { value: "asc" }, DESC: { value: "desc" } },
  });

  const filterTypes = new Map<string, GraphQLInputObjectType>();
  const filterFor = (prismaType: string): GraphQLInputObjectType | null => {
    if (prismaType === "Bytes" || prismaType === "Json") return null;
    const existing = filterTypes.get(prismaType);
    if (existing) return existing;
    const scalar = scalarFor(prismaType);
    const fields: GraphQLInputFieldConfigMap = {};
    for (const op of FILTER_OPS) {
      fields[op] = { type: op === "in" || op === "notIn" ? new GraphQLList(new GraphQLNonNull(scalar)) : scalar };
    }
    if (prismaType === "String") for (const op of STRING_OPS) fields[op] = { type: scalar };
    fields.isNull = { type: GraphQLBoolean, description: "true: the column is NULL; false: it is not." };
    const type = new GraphQLInputObjectType({ name: `${scalar.name}Filter`, fields });
    filterTypes.set(prismaType, type);
    return type;
  };

  // ---------- per-model inputs
  const whereTypes = new Map<string, GraphQLInputObjectType>();
  const orderByTypes = new Map<string, GraphQLInputObjectType>();
  for (const model of visible) {
    const n = names.get(model.name)!;
    const where: GraphQLInputObjectType = new GraphQLInputObjectType({
      name: `${n.type}Where`,
      fields: () => {
        const fields: GraphQLInputFieldConfigMap = {};
        for (const f of scalarFields(model)) {
          const filter = filterFor(f.type);
          if (filter) fields[gqlName(model, f.name)] = { type: filter };
        }
        fields.AND = { type: new GraphQLList(new GraphQLNonNull(where)) };
        fields.OR = { type: new GraphQLList(new GraphQLNonNull(where)) };
        fields.NOT = { type: where };
        return fields;
      },
    });
    whereTypes.set(model.name, where);

    const sortable = scalarFields(model).filter((f) => f.type !== "Bytes" && f.type !== "Json");
    const fieldEnum = new GraphQLEnumType({
      name: `${n.type}SortField`,
      values: Object.fromEntries(sortable.map((f) => [gqlName(model, f.name), { value: f.name }])),
    });
    orderByTypes.set(
      model.name,
      new GraphQLInputObjectType({
        name: `${n.type}OrderBy`,
        fields: {
          field: { type: new GraphQLNonNull(fieldEnum) },
          direction: { type: SortDirection, defaultValue: "asc" },
        },
      }),
    );
  }

  /** GraphQL where -> Prisma where, refusing private fields to non-admins. */
  const toPrismaWhere = (model: DmModel, input: Record<string, unknown> | null | undefined, viewer: Viewer): Where => {
    if (!input) return {};
    const policy = policyFor(model.name);
    const out: Where[] = [];
    for (const f of scalarFields(model)) {
      const value = input[gqlName(model, f.name)] as Record<string, unknown> | null | undefined;
      if (value == null) continue;
      if (policy.privateFields?.includes(f.name) && !viewer.isAdmin) {
        throw forbidden(`Only admins can filter on ${names.get(model.name)!.type}.${gqlName(model, f.name)}.`);
      }
      const ops: Where = {};
      const extra: Where[] = [];
      for (const [op, v] of Object.entries(value)) {
        if (v === undefined) continue;
        if (op === "isNull") {
          if (v === null) continue;
          if (f.isRequired) {
            if (v) extra.push({ [primaryKeyOf(model)[0]!]: { in: [] } }); // a required column is never NULL
            continue;
          }
          extra.push({ [f.name]: v ? { equals: null } : { not: null } });
        } else {
          ops[op] = v;
        }
      }
      if (Object.keys(ops).length) out.push({ [f.name]: ops });
      out.push(...extra);
    }
    for (const key of ["AND", "OR"] as const) {
      const list = input[key] as Record<string, unknown>[] | null | undefined;
      if (list) out.push({ [key]: list.map((w) => toPrismaWhere(model, w, viewer)) });
    }
    if (input.NOT) out.push({ NOT: toPrismaWhere(model, input.NOT as Record<string, unknown>, viewer) });
    return and(...out);
  };

  const toPrismaOrderBy = (model: DmModel, input: { field: string; direction: string }[] | null | undefined, viewer: Viewer) => {
    const policy = policyFor(model.name);
    const order = (input ?? []).map(({ field, direction }) => {
      if (policy.privateFields?.includes(field) && !viewer.isAdmin) {
        throw forbidden(`Only admins can sort on ${names.get(model.name)!.type}.${gqlName(model, field)}.`);
      }
      return { [field]: direction };
    });
    // Always end with the primary key so pages are stable.
    for (const pk of primaryKeyOf(model)) if (!order.some((o) => pk in o)) order.push({ [pk]: "asc" });
    return order;
  };

  const page = (args: { take?: number | null; skip?: number | null }) => {
    const take = args.take ?? config.defaultPageSize;
    const skip = args.skip ?? 0;
    if (take < 0 || take > config.maxPageSize) throw badInput(`take must be between 0 and ${config.maxPageSize}.`);
    if (skip < 0) throw badInput("skip must not be negative.");
    return { take, skip };
  };

  const listArgs = (model: DmModel) => ({
    where: { type: whereTypes.get(model.name)! },
    orderBy: { type: new GraphQLList(new GraphQLNonNull(orderByTypes.get(model.name)!)) },
    take: { type: GraphQLInt, description: `Default ${config.defaultPageSize}, at most ${config.maxPageSize}.` },
    skip: { type: GraphQLInt },
  });

  type ListArgs = {
    where?: Record<string, unknown> | null;
    orderBy?: { field: string; direction: string }[] | null;
    take?: number | null;
    skip?: number | null;
  };

  const findList = async (model: DmModel, base: Where, args: ListArgs, ctx: Context) => {
    const viewer = requireViewer(ctx);
    const scope = readScope(model.name, viewer);
    if (scope === false) return [];
    return delegate(ctx.db, model.name).findMany({
      where: and(base, scope, toPrismaWhere(model, args.where, viewer)),
      orderBy: toPrismaOrderBy(model, args.orderBy, viewer),
      ...page(args),
    });
  };

  // ---------- object types
  const objectTypes = new Map<string, GraphQLObjectType>();
  for (const model of visible) {
    const n = names.get(model.name)!;
    const policy = policyFor(model.name);
    objectTypes.set(
      model.name,
      new GraphQLObjectType<Row, Context>({
        name: n.type,
        description: `Table \`${model.dbName ?? model.name}\`.`,
        fields: () => {
          const fields: GraphQLFieldConfigMap<Row, Context> = {};
          for (const f of model.fields) {
            if (!isVisibleField(model, f)) continue;
            const name = gqlName(model, f.name);
            if (f.kind === "scalar") {
              const isPrivate = policy.privateFields?.includes(f.name) ?? false;
              const scalar = scalarFor(f.type);
              fields[name] = {
                type: f.isRequired && !isPrivate ? new GraphQLNonNull(scalar) : scalar,
                description: isPrivate ? `Column \`${f.name}\`. Only for its owner and admins.` : `Column \`${f.name}\`.`,
                resolve: isPrivate
                  ? (row, _a, ctx) => (canSeePrivate(policy, row, requireViewer(ctx)) ? row[f.name] : null)
                  : (row) => row[f.name],
              };
            } else if (f.kind === "object") {
              fields[name] = relationField(model, f);
            }
          }
          const computed = extra.typeFields?.()[model.name];
          return computed ? merge(n.type, fields, computed) : fields;
        },
      }),
    );
  }

  function relationField(model: DmModel, rel: DmField): GraphQLFieldConfig<Row, Context> {
    const target = models.get(rel.type)!;
    const targetType = objectTypes.get(target.name)!;

    if (rel.isList) {
      const back = backReference(target, rel);
      if (!back) throw new Error(`No back reference for ${model.name}.${rel.name}`);
      return {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(targetType))),
        args: listArgs(target),
        resolve: (row, args: ListArgs, ctx) => {
          const base = Object.fromEntries(back.relationFromFields.map((from, i) => [from, row[back.relationToFields[i]!]]));
          return findList(target, base, args, ctx);
        },
      };
    }

    // To-one: the key is on this side (fromFields) or on the other side (1:1 back reference).
    const owning = rel.relationFromFields.length > 0;
    const back = owning ? rel : backReference(target, rel);
    if (!back) throw new Error(`No back reference for ${model.name}.${rel.name}`);
    const resolve: Resolver = async (row, _args, ctx) => {
      const scope = readScope(target.name, requireViewer(ctx));
      if (scope === false) return null;
      // owning: target[toFields] = row[fromFields]; otherwise target[fromFields] = row[toFields]
      const targetFields = owning ? rel.relationToFields : back.relationFromFields;
      const rowFields = owning ? rel.relationFromFields : back.relationToFields;
      const values = rowFields.map((f) => row[f]);
      if (values.some((v) => v == null)) return null;
      if (targetFields.length === 1) return ctx.loader.load(target.name, targetFields[0]!, values[0], scope);
      return delegate(ctx.db, target.name).findFirst({
        where: and(Object.fromEntries(targetFields.map((f, i) => [f, values[i]])), scope),
      });
    };
    return { type: targetType as GraphQLOutputType, resolve };
  }

  // ---------- queries
  const pkArgs = (model: DmModel) =>
    Object.fromEntries(
      primaryKeyOf(model).map((pk) => {
        const f = model.fields.find((x) => x.name === pk)!;
        return [gqlName(model, pk), { type: new GraphQLNonNull(scalarFor(f.type)) as GraphQLInputType }];
      }),
    );
  const pkWhere = (model: DmModel, args: Record<string, unknown>): Where =>
    Object.fromEntries(primaryKeyOf(model).map((pk) => [pk, args[gqlName(model, pk)]]));

  const assertReadable = (model: DmModel, viewer: Viewer) => {
    const scope = readScope(model.name, viewer);
    if (scope === false) throw forbidden(`${names.get(model.name)!.type} is only readable by admins.`);
    return scope;
  };

  const queryFields: GraphQLFieldConfigMap<unknown, Context> = {};
  for (const model of visible) {
    const n = names.get(model.name)!;
    const type = objectTypes.get(model.name)!;
    queryFields[n.single] = {
      type,
      args: pkArgs(model),
      resolve: (_root, args, ctx) => {
        const scope = assertReadable(model, requireViewer(ctx));
        return delegate(ctx.db, model.name).findFirst({ where: and(pkWhere(model, args), scope) });
      },
    };
    queryFields[n.list] = {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(type))),
      args: listArgs(model),
      resolve: (_root, args: ListArgs, ctx) => {
        assertReadable(model, requireViewer(ctx));
        return findList(model, {}, args, ctx);
      },
    };
    queryFields[n.count] = {
      type: new GraphQLNonNull(GraphQLInt),
      args: { where: { type: whereTypes.get(model.name)! } },
      resolve: (_root, args: { where?: Record<string, unknown> | null }, ctx) => {
        const viewer = requireViewer(ctx);
        const scope = assertReadable(model, viewer);
        return delegate(ctx.db, model.name).count({ where: and(scope, toPrismaWhere(model, args.where, viewer)) });
      },
    };
  }

  // ---------- mutations (admins only)
  const mutationFields: GraphQLFieldConfigMap<unknown, Context> = {};
  const requireAdmin = (ctx: Context) => {
    const viewer = requireViewer(ctx);
    if (!viewer.isAdmin) throw forbidden("Only members with the Admin right can use the generic write mutations.");
    return viewer;
  };
  // Foreign-key columns are set directly (Prisma "unchecked" inputs), so all visible scalars are writable.
  const writable = (model: DmModel) => scalarFields(model);
  const inputData = (model: DmModel, data: Record<string, unknown>) =>
    Object.fromEntries(
      writable(model)
        .map((f) => [f.name, data[gqlName(model, f.name)]] as const)
        .filter(([, v]) => v !== undefined),
    );

  for (const model of visible) {
    const n = names.get(model.name)!;
    const type = objectTypes.get(model.name)!;
    const fields = writable(model);
    if (fields.length === 0) continue;

    const createInput = new GraphQLInputObjectType({
      name: `${n.type}CreateInput`,
      fields: Object.fromEntries(
        fields.map((f) => {
          const required = f.isRequired && !f.hasDefaultValue && !f.isUpdatedAt;
          const scalar = scalarFor(f.type);
          return [gqlName(model, f.name), { type: required ? new GraphQLNonNull(scalar) : scalar }];
        }),
      ),
    });
    const updateInput = new GraphQLInputObjectType({
      name: `${n.type}UpdateInput`,
      fields: Object.fromEntries(fields.map((f) => [gqlName(model, f.name), { type: scalarFor(f.type) }])),
    });

    mutationFields[`create${n.type}`] = {
      type: new GraphQLNonNull(type),
      args: { data: { type: new GraphQLNonNull(createInput) } },
      resolve: async (_root, args: { data: Record<string, unknown> }, ctx) => {
        requireAdmin(ctx);
        try {
          return await delegate(ctx.db, model.name).create({ data: inputData(model, args.data) });
        } catch (e) {
          throw prismaErrorToGraphQL(e);
        }
      },
    };
    mutationFields[`update${n.type}`] = {
      type: type,
      description: "Returns null when no row has this key.",
      args: { ...pkArgs(model), data: { type: new GraphQLNonNull(updateInput) } },
      resolve: async (_root, args: Record<string, unknown> & { data: Record<string, unknown> }, ctx) => {
        requireAdmin(ctx);
        const where = pkWhere(model, args);
        try {
          const { count } = await delegate(ctx.db, model.name).updateMany({ where, data: inputData(model, args.data) });
          if (count === 0) return null;
          // The key itself may have been updated.
          const newKey = { ...where, ...Object.fromEntries(Object.entries(inputData(model, args.data)).filter(([k]) => k in where)) };
          return delegate(ctx.db, model.name).findFirst({ where: newKey });
        } catch (e) {
          throw prismaErrorToGraphQL(e);
        }
      },
    };
    mutationFields[`delete${n.type}`] = {
      type: type,
      description: "Returns the deleted row, or null when no row has this key.",
      args: pkArgs(model),
      resolve: async (_root, args: Record<string, unknown>, ctx) => {
        requireAdmin(ctx);
        const where = pkWhere(model, args);
        try {
          return await ctx.db.$transaction(async (tx) => {
            const row = await delegate(tx as never, model.name).findFirst({ where });
            if (!row) return null;
            await delegate(tx as never, model.name).deleteMany({ where });
            return row;
          });
        } catch (e) {
          throw prismaErrorToGraphQL(e);
        }
      },
    };
  }

  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: () => merge("Query", queryFields, extra.query(objectTypes)),
    }),
    mutation: new GraphQLObjectType({
      name: "Mutation",
      fields: () => merge("Mutation", mutationFields, extra.mutation(objectTypes)),
    }),
    ...(extra.subscription
      ? { subscription: new GraphQLObjectType({ name: "Subscription", fields: () => extra.subscription!(objectTypes) }) }
      : {}),
  });
  return { schema, names };
}

