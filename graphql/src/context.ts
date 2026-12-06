import { GraphQLError } from "graphql";
import type { Db } from "./db.ts";
import type { Viewer } from "./auth/viewer.ts";
import type { BatchLoader } from "./schema/loader.ts";

export interface Context {
  db: Db;
  viewer: Viewer | null;
  loader: BatchLoader;
  /** Client address, for login throttling. */
  clientAddress: string;
}

export function unauthenticated(): GraphQLError {
  return new GraphQLError("Log in first: send `Authorization: Bearer <token>` from the login mutation.", {
    extensions: { code: "UNAUTHENTICATED", http: { status: 401 } },
  });
}

export function forbidden(message = "You are not allowed to do this."): GraphQLError {
  return new GraphQLError(message, { extensions: { code: "FORBIDDEN" } });
}

export function badInput(message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

export function requireViewer(ctx: Context): Viewer {
  if (!ctx.viewer) throw unauthenticated();
  return ctx.viewer;
}
