/**
 * Security Fabric — Phase 2 barrel export.
 *
 * Single canonical import surface for all capability fabric and sandbox
 * primitives.  Import from here rather than individual modules.
 */

// ── Capability Broker ────────────────────────────────────────────────────────
export {
  CANONICAL_CAPABILITY_IDS,
  CapabilityGrantRegistry,
  PermissionBackedCapabilityBroker,
  InMemoryCapabilityGrantRegistry,
  JsonFileCapabilityGrantRegistry,
  capabilityIdForPermission,
  defineCapabilityForPermission,
  buildToolCapabilityRequest,
  classifyPermissionAction,
  resourceKindForPermission,
  scopeForPermission,
  scopeAllows,
} from "./capability-broker.js";
export type {
  CanonicalCapabilityId,
  CapabilityPolicyOutcome,
  CapabilityActionClass,
  CapabilityResourceKind,
  CapabilityScope,
  CapabilityGrantScopeRestrictions,
  CapabilityGrantApprovalMetadata,
  CapabilityGrant,
  CapabilityGrantCreateInput,
  CapabilityGrantMatch,
  CapabilityDefinition,
  CapabilityRequest,
  CapabilityDecision,
  CapabilityBroker,
} from "./capability-broker.js";

// ── Secure Sandbox ───────────────────────────────────────────────────────────
export { SecureSandbox } from "./sandbox.js";
export type {
  SandboxExecutionOptions,
  SandboxExecutionResult,
  SandboxExecutionStatus,
} from "./sandbox.js";

// ── Network Policy ───────────────────────────────────────────────────────────
export {
  NetworkPolicyEngine,
  isNonPublicAddress,
} from "./network-policy.js";
export type {
  NetworkAccessMode,
  NetworkPolicyRule,
  NetworkPolicyRequest,
  NetworkPolicyDecision,
  NetworkPolicyOptions,
} from "./network-policy.js";

// ── Approval ─────────────────────────────────────────────────────────────────
export {
  ConsoleApprovalCallback,
  RiskAwareApprovalPolicy,
} from "./approval-controller.js";
export type {
  RiskLevel,
  RiskAssessment,
  ApprovalCallback,
} from "./approval-controller.js";

export {
  QueuedApprovalCallback,
} from "./approval-queue.js";
export type {
  PendingApproval,
  ApprovalDecision,
} from "./approval-queue.js";

// ── Secrets ──────────────────────────────────────────────────────────────────
export {
  redactSecrets,
  EnvironmentSecretProvider,
  readProviderCredentialForBoot,
} from "./secret-provider.js";
export type {
  SecretProvider,
  SecretDescriptor,
  SecretResolution,
} from "./secret-provider.js";

// ── Permissions ──────────────────────────────────────────────────────────────
export {
  isPermission,
  DenyByDefaultPermissionPolicy,
  AllowListPermissionPolicy,
} from "./permissions.js";
export type {
  Permission,
  PermissionRequest,
  PermissionDecision,
  PermissionPolicy,
} from "./permissions.js";
