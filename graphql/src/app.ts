import { createYoga, type Plugin } from "graphql-yoga";
import { NoSchemaIntrospectionCustomRule, type GraphQLFieldConfigMap } from "graphql";
import type { Row } from "./policy.ts";
import { config } from "./config.ts";
import type { Context } from "./context.ts";
import type { Db } from "./db.ts";
import { viewerFromAuthorization } from "./auth/viewer.ts";
import { buildSchema, type ExtraFields } from "./schema/build.ts";
import { authFields } from "./schema/authFields.ts";
import { memberFields } from "./schema/memberFields.ts";
import { profileFields } from "./schema/profileFields.ts";
import { forumFields } from "./schema/forumFields.ts";
import { tripFields } from "./schema/tripFields.ts";
import { accountFields } from "./schema/accountFields.ts";
import { pushFields } from "./schema/pushFields.ts";
import { galleryFields } from "./schema/galleryFields.ts";
import { nearbyFields } from "./schema/nearbyFields.ts";
import { loadDatamodel } from "./schema/datamodel.ts";
import { depthLimit } from "./schema/depthLimit.ts";
import { BatchLoader } from "./schema/loader.ts";

export function createSchema() {
  const parts: ExtraFields[] = [authFields(), memberFields(), profileFields(), forumFields(), tripFields(), accountFields(), pushFields(), galleryFields(), nearbyFields()];
  let typeFields: Record<string, GraphQLFieldConfigMap<Row, Context>> | null = null;
  return buildSchema(loadDatamodel(), {
    query: (types) => Object.assign({}, ...parts.map((p) => p.query(types))),
    mutation: (types) => Object.assign({}, ...parts.map((p) => p.mutation(types))),
    subscription: (types) => Object.assign({}, ...parts.map((p) => p.subscription?.(types) ?? {})),
    typeFields: () => {
      // once: every type asks
      if (!typeFields) {
        const all: Record<string, GraphQLFieldConfigMap<Row, Context>> = {};
        for (const p of parts) {
          for (const [model, fields] of Object.entries(p.typeFields?.() ?? {})) all[model] = { ...all[model], ...fields };
        }
        typeFields = all;
      }
      return typeFields;
    },
  });
}

const validationRules = (rules: unknown[]): Plugin => ({
  onValidate({ addValidationRule }) {
    for (const rule of rules) addValidationRule(rule as never);
  },
});

export function createApp(db: Db) {
  const { schema } = createSchema();
  const rules: unknown[] = [depthLimit(config.maxQueryDepth)];
  if (!config.introspection) rules.push(NoSchemaIntrospectionCustomRule);

  return createYoga<{ clientAddress?: string }, Context>({
    schema,
    graphqlEndpoint: "/graphql",
    graphiql: config.introspection,
    landingPage: false,
    // a picture upload (10 MB) and some room
    maxRequestBodySize: 12_000_000,
    maskedErrors: true,
    plugins: [validationRules(rules)],
    context: async ({ request, clientAddress }) => ({
      db,
      viewer: await viewerFromAuthorization(db, request.headers.get("authorization")),
      loader: new BatchLoader(db),
      clientAddress: clientAddress ?? "unknown",
    }),
  });
}
