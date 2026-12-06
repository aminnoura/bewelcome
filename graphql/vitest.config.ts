import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    env: { JWT_SECRET: process.env.JWT_SECRET ?? "test-secret-test-secret-test-secret-1234", SMTP_URL: "" },
    testTimeout: 20_000,
    // The database suites write to the same seeded members: run them one at a time.
    fileParallelism: process.env.TEST_DATABASE !== "1",
    // graphql 17 ships a "development" build; resolve every GraphQL package through Vite so
    // they all load the same copy ("Cannot use GraphQLSchema from another module or realm").
    server: { deps: { inline: [/graphql/, /@graphql-/, /@envelop/, /@whatwg-node/] } },
  },
});
