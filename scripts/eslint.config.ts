/** Apply the shared strict syntax policy to authored source and tests. */
import { defineConfig } from "eslint/config";
import { fleetEslintConfig } from "pm-ops/eslint";
import noNestedNodeTests from "../test/support/no-nested-node-tests.ts";

export default defineConfig([
  ...fleetEslintConfig(),
  {
    files: ["test/**/*.ts"],
    plugins: { "pm-github": { rules: { "no-nested-node-tests": noNestedNodeTests } } },
    rules: { "pm-github/no-nested-node-tests": "error" },
  },
]);
