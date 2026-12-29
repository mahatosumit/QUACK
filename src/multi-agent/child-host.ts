// FORGE Child Runtime Host (D1 / AC-07: Hybrid Proposal-Only Default + Real Scoped Execution)
// Local runtime executing within the physical jail, maintaining local gate and child ledger.
// Guarantees: Zero synthetic fs/http fabrication; missing capabilities/artifacts fail closed.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import type { Proposal } from "../contracts/proposals.js";
import type { AgentId, DelegationId, Grant, IncarnationEpoch, Iso8601, MissionId } from "../contracts/index.js";
import type { EffectiveAuthorityEnvelope } from "../contracts/delegation.js";
import { evaluateProposal, PathEscapeError, type GateCallerContext, type GateVerdict } from "../gate/gate.js";
import { safeConnectionFetch } from "../capabilities/safe-http.js";
import type { Ledger } from "../ledger/ledger.js";
import { AttributionBindingValidator, type ExpectedAttributionContext } from "./attribution.js";
import { JailSecurityViolationError, ProcessJail, type JailExecutionResult } from "./process-jail.js";

export type ChildExecutionLifecycleState =
  | "proposed"
  | "dispatched"
  | "executed"
  | "verified"
  | "blocked"
  | "unsupported"
  | "failed";

export interface ChildDispatchResult {
  ok: boolean;
  lifecycleState: ChildExecutionLifecycleState;
  verified: boolean;
  verdict: GateVerdict | null;
  output?: unknown;
  error?: string;
  usage?: { tokensIn?: number; tokensOut?: number; modelCalls?: number };
}

export interface ChildWebFetcher {
  (url: string, opts: { maxBytes?: number; timeoutMs?: number; allowLoopback?: boolean }): Promise<{
    status: number;
    body: Uint8Array;
    effectiveUrl: string;
    truncated: boolean;
    redirectBlocked: boolean;
  }>;
}

export interface ChildHostInitOptions {
  childMissionId: MissionId;
  childAgentId: AgentId;
  delegationId: DelegationId;
  incarnationEpoch: IncarnationEpoch;
  envelope: EffectiveAuthorityEnvelope;
  childWorkspaceRoot: string;
  childArtifactsRoot: string;
  childLedger: Ledger;
  jail: ProcessJail;
  parentArtifactBytes?: (sha256: string) => Uint8Array | null;
  webFetcher?: ChildWebFetcher;
  allowLoopbackFetch?: boolean;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export class ChildRuntimeHost {
  readonly childMissionId: MissionId;
  readonly childAgentId: AgentId;
  readonly delegationId: DelegationId;
  readonly incarnationEpoch: IncarnationEpoch;
  readonly envelope: EffectiveAuthorityEnvelope;
  readonly childWorkspaceRoot: string;
  readonly childArtifactsRoot: string;
  readonly childLedger: Ledger;
  readonly jail: ProcessJail;
  private readonly localGrants: Grant[];
  private readonly parentArtifactBytes?: (sha256: string) => Uint8Array | null;
  private readonly webFetcher: ChildWebFetcher;
  private readonly allowLoopbackFetch: boolean;

  constructor(opts: ChildHostInitOptions) {
    this.childMissionId = opts.childMissionId;
    this.childAgentId = opts.childAgentId;
    this.delegationId = opts.delegationId;
    this.incarnationEpoch = opts.incarnationEpoch;
    this.envelope = opts.envelope;
    this.childWorkspaceRoot = normalize(resolve(opts.childWorkspaceRoot));
    this.childArtifactsRoot = normalize(resolve(opts.childArtifactsRoot));
    this.childLedger = opts.childLedger;
    this.jail = opts.jail;
    this.parentArtifactBytes = opts.parentArtifactBytes;
    this.allowLoopbackFetch = opts.allowLoopbackFetch ?? false;
    this.webFetcher = opts.webFetcher ?? ((url, fetchOpts) =>
      safeConnectionFetch(url, {
        method: "GET",
        maxBytes: fetchOpts.maxBytes ?? 1_000_000,
        timeoutMs: fetchOpts.timeoutMs ?? 15_000,
        allowLoopback: fetchOpts.allowLoopback ?? this.allowLoopbackFetch,
        urlAuthority: (candidate: string) => {
          try {
            this.jail.assertNetworkAllowed(new URL(candidate).host);
            return true;
          } catch {
            return false;
          }
        },
      }));

    // Synthesize local grants strictly constrained by EffectiveAuthorityEnvelope
    this.localGrants = opts.envelope.capabilities.map((cap, idx) => ({
      id: `grt_child_${idx}` as any,
      missionId: opts.childMissionId,
      capability: cap,
      constraints: opts.envelope.constraints,
      expiresAt: opts.envelope.expiresAt,
      issuer: "envelope" as const,
      parentGrantId: null,
    }));
  }

  get callerContext(): GateCallerContext {
    return {
      agentId: this.childAgentId,
      delegationId: this.delegationId,
      incarnationEpoch: this.incarnationEpoch,
    };
  }

  get attributionContext(): ExpectedAttributionContext {
    return {
      childMissionId: this.childMissionId,
      childAgentId: this.childAgentId,
      delegationId: this.delegationId,
      incarnationEpoch: this.incarnationEpoch,
    };
  }

  /** Stage content bytes into child artifact storage prior to execution. */
  stageArtifact(sha256Hex: string, bytes: Uint8Array): void {
    const computed = sha256(bytes);
    if (computed !== sha256Hex) {
      throw new Error(`Artifact integrity mismatch: expected ${sha256Hex}, computed ${computed}`);
    }
    this.childLedger.writeArtifact(bytes, sha256Hex);
  }

  private resolveArtifact(sha256Hex: string): Uint8Array | null {
    const local = this.childLedger.readArtifact(sha256Hex);
    if (local) return local;
    return this.parentArtifactBytes ? this.parentArtifactBytes(sha256Hex) : null;
  }

  /**
   * D1 Hybrid Dispatch:
   * - proposal-only mode (default when proposal.capability === "delegate" or options.proposalOnly === true):
   *   records/returns explicit "proposed" state without performing side effects.
   * - real execution mode: enforces attribution, binds childMissionId + Gate verdict,
   *   executes through real Physical Jail / adapters, and independently verifies outputs.
   */
  async dispatch(
    proposal: Proposal,
    caller: GateCallerContext = this.callerContext,
    options: { readonly proposalOnly?: boolean } = {},
  ): Promise<ChildDispatchResult> {
    // 1. Attribution Verification (Step 2B.5)
    AttributionBindingValidator.validateCallerContext(caller, this.attributionContext);

    if (options.proposalOnly === true || proposal.capability === "delegate") {
      return {
        ok: true,
        lifecycleState: "proposed",
        verified: false,
        verdict: null,
        output: {
          proposed: true,
          capability: proposal.capability,
          childMissionId: this.childMissionId,
          delegationId: this.delegationId,
        },
      };
    }

    // 2. Local Gate Evaluation bound to childMissionId
    const verdict = evaluateProposal(proposal, { rationale: "child execution", citations: [] }, {
      grants: this.localGrants,
      callerContext: caller,
      missionId: this.childMissionId,
      resolvePath: {
        resolveReal: (p) => {
          try {
            this.jail.assertPathAccessAllowed(p);
          } catch {
            throw new PathEscapeError(p);
          }
          return normalize(p).replace(/\\/g, "/").replace(/^\.\//, "");
        },
      },
    });

    if (verdict.type !== "allow") {
      return {
        ok: false,
        lifecycleState: "blocked",
        verified: false,
        verdict,
        error: verdict.type === "reject" ? verdict.detail : `Blocked awaiting authorization (${verdict.request.capability})`,
      };
    }

    // 3. Physical Jail & Real Adapter Execution (zero synthetic data)
    try {
      const nowIso = new Date().toISOString() as Iso8601;
      switch (proposal.capability) {
        case "fs": {
          this.jail.assertPathAccessAllowed(proposal.args.path);
          const fullPath = join(this.childWorkspaceRoot, proposal.args.path);
          const op = proposal.args.op;
          let beforeHash: string | null = null;
          let beforeBytes: Uint8Array | null = null;
          if (existsSync(fullPath)) {
            beforeBytes = new Uint8Array(readFileSync(fullPath));
            beforeHash = sha256(beforeBytes);
          }

          if (op === "write" || op === "append") {
            const contentRef = proposal.args.contentRef;
            if (!contentRef) {
              return {
                ok: false,
                lifecycleState: "blocked",
                verified: false,
                verdict,
                error: `Child fs ${op} requires contentRef staged in artifact store`,
              };
            }
            const staged = this.resolveArtifact(contentRef);
            if (!staged) {
              return {
                ok: false,
                lifecycleState: "blocked",
                verified: false,
                verdict,
                error: `Missing staged artifact bytes for contentRef ${contentRef}; synthetic fallback forbidden`,
              };
            }
            const targetBytes = op === "append" && beforeBytes
              ? new Uint8Array([...beforeBytes, ...staged])
              : staged;

            mkdirSync(dirname(fullPath), { recursive: true });
            // Re-verify canonical containment after mkdir
            this.jail.assertPathAccessAllowed(proposal.args.path);
            writeFileSync(fullPath, targetBytes);

            const verifiedDiskBytes = new Uint8Array(readFileSync(fullPath));
            const actualHash = sha256(verifiedDiskBytes);
            const expectedHash = sha256(targetBytes);
            if (actualHash !== expectedHash) {
              return {
                ok: false,
                lifecycleState: "failed",
                verified: false,
                verdict,
                error: `Post-write verification hash mismatch for ${proposal.args.path}`,
              };
            }

            const obs = this.childLedger.append({
              kind: "observation.fs",
              author: "runtime",
              ts: nowIso,
              body: {
                op,
                path: proposal.args.path,
                beforeHash: beforeHash as any,
                afterHash: actualHash as any,
                diffRef: null,
              },
            });
            return {
              ok: true,
              lifecycleState: "verified",
              verified: true,
              verdict,
              output: { written: true, path: proposal.args.path, beforeHash, afterHash: actualHash, byteLength: verifiedDiskBytes.byteLength, observationId: obs.id },
            };
          }

          if (op === "mkdir") {
            mkdirSync(fullPath, { recursive: true });
            const dirHash = sha256(new TextEncoder().encode(`dir:${proposal.args.path}`));
            const obs = this.childLedger.append({
              kind: "observation.fs",
              author: "runtime",
              ts: nowIso,
              body: { op: "mkdir", path: proposal.args.path, beforeHash: null, afterHash: dirHash as any, diffRef: null },
            });
            return {
              ok: true,
              lifecycleState: "verified",
              verified: true,
              verdict,
              output: { createdDir: true, path: proposal.args.path, observationId: obs.id },
            };
          }

          return {
            ok: false,
            lifecycleState: "unsupported",
            verified: false,
            verdict,
            error: `Unsupported child fs op "${op}"`,
          };
        }

        case "shell": {
          this.jail.assertShellAllowed();
          const res: JailExecutionResult = await this.jail.executeCommand([...proposal.args.argv], {
            cwd: proposal.args.cwd,
          });
          const rawOut = new TextEncoder().encode(`${res.stdout}\n${res.stderr}`);
          const outputRef = sha256(rawOut);
          this.childLedger.writeArtifact(rawOut, outputRef);
          const obs = this.childLedger.append({
            kind: "observation.shell",
            author: "runtime",
            ts: nowIso,
            body: {
              argv: proposal.args.argv,
              cwd: proposal.args.cwd,
              exit: res.exitCode,
              signal: null,
              outputRef: outputRef as any,
              truncated: false,
              durationMs: res.durationMs,
              envIdentity: { type: "local", hostFingerprint: "child-jail" },
            },
          });
          const ok = res.exitCode === 0;
          return {
            ok,
            lifecycleState: ok ? "verified" : "failed",
            verified: ok,
            verdict,
            output: { ...res, outputRef, observationId: obs.id },
            ...(ok ? {} : { error: `Child shell command exited ${res.exitCode}` }),
          };
        }

        case "web_fetch": {
          const urlObj = new URL(proposal.args.url);
          this.jail.assertNetworkAllowed(urlObj.host);
          const fetched = await this.webFetcher(proposal.args.url, {
            maxBytes: proposal.args.maxBytes,
            timeoutMs: 15_000,
            allowLoopback: this.allowLoopbackFetch,
          });
          if (fetched.redirectBlocked) {
            return {
              ok: false,
              lifecycleState: "blocked",
              verified: false,
              verdict,
              error: `Child web_fetch blocked unauthorized redirect from ${proposal.args.url}`,
            };
          }
          if (fetched.status < 200 || fetched.status >= 400) {
            return {
              ok: false,
              lifecycleState: "failed",
              verified: false,
              verdict,
              error: `Child web_fetch returned HTTP ${fetched.status}`,
            };
          }
          const contentRef = sha256(fetched.body);
          this.childLedger.writeArtifact(fetched.body, contentRef);
          const obs = this.childLedger.append({
            kind: "observation.web_fetch",
            author: "runtime",
            ts: nowIso,
            body: {
              url: fetched.effectiveUrl,
              status: fetched.status,
              title: "Fetched",
              contentRef: contentRef as any,
              extractMode: proposal.args.extractMode ?? "raw",
              byteLength: fetched.body.byteLength,
              truncated: fetched.truncated,
            },
          });
          return {
            ok: true,
            lifecycleState: "verified",
            verified: true,
            verdict,
            output: {
              fetched: true,
              host: new URL(fetched.effectiveUrl).host,
              effectiveUrl: fetched.effectiveUrl,
              status: fetched.status,
              byteLength: fetched.body.byteLength,
              contentRef,
              observationId: obs.id,
            },
          };
        }

        default:
          return {
            ok: false,
            lifecycleState: "unsupported",
            verified: false,
            verdict,
            error: `Unsupported child capability "${proposal.capability}" — failing closed`,
          };
      }
    } catch (err: any) {
      if (err instanceof JailSecurityViolationError) {
        return { ok: false, lifecycleState: "blocked", verified: false, verdict, error: err.message };
      }
      return {
        ok: false,
        lifecycleState: "failed",
        verified: false,
        verdict,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
