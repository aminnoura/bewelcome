/**
 * The app's push notifications (src/push/push.ts): the app registers its Expo push token.
 */
import { GraphQLBoolean, GraphQLEnumType, GraphQLNonNull, GraphQLString, type GraphQLFieldConfigMap } from "graphql";
import { badInput, requireViewer, type Context } from "../context.ts";
import type { ExtraFields } from "./build.ts";
import { isExpoToken, registerDevice, unregisterDevice } from "../push/push.ts";

const Platform = new GraphQLEnumType({
  name: "PushPlatform",
  values: { IOS: { value: "ios" }, ANDROID: { value: "android" }, WEB: { value: "web" } },
});

export function pushFields(): ExtraFields {
  return {
    query: () => ({}),
    mutation: (): GraphQLFieldConfigMap<unknown, Context> => ({
      registerPushDevice: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description:
          "Sends the viewer's notifications (messages, hosting requests, replies in followed threads) to this device: an Expo push token (ExponentPushToken[…]). A token registered by another member moves to the viewer.",
        args: { token: { type: new GraphQLNonNull(GraphQLString) }, platform: { type: new GraphQLNonNull(Platform) } },
        resolve: async (_r, a: { token: string; platform: string }, ctx) => {
          const viewer = requireViewer(ctx);
          const token = a.token.trim();
          if (!isExpoToken(token)) throw badInput("That isn't an Expo push token.");
          await registerDevice(ctx.db, viewer.id, token, a.platform);
          return true;
        },
      },
      unregisterPushDevice: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "No more notifications to this device (on logout, or when the member turns them off).",
        args: { token: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_r, a: { token: string }, ctx) => unregisterDevice(ctx.db, requireViewer(ctx).id, a.token.trim()),
      },
    }),
  };
}
