import type { Problem } from "./problems.ts";
import type { ValidationReport } from "./validate.ts";

function location(p: Problem): string {
  if (p.line === null) return p.file;
  return `${p.file}:${p.line}:${p.column ?? 1}`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function formatHuman(report: ValidationReport): string {
  const lines: string[] = [];
  for (const p of report.problems) {
    const code = p.keyword === undefined ? p.code : `${p.code}:${p.keyword}`;
    lines.push(`${location(p)}  ${p.severity}  ${p.message}  [${code}]`);

    if (p.hint?.trim()) {
      lines.push(`  ${p.hint}`);
    }
  }
  if (report.problems.length > 0) lines.push("");
  const { errors, warnings, files } = report.summary;
  const verdict = report.ok ? "ok" : "failed";
  lines.push(
    `factory validate: ${verdict}. ${plural(errors, "error")}, ${plural(warnings, "warning")} in ${plural(files, "file")}.`,
  );
  const stubs: string[] = [];
  if (report.seams.schemas.stub) stubs.push("schema validation is a minimal structural check");
  if (report.seams.cel.stub) stubs.push("CEL expressions are not type-checked yet");
  if (stubs.length > 0) lines.push(`note: ${stubs.join("; ")}.`);
  return `${lines.join("\n")}\n`;
}

/**
 * One problem as `--json` prints it. Every problem has the same keys in the same order, with
 * `null` where a key doesn't apply, so a tool can read them without checking which exist.
 * `params` is the exception: only `schema` problems have it.
 */
export function problemJson(p: Problem): Record<string, unknown> {
  return {
    severity: p.severity,
    code: p.code,
    message: p.message,
    hint: p.hint ?? null,
    file: p.file,
    line: p.line,
    column: p.column,
    pointer: p.pointer ?? null,
    keyword: p.keyword ?? null,
    ...(p.params === undefined ? {} : { params: p.params }),
  };
}

export function formatJson(report: ValidationReport): string {
  return `${JSON.stringify({ ...report, problems: report.problems.map(problemJson) }, null, 2)}\n`;
}
