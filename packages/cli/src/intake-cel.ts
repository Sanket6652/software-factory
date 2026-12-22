import { compile as compileCel, evaluate as evaluateCel, fromValue } from "@agentrail/cel";

/** CEL for intake `when` and dedupe-key templates, declaring each binding by its value. */
export function intakeCel(expression: string, bindings: Record<string, unknown>) {
  const variables = Object.fromEntries(Object.entries(bindings).map(([k, v]) => [k, fromValue(v)]));
  const compiled = compileCel(expression, { variables } as never);
  if (!compiled.ok) return { ok: false as const, error: compiled.errors[0]?.message ?? "invalid" };
  const result = evaluateCel(compiled.program, bindings);
  return result.ok
    ? { ok: true as const, value: result.value }
    : { ok: false as const, error: result.error.message };
}
