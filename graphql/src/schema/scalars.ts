import {
  GraphQLBoolean,
  GraphQLError,
  GraphQLFloat,
  GraphQLInt,
  GraphQLScalarType,
  GraphQLString,
  Kind,
  type GraphQLScalarType as Scalar,
  type ValueNode,
} from "graphql";
import { DateTimeResolver, JSONResolver } from "graphql-scalars";

function stringLiteral(name: string, parse: (s: string) => unknown) {
  return (ast: ValueNode) => {
    if (ast.kind !== Kind.STRING && ast.kind !== Kind.INT && ast.kind !== Kind.FLOAT) {
      throw new GraphQLError(`${name} must be a string`);
    }
    return parse(ast.value);
  };
}

export const DecimalScalar = new GraphQLScalarType({
  name: "Decimal",
  description: "Exact decimal number, as a string (e.g. \"52.5200066\").",
  serialize: (value) => String(value),
  parseValue: (value) => {
    const s = String(value);
    if (!/^-?\d+(\.\d+)?$/.test(s)) throw new GraphQLError(`Invalid Decimal: ${s}`);
    return s;
  },
  parseLiteral: stringLiteral("Decimal", (s) => {
    if (!/^-?\d+(\.\d+)?$/.test(s)) throw new GraphQLError(`Invalid Decimal: ${s}`);
    return s;
  }),
});

function toBigInt(value: unknown): bigint {
  try {
    return BigInt(value as string);
  } catch {
    throw new GraphQLError(`Invalid BigInt: ${String(value)}`);
  }
}

export const BigIntScalar = new GraphQLScalarType({
  name: "BigInt",
  description: "64-bit integer, as a string.",
  serialize: (value) => String(value),
  parseValue: toBigInt,
  parseLiteral: stringLiteral("BigInt", toBigInt),
});

function fromBase64(value: unknown): Uint8Array {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new GraphQLError("Bytes must be a base64 string");
  }
  return new Uint8Array(Buffer.from(value, "base64"));
}

export const BytesScalar = new GraphQLScalarType({
  name: "Bytes",
  description: "Binary data, base64-encoded.",
  serialize: (value) => Buffer.from(value as Uint8Array).toString("base64"),
  parseValue: fromBase64,
  parseLiteral: stringLiteral("Bytes", fromBase64),
});

export const DateTimeScalar = DateTimeResolver;
export const JSONScalar = JSONResolver;

/** Prisma scalar type -> GraphQL scalar. */
export function scalarFor(prismaType: string): Scalar {
  switch (prismaType) {
    case "Int":
      return GraphQLInt;
    case "Float":
      return GraphQLFloat;
    case "Boolean":
      return GraphQLBoolean;
    case "String":
      return GraphQLString;
    case "DateTime":
      return DateTimeScalar;
    case "Decimal":
      return DecimalScalar;
    case "BigInt":
      return BigIntScalar;
    case "Bytes":
      return BytesScalar;
    case "Json":
      return JSONScalar;
    default:
      throw new Error(`No GraphQL scalar for Prisma type ${prismaType}`);
  }
}
