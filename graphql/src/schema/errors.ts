import { GraphQLError } from "graphql";

/** Turns Prisma's known request errors (bad keys, constraint violations) into client errors. */
export function prismaErrorToGraphQL(error: unknown): unknown {
  if (error instanceof GraphQLError) return error;
  const e = error as { code?: unknown; meta?: unknown; message?: unknown };
  if (typeof e?.code === "string" && /^P2\d{3}$/.test(e.code)) {
    const messages: Record<string, string> = {
      P2000: "A value is too long for its column.",
      P2002: "A row with this unique value already exists.",
      P2003: "A referenced row does not exist, or other rows still reference this one.",
      P2011: "A required value is missing.",
      P2012: "A required value is missing.",
      P2025: "The row was not found.",
    };
    return new GraphQLError(messages[e.code] ?? "The database refused the change.", {
      extensions: { code: "BAD_USER_INPUT", prismaCode: e.code },
    });
  }
  return error;
}
