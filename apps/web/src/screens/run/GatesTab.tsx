/**
 * Gates: the triage summary and evidence card (where and when the gates ran, the bundle hash, the counts and the
 * card-level evidence), then one evidence block per gate on the current version with its findings,
 * flaky and cached flags, the command that reproduces it and links to its evidence. Re-run, (for
 * soft gates only) a recorded waiver, and settling an inconclusive gate as pass or fail, when the
 * client can do them. Results on earlier versions are kept but marked as not counting.
 */
import { useState } from "react";
import { ReadinessHeadline } from "../../components/agent/Readiness.tsx";
import { ReasonInput } from "../../components/agent/ReasonInput.tsx";
import { Hash, Section, StateBadge } from "../../components/bits.tsx";
import { Badge } from "../../components/ui/badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "../../components/ui/card.tsx";
import { CodeBlock } from "../../components/ui/code-block.tsx";
import { Dialog } from "../../components/ui/dialog.tsx";
import { SegmentedControl } from "../../components/ui/segmented-control.tsx";
import { toast } from "../../components/ui/toaster.tsx";
import { useCaps, useFactory, useMe, useViewer } from "../../data/react.tsx";
import { plural } from "../../lib/format.ts";
import { selfResolveRefusal } from "../../model/access.ts";
import { currentEvidence } from "../../model/approval.ts";
import { reasonCheck } from "../../model/decisions.ts";
import { short } from "../../model/events.ts";
import { safeHref } from "../../model/links.ts";
import { semanticOfGate } from "../../model/states.ts";
import type { EvidenceLink, GateEvidence, GateFinding, RunDetail } from "../../model/types.ts";

/** A plain-language label for a gate kind, including `builtin.<name>`. */
export function kindLabel(kind: GateEvidence["kind"]): string {
  switch (kind) {
    case "builtin.agentrail_simulation":
      return "Agentrail simulation · deployed product";
    case "command":
      return "command · verifier sandbox";
    case "policy":
      return "policy (CEL / Rego)";
    case "external_check":
      return "external check";
    case "llm_judge":
      return "LLM judge · other vendor · fresh context";
    default:
      return `built-in check (${kind.slice("builtin.".length)})`;
  }
}

const ENDED: ReadonlySet<string> = new Set([
  "succeeded",
  "rejected",
  "failed",
  "canceled",
  "expired",
  "no_op",
  "rolled_back",
]);

/** A result for people: "not_run" reads "not run". */
export const resultLabel = (result: GateEvidence["result"]): string => result.replace(/_/g, " ");

const isFailing = (gate: GateEvidence) => gate.result === "fail" || gate.result === "error";
const isAdvisoryFinding = (gate: GateEvidence) =>
  gate.enforcement === "advisory" && (gate.findings?.length ?? 0) > 0;

function triageRank(gate: GateEvidence): number {
  if (isFailing(gate)) return 0;
  if (gate.result === "inconclusive") return 1;
  if (isAdvisoryFinding(gate)) return 2;
  if (gate.result === "running" || gate.result === "pending") return 3;
  return 4;
}

/** Put the most urgent results first, keeping the original order within each group. */
export function sortGatesForTriage(gates: readonly GateEvidence[]): GateEvidence[] {
  return [...gates].sort((a, b) => triageRank(a) - triageRank(b));
}

const TIER: Record<GateEvidence["enforcement"], string> = {
  shadow: "shadow: recorded only",
  advisory: "advisory: shown, blocks auto-approval",
  soft_mandatory: "soft mandatory: blocks, can be waived with a reason",
  hard_mandatory: "hard mandatory: blocks, no waiver",
};

const SEVERITY_TONE = {
  info: "neutral",
  low: "info",
  medium: "warning",
  high: "danger",
} as const;

const ISOLATION: Record<string, string> = {
  microvm: "microVM",
  container: "container",
  vm: "VM",
  direct: "no isolation (direct)",
};

function Findings({ findings }: { findings: GateFinding[] }) {
  return (
    <ul className="sf-findings" aria-label="Findings">
      {findings.map((f, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: findings have no id
        <li key={i}>
          <Badge tone={SEVERITY_TONE[f.severity]} size="sm">
            {f.severity}
          </Badge>{" "}
          {f.message}
          {(f.path || f.test) && (
            <span className="sf-muted">
              {" "}
              ·{" "}
              <code>
                {f.path}
                {f.line !== undefined ? `:${f.line}` : ""}
              </code>
              {f.test ? ` · ${f.test}` : ""}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Evidence in the blob store, by hash; a link when the server gave a URL. */
export function EvidenceLinks({ links, label }: { links: EvidenceLink[]; label: string }) {
  return (
    <ul className="sf-plain sf-evidence-links" aria-label={label}>
      {links.map((l) => (
        <li key={l.hash}>
          <span className="sf-muted">{l.kind.replace(/_/g, " ")}</span>{" "}
          {safeHref(l.url) ? (
            <a href={safeHref(l.url)} target="_blank" rel="noreferrer">
              {l.label ?? short(l.hash)}
            </a>
          ) : (
            <span>{l.label ?? l.kind}</span>
          )}{" "}
          <Hash value={l.hash} />
        </li>
      ))}
    </ul>
  );
}

function EvidenceCardSummary({ run, current }: { run: RunDetail; current: GateEvidence[] }) {
  const g = run.gates;
  const flaky = current.filter((e) => e.flaky).length;
  const cached = current.filter((e) => e.cached).length;
  return (
    <Section title="Evidence card">
      <dl className="sf-kv">
        {run.artifact && (
          <>
            <dt>Verifies</dt>
            <dd>
              {run.artifact.label ?? run.artifact.type} · version {run.artifact.version} ·{" "}
              <Hash value={run.artifact.hash} />
              {run.artifact.pr && (
                <span className="sf-muted">
                  {" "}
                  · head <code>{run.artifact.pr.headSha.slice(0, 7)}</code>
                </span>
              )}
              {run.artifact.base && (
                <span className="sf-muted">
                  {" "}
                  · base <code>{run.artifact.base.ref}</code>@
                  <code>{run.artifact.base.sha.slice(0, 7)}</code>
                </span>
              )}
            </dd>
          </>
        )}
        <dt>Result</dt>
        <dd>
          {g.passed}/{g.total} passed
          {g.failing > 0 && ` · ${g.failing} failing`}
          {g.advisoryFindings > 0 && ` · ${g.advisoryFindings} advisory`}
          {flaky > 0 && ` · ${flaky} flaky`}
          {cached > 0 && ` · ${cached} cached`}
        </dd>
        {run.verifier && (
          <>
            <dt>Verifier</dt>
            <dd>
              {ISOLATION[run.verifier.isolation] ?? run.verifier.isolation}
              {run.verifier.pool && ` · pool ${run.verifier.pool}`}
              <span className="sf-muted"> · a fresh sandbox, never the author's</span>
            </dd>
          </>
        )}
        {run.verifiedAt !== undefined && run.verifiedAt > 0 && (
          <>
            <dt>Verified</dt>
            <dd>
              <time dateTime={new Date(run.verifiedAt).toISOString()}>
                {new Date(run.verifiedAt).toISOString().replace("T", " ").slice(0, 16)} UTC
              </time>
            </dd>
          </>
        )}
        {run.evidenceHash && (
          <>
            <dt>Evidence bundle</dt>
            <dd>
              <Hash value={run.evidenceHash} />
            </dd>
          </>
        )}
      </dl>
      {run.attachments && run.attachments.length > 0 && (
        <EvidenceLinks links={run.attachments} label="Evidence card attachments" />
      )}
    </Section>
  );
}

export function GatesTab({ run }: { run: RunDetail }) {
  const { client } = useFactory();
  const me = useMe();
  const viewer = useViewer();
  const caps = useCaps(run.requesterId);
  const [waiving, setWaiving] = useState<GateEvidence | null>(null);
  const [resolving, setResolving] = useState<GateEvidence | null>(null);
  const [attentionOnly, setAttentionOnly] = useState(false);
  const hash = run.artifact?.hash;
  if (!hash) return <p className="sf-muted">No artifact, so no gates yet.</p>;
  const current = sortGatesForTriage(currentEvidence(run.evidence, hash));
  const failing = current.filter(isFailing).length;
  const passed = current.filter((e) => e.result === "pass").length;
  const inconclusive = current.filter((e) => e.result === "inconclusive").length;
  const showTriage = failing > 0 || inconclusive > 0;
  const visible =
    showTriage && attentionOnly
      ? current.filter((e) => isFailing(e) || e.result === "inconclusive" || isAdvisoryFinding(e))
      : current;
  const older = run.evidence.filter((e) => e.artifactHash !== hash);
  // A verify-only run that ended (its PR was merged or closed) has nothing left to re-verify.
  const ended = run.verifyOnly === true && ENDED.has(run.state);
  const canRerun = caps.actions.has("rerun_gate") && !ended;
  const canWaiveAtAll = caps.actions.has("waive");
  const canResolveAtAll = caps.actions.has("resolve_gate") && !ENDED.has(run.state);
  const showCard =
    run.verifyOnly === true || run.evidenceHash !== undefined || run.verifier !== undefined;

  const rerun = async (gate?: string) => {
    const r = await client.act(
      run.id,
      gate ? { kind: "rerun_gate", gate } : { kind: "rerun_gate" },
    );
    if (r.ok) toast.success(gate ? `Re-running ${gate}` : "Re-running every gate");
    else toast.error(r.error);
  };

  return (
    <div className="sf-gates">
      {showTriage && (
        <div className="sf-gate-triage">
          <p className="sf-muted">
            <strong className="sf-gate-triage__failing">{failing} failing</strong> · {passed} passed
            {inconclusive > 0 && ` · ${inconclusive} inconclusive`}
          </p>
          <fieldset className="sf-gate-triage__filters">
            <legend className="sf-sr">Filter gates</legend>
            <Button
              className="sf-gate-triage__pill"
              size="sm"
              variant={attentionOnly ? "ghost" : "secondary"}
              aria-pressed={!attentionOnly}
              onClick={() => setAttentionOnly(false)}
            >
              All
            </Button>
            <Button
              className="sf-gate-triage__pill"
              size="sm"
              variant={attentionOnly ? "secondary" : "ghost"}
              aria-pressed={attentionOnly}
              onClick={() => setAttentionOnly(true)}
            >
              Needs attention
            </Button>
          </fieldset>
        </div>
      )}
      {run.readiness && <ReadinessHeadline readiness={run.readiness} />}
      {showCard && <EvidenceCardSummary run={run} current={current} />}
      <div className="sf-gates__intro">
        <p className="sf-muted">
          Results for version {run.artifact?.version} (<code>{short(hash)}</code>).{" "}
          {current.some((e) => e.kind === "builtin.agentrail_simulation")
            ? "Agentrail checks the deployed product. New verification passes can use Agentrail quota, including re-runs."
            : "Gates run in a fresh verifier sandbox, never in the agent's box."}
        </p>
        {canRerun && run.verifyOnly && (
          <Button size="sm" variant="secondary" onClick={() => rerun()}>
            Re-run all gates
          </Button>
        )}
      </div>
      <div className="sf-gates__grid">
        {visible.map((e) => {
          const s = semanticOfGate(e.result, e.enforcement);
          const failed = isFailing(e);
          const canWaive = canWaiveAtAll && e.enforcement === "soft_mandatory" && failed;
          const canResolve = canResolveAtAll && e.result === "inconclusive";
          const resolveRefusal = canResolve
            ? selfResolveRefusal(viewer, e.enforcement, run.requesterId)
            : undefined;
          const simulation = e.kind === "builtin.agentrail_simulation";
          const showRerun =
            canRerun &&
            ((simulation && run.verifyOnly && e.result === "pass") ||
              failed ||
              e.result === "inconclusive" ||
              e.flaky === true);
          return (
            <Card
              key={e.gate}
              as="article"
              className="sf-gate-result"
              data-gate={e.gate}
              data-gate-attention={failed || undefined}
            >
              <CardHeader
                title={<code>{e.gate}</code>}
                description={`${kindLabel(e.kind)} · ${TIER[e.enforcement]}`}
                action={
                  <StateBadge
                    state={(e.findings?.length ?? 0) > 0 && s === "pass" ? "waiting" : s}
                    label={resultLabel(e.result)}
                  />
                }
                titleAs="h3"
              />
              <CardContent>
                <p
                  {...(e.result === "not_run"
                    ? { "data-not-run": e.gate, className: "sf-muted" }
                    : {})}
                >
                  {simulation && (e.result === "pending" || e.result === "running")
                    ? "Waiting for the Agentrail simulation verdict…"
                    : e.result === "not_run"
                      ? (e.detail ?? e.summary)
                      : e.summary}
                  {e.flaky && (
                    <>
                      {" "}
                      <Badge tone="warning" size="sm">
                        flaky
                      </Badge>
                    </>
                  )}
                  {e.cached && (
                    <>
                      {" "}
                      <Badge tone="neutral" size="sm">
                        cached
                      </Badge>
                    </>
                  )}
                </p>
                {simulation && e.result === "error" && e.summary.includes("AGENTRAIL_API_KEY") && (
                  <a
                    href="https://app.agentrail.co/account/api-keys"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Set up an Agentrail workspace key
                  </a>
                )}
                {e.findings && e.findings.length > 0 && <Findings findings={e.findings} />}
                {e.detail &&
                  e.result !== "not_run" &&
                  (simulation ? (
                    <p className="sf-muted">{e.detail}</p>
                  ) : (
                    <CodeBlock code={e.detail} language="bash" copyable wrap maxHeight={160} />
                  ))}
                {e.reproduce && (
                  <div className="sf-reproduce">
                    <span className="sf-muted">Reproduce</span>
                    <CodeBlock code={e.reproduce} language="bash" copyable wrap />
                  </div>
                )}
                {e.evidence && e.evidence.length > 0 && (
                  <EvidenceLinks links={e.evidence} label={`Evidence for ${e.gate}`} />
                )}
                <p className="sf-muted">
                  {e.durationMs !== undefined &&
                    (e.cached
                      ? "reused from an identical earlier pass"
                      : `took ${Math.max(1, Math.round(e.durationMs / 1000))}s`)}
                  {e.judge &&
                    ` · judged by ${e.judge.model}${e.judge.confidence !== undefined ? ` (confidence ${e.judge.confidence})` : ""}`}
                </p>
                {e.waiver && (
                  <p className="sf-muted">
                    Waived by {e.waiver.by}: {e.waiver.reason}
                  </p>
                )}
                {(showRerun || canWaive || canResolve) && (
                  <div className="sf-row-actions">
                    {showRerun && (
                      <Button size="sm" variant="secondary" onClick={() => rerun(e.gate)}>
                        {simulation ? "Re-run simulation" : "Re-run gate"}
                      </Button>
                    )}
                    {canWaive && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={me.id === run.requesterId}
                        title={
                          me.id === run.requesterId
                            ? "The requester can't waive their own gate"
                            : undefined
                        }
                        onClick={() => setWaiving(e)}
                      >
                        Waive gate…
                      </Button>
                    )}
                    {canResolve && (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={resolveRefusal !== undefined}
                        title={resolveRefusal}
                        onClick={() => setResolving(e)}
                      >
                        Resolve gate…
                      </Button>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>
      {current.length === 0 && (
        <p className="sf-muted">No gate has reported on this version yet.</p>
      )}
      {older.length > 0 && (
        <details className="sf-older">
          <summary>{plural(older.length, "result")} on earlier versions (don't count)</summary>
          <ul>
            {older.map((e) => (
              <li key={`${e.artifactHash}:${e.gate}`}>
                <code>{short(e.artifactHash)}</code> <code>{e.gate}</code>: {resultLabel(e.result)}{" "}
                · {e.summary}
              </li>
            ))}
          </ul>
        </details>
      )}
      {waiving && <WaiveDialog gate={waiving} runId={run.id} onClose={() => setWaiving(null)} />}
      {resolving && (
        <ResolveDialog gate={resolving} runId={run.id} onClose={() => setResolving(null)} />
      )}
    </div>
  );
}

function WaiveDialog({
  gate,
  runId,
  onClose,
}: {
  gate: GateEvidence;
  runId: string;
  onClose: () => void;
}) {
  const { client } = useFactory();
  const [reason, setReason] = useState("");
  const send = async () => {
    // The waiver names the version it is for: the server refuses it if that isn't current
    const r = await client.act(runId, {
      kind: "waive",
      gate: gate.gate,
      reason,
      artifactHash: gate.artifactHash,
    });
    if (r.ok) {
      toast.success(`${gate.gate} waived`, {
        description: "The waiver is recorded and counted in Insights.",
      });
      onClose();
    } else toast.error(r.error);
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Waive ${gate.gate}`}
      description="Soft-mandatory gates can be waived by someone other than the requester and the agent, with a written reason."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={!reasonCheck(reason).enabled} onClick={send}>
            Waive gate
          </Button>
        </>
      }
    >
      <ReasonInput
        label="Reason"
        hint="Shown on the evidence card and counted in Insights."
        value={reason}
        onChange={setReason}
      />
    </Dialog>
  );
}

/** Settle an inconclusive gate as pass or fail, with a written reason, on the version shown. */
function ResolveDialog({
  gate,
  runId,
  onClose,
}: {
  gate: GateEvidence;
  runId: string;
  onClose: () => void;
}) {
  const { client } = useFactory();
  const [outcome, setOutcome] = useState<"pass" | "fail">("fail");
  const [reason, setReason] = useState("");
  const send = async () => {
    // The resolution names the version it is for: the server refuses it if that isn't current
    const r = await client.act(runId, {
      kind: "resolve_gate",
      gate: gate.gate,
      artifactHash: gate.artifactHash,
      pass: outcome === "pass",
      reason: reason.trim(),
    });
    if (r.ok) {
      toast.success(`${gate.gate} settled as ${outcome}`, {
        description: "The resolution and its reason are recorded on the run.",
      });
      onClose();
    } else toast.error(r.error);
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Resolve ${gate.gate}`}
      description="The gate couldn't decide. Settle it as pass or fail on this version, with a written reason."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={!reasonCheck(reason).enabled} onClick={send}>
            Resolve gate as {outcome}
          </Button>
        </>
      }
    >
      <div className="sf-stack">
        <p className="sf-muted">{gate.summary}</p>
        <SegmentedControl<"pass" | "fail">
          aria-label="Resolution"
          fullWidth
          value={outcome}
          onChange={setOutcome}
          options={[
            { value: "fail", label: "Fail" },
            { value: "pass", label: "Pass" },
          ]}
        />
        <ReasonInput
          label="Reason"
          hint="Recorded with the resolution on the run's timeline."
          value={reason}
          onChange={setReason}
        />
      </div>
    </Dialog>
  );
}
