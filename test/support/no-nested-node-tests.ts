/** Prevent node:test context subtests in files exercised by native Bun. */
import type { Rule, SourceCode } from "eslint";
import type { CallExpression, MemberExpression } from "estree";

const registrations = new Set(["test", "it", "describe", "suite"]);
const modifiers = new Set(["only", "skip", "todo"]);

/** Read literal bracket access and ordinary dotted access alike. */
function memberName({ property, computed }: MemberExpression): string | undefined {
  if (!computed && property.type === "Identifier") return property.name;
  if (computed && property.type === "Literal" && typeof property.value === "string") return property.value;
  return undefined;
}

/** Resolve registration syntax to the original node:test import. */
function isRegistration(source: SourceCode, callee: CallExpression["callee"]): boolean {
  const modifier = callee.type === "MemberExpression" && modifiers.has(memberName(callee) ?? "");
  const target = modifier ? callee.object : callee;
  const local = target.type === "MemberExpression" ? target.object : target;
  if (local.type !== "Identifier") return false;
  const binding = source.getScope(local).references.find(ref => ref.identifier === local)?.resolved?.defs[0];
  if (binding?.type !== "ImportBinding" || binding.parent.source.value !== "node:test") return false;

  if (target.type === "MemberExpression") {
    const name = memberName(target);
    return (binding.node.type === "ImportNamespaceSpecifier" && name === "default")
      || (binding.node.type !== "ImportSpecifier" && registrations.has(name ?? ""));
  }
  if (binding.node.type === "ImportDefaultSpecifier") return true;
  if (binding.node.type !== "ImportSpecifier") return false;
  const imported = binding.node.imported;
  const name = imported.type === "Identifier" ? imported.name : imported.value;
  return typeof name === "string" && (name === "default" || registrations.has(name));
}

const noNestedNodeTests: Rule.RuleModule = {
  /** Match the first callback parameter by binding so renames and shadowing work. */
  create(context) {
    const source = context.sourceCode;
    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== "MemberExpression" || memberName(callee) !== "test") return;
        const { object } = callee;
        if (object.type !== "Identifier") return;

        const parameter = source.getScope(object).references.find(ref => ref.identifier === object)?.resolved?.defs[0];
        if (parameter?.type !== "Parameter" || parameter.node.params[0] !== parameter.name) return;
        const registration = source.getAncestors(parameter.node).at(-1);
        if (registration?.type !== "CallExpression" || registration.arguments.at(-1) !== parameter.node
          || !isRegistration(source, registration.callee)) return;

        context.report({ node: callee, message: "Use top-level test registrations or run the cases directly in a loop for native Bun compatibility." });
      },
    };
  },
};

export default noNestedNodeTests;
