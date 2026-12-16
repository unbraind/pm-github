/** Prevent node:test context subtests in files exercised by native Bun. */
import type { Rule } from "eslint";

const noNestedNodeTests: Rule.RuleModule = {
  /** Match the callback parameter by binding so renames and shadowing work. */
  create(context) {
    const source = context.sourceCode;
    return {
      MemberExpression(node) {
        const { object, property, computed } = node;
        if (object.type !== "Identifier") return;
        const isTestMethod = computed
          ? property.type === "Literal" && property.value === "test"
          : property.type === "Identifier" && property.name === "test";
        if (!isTestMethod) return;

        const parameter = source.getScope(node).references.find(ref => ref.identifier === object)?.resolved?.defs[0];
        if (parameter?.type !== "Parameter") return;
        const registration = source.getAncestors(parameter.node).at(-1);
        if (registration?.type !== "CallExpression") return;
        const callee = registration.callee.type === "MemberExpression" ? registration.callee.object : registration.callee;
        if (callee.type !== "Identifier") return;
        const binding = source.getScope(registration).references.find(ref => ref.identifier === callee)?.resolved?.defs[0];
        if (binding?.type !== "ImportBinding" || binding.parent.source.value !== "node:test") return;

        context.report({ node, message: "Use top-level test registrations or run the cases directly in a loop for native Bun compatibility." });
      },
    };
  },
};

export default noNestedNodeTests;
