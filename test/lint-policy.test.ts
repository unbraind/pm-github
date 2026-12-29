/** Ensure the repo configuration enforces the requested source syntax policy. */
import assert from "node:assert/strict";
import test from "node:test";
import { ESLint } from "eslint";
import config from "../scripts/eslint.config.ts";

test("canonical ESLint configuration rejects any, inline imports, and non-erasable syntax", async () => {
  assert.ok(config.length > 0);
  const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: config });
  for (const source of ["type Unsafe = any;", "const dependency = await import('./dependency.ts');",
    "type Inline = import('./dependency.ts').Result;", "enum Color { Red, Blue }"]) {
    const [result] = await eslint.lintText(source, { filePath: "policy-fixture.ts" });
    assert.ok(result!.messages.some(message => message.ruleId === "no-restricted-syntax"), source);
  }
  const [valid] = await eslint.lintText("export const source: string = 'checked';", { filePath: "policy-fixture.ts" });
  assert.equal(valid!.errorCount, 0);
});

test("PR lint rejects nested node:test cases and permits sequential cases", async () => {
  const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: config });
  const fixtures = [
    ['import test from "node:test"; test("outer", async t => { await t.test("inner", () => {}); });', 1],
    ['import { test as check } from "node:test"; check("outer", ctx => { void ctx["test"]("inner", () => {}); });', 1],
    ['import * as tests from "node:test"; tests.test("outer", ctx => { void ctx.test("inner", () => {}); });', 1],
    ['import test from "node:test"; test("outer", t => { t.after(() => {}); for (const t of [/ok/]) t.test("ok"); });', 0],
    ['import { mock } from "node:test"; const matches = mock.fn((pattern: RegExp) => pattern.test("ok")); matches(/ok/);', 0],
    ['import test from "node:test"; test.only("outer", t => t.test("inner", () => {}));', 1],
    ['import { it as check } from "node:test"; check.skip("outer", ctx => ctx.test("inner", () => {}));', 1],
    ['import * as tests from "node:test"; tests.describe["todo"]("outer", ctx => ctx.test("inner", () => {}));', 1],
    ['import { suite as group } from "node:test"; group("outer", ctx => ctx.test("inner", () => {}));', 1],
    ['import * as tests from "node:test"; tests.default.only("outer", ctx => ctx.test("inner", () => {}));', 1],
    ['import * as tests from "node:test"; tests.after((pattern: RegExp) => pattern.test("ok"));', 0],
    ['import { after as hook } from "node:test"; hook((pattern: RegExp) => pattern.test("ok"));', 0],
    ['import test from "node:test"; test("outer", (t, pattern: RegExp) => pattern.test("ok"));', 0],
    ['import test from "node:test"; test("outer", t => { const method = t.test; });', 0],
    ['import test from "node:test"; for (const name of ["json", "toon"]) test(name, () => {});', 0],
  ] as const;
  for (const [source, expected] of fixtures) {
    const [result] = await eslint.lintText(source, { filePath: "test/policy-fixture.test.ts" });
    assert.equal(result!.errorCount, expected, source);
    assert.ok(result!.messages.every(message => message.ruleId === "pm-github/no-nested-node-tests"), source);
  }
});
