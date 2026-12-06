/**
 * Adding, changing and removing trips (src/member/trips.ts). Reading uses the generic
 * `tripList` / `legList` queries, narrowed to the trips rox shows.
 */
import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
  type GraphQLFieldConfigMap,
} from "graphql";
import { requireViewer, type Context } from "../context.ts";
import type { ExtraFields } from "./build.ts";
import { DateTimeScalar } from "./scalars.ts";
import { TRIP_ADDITIONAL_INFO, createTrip, hideLeg, removeTrip, updateTrip, type TripInput } from "../member/trips.ts";

const LegOption = new GraphQLEnumType({
  name: "LegOption",
  values: {
    PRIVATE: { value: "Private", description: "Hidden from other members." },
    MEET_LOCALS: { value: "MeetLocals" },
    LOOKING_FOR_HOSTS: { value: "LookingForHosts" },
  },
});
const AdditionalInfo = new GraphQLEnumType({
  name: "TripAdditionalInfo",
  values: Object.fromEntries(TRIP_ADDITIONAL_INFO.map((v) => [v.toUpperCase(), { value: v }])),
});

const LegInput = new GraphQLInputObjectType({
  name: "LegInput",
  fields: {
    id: { type: GraphQLInt, description: "An existing leg to keep when changing a trip; legs left out are removed." },
    geonameId: { type: new GraphQLNonNull(GraphQLInt), description: "The place: a `location.geoname_id`." },
    arrival: { type: new GraphQLNonNull(DateTimeScalar), description: "Only the date counts." },
    departure: { type: new GraphQLNonNull(DateTimeScalar) },
    options: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(LegOption))) },
  },
});

const TripInputType = new GraphQLInputObjectType({
  name: "TripInput",
  fields: {
    summary: { type: new GraphQLNonNull(GraphQLString), description: "At most 150 characters." },
    description: { type: new GraphQLNonNull(GraphQLString), description: "At most 4096 characters." },
    countOfTravellers: { type: GraphQLInt, description: "1–5, 6 for more than 5 (default 1)." },
    invitationRadius: { type: GraphQLInt, description: "km: 0 (the place only), 5, 10, 20, 50 or 100 (default 20)." },
    additionalInfo: { type: AdditionalInfo },
    legs: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(LegInput))) },
  },
});

export function tripFields(): ExtraFields {
  return {
    query: () => ({}),
    mutation: (types): GraphQLFieldConfigMap<unknown, Context> => ({
      addMyTrip: {
        type: new GraphQLNonNull(types.get("trip")!),
        description: "Adds a trip. Hosts nearby who asked for it are mailed about each leg.",
        args: { trip: { type: new GraphQLNonNull(TripInputType) } },
        resolve: (_r, a: { trip: TripInput }, ctx) => createTrip(ctx.db, requireViewer(ctx), a.trip),
      },
      updateMyTrip: {
        type: new GraphQLNonNull(types.get("trip")!),
        description: "Changes one of the viewer's trips that isn't over yet. The legs given replace the current ones.",
        args: { tripId: { type: new GraphQLNonNull(GraphQLInt) }, trip: { type: new GraphQLNonNull(TripInputType) } },
        resolve: (_r, a: { tripId: number; trip: TripInput }, ctx) => updateTrip(ctx.db, requireViewer(ctx), a.tripId, a.trip),
      },
      removeMyTrip: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "Removes one of the viewer's trips.",
        args: { tripId: { type: new GraphQLNonNull(GraphQLInt) } },
        resolve: (_r, a: { tripId: number }, ctx) => removeTrip(ctx.db, requireViewer(ctx), a.tripId),
      },
      hideTripLeg: {
        type: new GraphQLNonNull(GraphQLBoolean),
        description: "Hides another member's leg from the viewer's visitors list.",
        args: { legId: { type: new GraphQLNonNull(GraphQLInt) } },
        resolve: (_r, a: { legId: number }, ctx) => hideLeg(ctx.db, requireViewer(ctx), a.legId),
      },
    }),
  };
}
