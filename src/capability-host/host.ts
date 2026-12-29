// FORGE capability host — KERNEL primitive #6, the ONLY effect executor.
// Pipeline per EXECUTION.md: schema → gate (verdict required) → dispatch
// record BEFORE effect → capability run → runtime-authored observation.
// INV-3: nothing outside this module + environments touches effect seams.

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { CapabilityImpl, DispatchContext, CapabilityRunResult } from "./types.js";
import type { CapabilityManifest } from "../contracts/grants.js";
import type { IsolationProfile } from "../contracts/capabilities.js";
import type { Grant, Proposal } from "../contracts/index.js";
import type { ForgeRecord } from "../contracts/records.js";
import type { GateVerdict } from "../gate/gate.js";
import { computeImplementationHash } from "../contracts/capabilities.js";
import { canonicalize } from "../codec/canonicalJson.js";
import { computeVerdictDigest } from "../gate/gate.js";

export class VerdictMismatchError extends Error {
  constructor(detail: string) {
    super(`capability host refused dispatch: ${detail}`);
    this.name = "VerdictMismatchError";
  }
}

import type { CapabilityRegistry } from "../capabilities/registry.js";

export interface HostOptions {
  /** Capability implementations keyed by canonical id (built-ins + packs). */
  capabilities: Map<string, CapabilityImpl>;
  /** Optional capability registry for identity validation and disablement status. */
  registry?: CapabilityRegistry;
  /** Optional active grant checker for revocation windows. */
  isGrantActive?: (grantId: string) => boolean;
  /** Runtime-assigned per-capability timeouts (C-3: never model-supplied). */
  timeoutFor: (manifest: CapabilityManifest) => number;
  /** Where observations/dispatch records are appended (the mission ledger). */
  append: (input: {
    kind: ForgeRecord["kind"];
    author: ForgeRecord["author"];
    body: unknown;
    refs?: string[];
  }) => ForgeRecord;
  /** Environment selection: the dispatch context decides local vs container. */
  environment: (envKind: "local" | "container") => DispatchContext["environment"];
  /** Mission id when this host is bound to a single mission (F-03). */
  missionId?: string;
  /** Optional workspace root for process-wide exclusive capability locking (D3 / F-04). */
  workspaceRoot?: string;
  /** Observation refs that the dispatched proposal refers to (for records). */
  now?: () => string;
}

interface InFlight {
  proposalId: string;
}

interface WaitRequest {
  exclusive: boolean;
  resolve: () => void;
  reject: (err: unknown) => void;
  signal: AbortSignal;
  onAbort: () => void;
}

/** Async serialization gate (F-04): replaces the 25ms busy-wait with a real
 *  FIFO waiter queue. Exclusive reservations wait for all active dispatches
 *  to drain; parallel reservations wait while an exclusive dispatch is active
 *  (or queued ahead of them) so stars/dispatch never interleave. Cancellation
 *  removes a queued waiter immediately and rejects with AbortError semantics. */
class ExecutionGate {
  private active = 0;
  private exclusiveActive = false;
  private queue: WaitRequest[] = [];

  acquire(exclusive: boolean, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      return Promise.reject(new VerdictMismatchError("execution aborted prior to effect run"));
    }
    return new Promise((resolve, reject) => {
      const req: WaitRequest = {
        exclusive,
        signal,
        resolve: () => {
          signal.removeEventListener("abort", onAbort);
          resolve(this.makeRelease(exclusive));
        },
        reject,
        onAbort: () => {
          const idx = this.queue.indexOf(req);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            reject(new VerdictMismatchError("execution aborted while waiting for exclusive capability"));
            this.pump();
          }
        },
      };
      const onAbort = req.onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
      this.queue.push(req);
      this.pump();
    });
  }

  private makeRelease(exclusive: boolean): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (exclusive) this.exclusiveActive = false;
      else this.active = Math.max(0, this.active - 1);
      this.pump();
    };
  }

  private pump(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      if (head.signal.aborted) {
        this.queue.shift();
        head.reject(new VerdictMismatchError("execution aborted while waiting for exclusive capability"));
        continue;
      }
      if (head.exclusive) {
        if (this.exclusiveActive || this.active > 0) break;
        this.queue.shift();
        this.exclusiveActive = true;
        head.resolve();
        break;
      }
      // Parallel work must not run beside an exclusive dispatch, and queued
      // exclusive work must not be starved by later parallel work (FIFO).
      if (this.exclusiveActive) break;
      this.queue.shift();
      this.active++;
      head.resolve();
    }
  }
}

const workspaceGates = new Map<string, ExecutionGate>();

function canonicalWorkspaceGateKey(rawRoot?: string): string {
  const resolved = resolve(rawRoot && rawRoot.trim().length > 0 ? rawRoot : ".");
  let real: string;
  try {
    real = realpathSync.native(resolved);
  } catch {
    real = resolved;
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function gateForWorkspace(rawRoot?: string): ExecutionGate {
  const key = canonicalWorkspaceGateKey(rawRoot);
  let gate = workspaceGates.get(key);
  if (!gate) {
    gate = new ExecutionGate();
    workspaceGates.set(key, gate);
  }
  return gate;
}

export class CapabilityHost {
  private inFlight = new Map<string, InFlight>();
  private activeSubprocesses = 0;

  constructor(private readonly opts: HostOptions) {}

  manifest(capability: string): CapabilityManifest {
    const impl = this.opts.capabilities.get(capability);
    if (!impl) throw new VerdictMismatchError(`unknown capability "${capability}"`);
    return impl.manifest;
  }

  /**
   * Execute a proposal that the Gate has already approved.
   * The verdict is bound to the proposal: capability and args must match —
   * the host never re-derives authority, and never executes without one.
   */
  async execute(
    proposal: Proposal,
    verdict: GateVerdict & { type: "allow" },
    proposalId: string,
    ctx: DispatchContext,
  ): Promise<ForgeRecord> {
    const impl = this.opts.capabilities.get(proposal.capability);
    if (!impl) throw new VerdictMismatchError(`unknown capability "${proposal.capability}"`);
    if (!verdict || typeof verdict !== "object" || (verdict as { type?: unknown }).type !== "allow") {
      throw new VerdictMismatchError(`non-allow verdict cannot dispatch`);
    }
    if (!verdict.resolved || typeof verdict.resolved !== "object" || verdict.resolved.capability !== proposal.capability) {
      throw new VerdictMismatchError("verdict capability does not match proposal");
    }
    if (typeof verdict.grantId !== "string" || verdict.grantId === "") {
      throw new VerdictMismatchError("empty grant id");
    }
    const validIsolationProfiles = new Set<IsolationProfile>(["sandboxed", "sandboxed-network", "host"]);
    if (!validIsolationProfiles.has(verdict.isolationProfile)) {
      throw new VerdictMismatchError("missing or invalid verdict isolation profile");
    }
    if (ctx.isolationProfile !== undefined && ctx.isolationProfile !== verdict.isolationProfile) {
      throw new VerdictMismatchError("verdict isolation profile does not match dispatch context");
    }
    // F-03: the verdict must be bound to THIS proposal's exact arguments and
    // resolved constraints. Compare canonical JSON (key-order independent) and
    // recompute the digest, so a stale/mutated/reused verdict can never execute.
    let proposalArgsCanonical: string;
    let verdictArgsCanonical: string;
    try {
      proposalArgsCanonical = canonicalize(proposal.args as Parameters<typeof canonicalize>[0]);
      verdictArgsCanonical = canonicalize(verdict.resolved.args as Parameters<typeof canonicalize>[0]);
    } catch {
      throw new VerdictMismatchError("malformed proposal or verdict arguments");
    }
    if (proposalArgsCanonical !== verdictArgsCanonical) {
      throw new VerdictMismatchError("verdict arguments do not match proposal");
    }
    if (typeof verdict.proposalId !== "string" || verdict.proposalId.length === 0) {
      throw new VerdictMismatchError("verdict is not bound to a proposal id");
    }
    if (verdict.proposalId !== proposalId) {
      throw new VerdictMismatchError("verdict proposal id does not match dispatched proposal");
    }
    if (this.opts.missionId !== undefined && ctx.missionId !== this.opts.missionId) {
      throw new VerdictMismatchError("dispatch context mission id does not match host mission scope");
    }
    if (this.opts.missionId !== undefined && verdict.missionId === undefined) {
      throw new VerdictMismatchError("verdict is not bound to host mission scope");
    }
    if (ctx.missionId !== undefined && verdict.missionId === undefined) {
      throw new VerdictMismatchError("verdict is not bound to mission context");
    }
    if (verdict.missionId !== undefined && ctx.missionId === undefined) {
      throw new VerdictMismatchError("dispatch context is missing mission id required by verdict");
    }
    if (verdict.missionId !== ctx.missionId) {
      throw new VerdictMismatchError("verdict mission id does not match dispatch context");
    }
    if (typeof verdict.proposalDigest !== "string" || !/^[0-9a-f]{64}$/.test(verdict.proposalDigest)) {
      throw new VerdictMismatchError("missing or malformed verdict proposal digest");
    }
    let expectedDigest: string;
    try {
      expectedDigest = computeVerdictDigest(
        proposal,
        verdict.resolved,
        verdict.proposalId,
        verdict.missionId,
        verdict.grantId,
        verdict.isolationProfile,
      );
    } catch {
      throw new VerdictMismatchError("malformed verdict binding payload");
    }
    if (verdict.proposalDigest !== expectedDigest) {
      throw new VerdictMismatchError("verdict digest does not match proposal binding");
    }

    // Resource limit: maxSubprocesses bound (enforced atomically after slot acquisition)
    const isProcessSpawn = impl.manifestV2?.sideEffects.includes("process_spawn") ?? false;
    const maxSubprocesses = impl.manifestV2?.resourceLimits?.maxSubprocesses;

    // Phase 6 - Window 3: Atomic Pre-Dispatch verification
    const isGrantActiveFn = ctx.isGrantActive ?? this.opts.isGrantActive;
    if (isGrantActiveFn && !isGrantActiveFn(verdict.grantId)) {
      throw new VerdictMismatchError(`grant "${verdict.grantId}" was revoked prior to dispatch (REVOKED_PRE_DISPATCH)`);
    }

    const regEntry = this.opts.registry?.get(proposal.capability);
    const expectedImplHash = ctx.pinnedIdentity?.implementationHash ?? regEntry?.identity.implementationHash;

    if (this.opts.registry) {
      const status = this.opts.registry.getStatus(proposal.capability);
      if (status === "disabled" || status === "quarantined") {
        throw new VerdictMismatchError(`capability "${proposal.capability}" is ${status} in registry (REVOKED_PRE_DISPATCH)`);
      }
      if (ctx.pinnedIdentity) {
        const idCheck = this.opts.registry.validateIdentity(ctx.pinnedIdentity);
        if (!idCheck.valid) {
          this.opts.append({
            kind: "observation.interrupted",
            author: "runtime",
            body: {
              proposalId,
              phase: "pre-dispatch-quarantine",
              note: `capability identity check failed: ${idCheck.reason}`,
              pinnedIdentity: ctx.pinnedIdentity,
            },
            refs: [proposalId],
          });
          throw new VerdictMismatchError(`capability identity check failed: ${idCheck.reason}`);
        }
      }
    }

    // F-01: Verify executable implementation identity. If substituted, quarantine and record evidence in ledger.
    if (expectedImplHash) {
      const actualImplHash = computeImplementationHash(impl);
      if (actualImplHash !== expectedImplHash) {
        if (this.opts.registry) {
          this.opts.registry.setStatus(proposal.capability, "quarantined", "executable implementation substitution detected");
        }
        this.opts.append({
          kind: "observation.interrupted",
          author: "runtime",
          body: {
            proposalId,
            phase: "pre-effect",
            note: `capability identity substitution detected: expected ${expectedImplHash}, got ${actualImplHash}`,
            capabilityId: ctx.pinnedIdentity?.capabilityId ?? proposal.capability,
            version: ctx.pinnedIdentity?.version ?? regEntry?.manifest.version ?? "1.0.0",
            manifestHash: ctx.pinnedIdentity?.manifestHash ?? regEntry?.identity.manifestHash,
            expectedImplementationHash: expectedImplHash,
            observedImplementationHash: actualImplHash,
            grantId: verdict.grantId,
            ...(ctx.missionId ? { missionId: ctx.missionId } : {}),
            ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
          },
          refs: [proposalId],
        });
        throw new VerdictMismatchError(
          `capability identity substitution detected: expected ${expectedImplHash}, got ${actualImplHash}`,
        );
      }
    }

    const manifest = impl.manifest;
    const timeoutMs = this.opts.timeoutFor(manifest);
    const envKind = ctx.environmentKind ?? "local";

    // F-04 (D3): process-wide per-workspace async serialization gate.
    // Exclusive dispatches wait for all in-flight work on the same canonical
    // workspace; parallel dispatches wait behind an active/queued exclusive.
    const releaseSlot = await gateForWorkspace(ctx.workspaceRoot ?? this.opts.workspaceRoot).acquire(
      manifest.concurrency === "exclusive",
      ctx.signal,
    );
    const inFlight: InFlight = { proposalId };
    this.inFlight.set(proposalId, inFlight);
    let subprocessReserved = false;

    try {
      if (isProcessSpawn && maxSubprocesses !== undefined && this.activeSubprocesses >= maxSubprocesses) {
        throw new VerdictMismatchError(`resource limit exceeded: maxSubprocesses (${maxSubprocesses}) reached`);
      }
      if (isProcessSpawn) {
        this.activeSubprocesses++;
        subprocessReserved = true;
      }
      // Phase 6 - Window 4: Pre-Execution cancellation check
      if (ctx.signal.aborted) {
        throw new VerdictMismatchError("execution aborted prior to effect run");
      }
      if (isGrantActiveFn && !isGrantActiveFn(verdict.grantId)) {
        throw new VerdictMismatchError(`grant "${verdict.grantId}" revoked during pre-exec`);
      }

      const capabilityId = ctx.pinnedIdentity?.capabilityId ?? proposal.capability;
      const version = ctx.pinnedIdentity?.version ?? regEntry?.manifest.version ?? (manifest as any).version ?? "1.0.0";
      const manifestHash = ctx.pinnedIdentity?.manifestHash ?? regEntry?.identity.manifestHash ?? (manifest as any).manifestHash ?? ("0".repeat(64) as any);
      const implementationHash = ctx.pinnedIdentity?.implementationHash ?? regEntry?.identity.implementationHash ?? (impl as any).implementationHash ?? ("0".repeat(64) as any);

      // Step 7A: Invariant INV-15: Isolation is authoritative
      // Model proposal cannot select environment via args to escape sandboxing.
      const effectiveIsolationProfile: IsolationProfile = verdict.isolationProfile;
      const executionCtx: DispatchContext = {
        ...ctx,
        isolationProfile: effectiveIsolationProfile,
      };

      // ADR-006: the dispatch record is written BEFORE the effect executes.
      // It is the crash boundary; recovery classifies from its presence.
      this.opts.append({
        kind: "proposal.dispatched",
        author: "runtime",
        body: {
          proposalId,
          grantId: verdict.grantId,
          capabilityId,
          version,
          manifestHash,
          implementationHash,
          environment: envKind,
          isolationProfile: effectiveIsolationProfile,
          timeoutMs,
          ...(ctx.missionId ? { missionId: ctx.missionId } : {}),
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        },
        refs: [proposalId],
      });

      // Phase 6 - Window 5: Active execution (cancellation signal is passed)
      const env = this.opts.environment(envKind);
      let result: CapabilityRunResult;
      try {
        result = await impl.run(proposal, executionCtx, { timeoutMs, signal: ctx.signal, isolationProfile: effectiveIsolationProfile });
      } catch (err) {
        if (ctx.signal.aborted) {
          return this.opts.append({
            kind: "observation.interrupted",
            author: "runtime",
            body: {
              proposalId,
              phase: "post-effect-unknown",
              note: "execution aborted by revocation signal (EFFECT_UNKNOWN)",
            },
            refs: [proposalId],
          });
        }
        throw err;
      }

      if (ctx.signal.aborted) {
        return this.opts.append({
          kind: "observation.interrupted",
          author: "runtime",
          body: {
            proposalId,
            phase: "post-effect-unknown",
            note: "execution aborted by revocation signal (EFFECT_UNKNOWN)",
          },
          refs: [proposalId],
        });
      }

      // Phase 6 - Window 6: Post-Execution Pre-Commit check
      if (isGrantActiveFn && !isGrantActiveFn(verdict.grantId)) {
        this.opts.append({
          kind: "observation.interrupted",
          author: "runtime",
          body: {
            proposalId,
            phase: "post-effect-unknown",
            note: `grant "${verdict.grantId}" was revoked prior to ledger observation commit (REVOKED_PRE_COMMIT)`,
          },
          refs: [proposalId],
        });
        throw new VerdictMismatchError(
          `capability host refused commit: grant "${verdict.grantId}" was revoked prior to ledger observation commit (REVOKED_PRE_COMMIT)`,
        );
      }

      // runtime-authored observation (INV-1) — never model-supplied
      return this.opts.append({
        kind: result.observationKind,
        author: "runtime",
        body: result.observation,
        refs: [proposalId],
      });
    } finally {
      if (subprocessReserved) {
        this.activeSubprocesses = Math.max(0, this.activeSubprocesses - 1);
      }
      this.inFlight.delete(proposalId);
      releaseSlot();
    }
  }
}
