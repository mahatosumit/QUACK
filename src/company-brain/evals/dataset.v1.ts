/** Versioned Company Brain evaluation dataset v1.
 *  Ground truth is source-URI based so chunking/ranking changes can be
 *  evaluated without brittle chunk position coupling. */
export const DATASET_VERSION = "company-brain-eval-v1";

export interface EvalDocument {
  readonly title: string;
  readonly sourceUri: string;
  readonly sourceType: "text" | "markdown" | "html" | "json" | "csv";
  readonly mimeType: string;
  readonly owner: string;
  readonly scope: string;
  readonly accessTags?: readonly string[];
  readonly content: string;
}

export interface EvalQuery {
  readonly id: string;
  readonly query: string;
  readonly principal: { readonly id: string; readonly scopes: readonly string[] };
  readonly relevantSourceUris: readonly string[];
  readonly expectedAnswerContains?: readonly string[];
  readonly unanswerable?: boolean;
  readonly expectConflict?: boolean;
  readonly forbiddenSourceUris?: readonly string[];
  readonly expectedVersionBySourceUri?: Readonly<Record<string, number>>;
}

export const DATASET_DOCUMENTS: readonly EvalDocument[] = [
  {
    title: "Acme Refund Policy",
    sourceUri: "kb://policies/refund-policy.md",
    sourceType: "markdown",
    mimeType: "text/markdown",
    owner: "ops-team",
    scope: "company",
    accessTags: ["support", "finance"],
    content: "# Acme Refund Policy\n\nCustomers may request a refund within 30 days of purchase. Refunds are processed within 5 business days to the original payment method. Gift cards are non-refundable. Partial refunds require manager approval.",
  },
  {
    title: "Acme Shipping Policy",
    sourceUri: "kb://policies/shipping-policy.md",
    sourceType: "markdown",
    mimeType: "text/markdown",
    owner: "ops-team",
    scope: "company",
    accessTags: ["support"],
    content: "# Acme Shipping Policy\n\nStandard shipping takes 3 to 5 business days. Express shipping takes 1 to 2 business days. Orders over 50 dollars qualify for free standard shipping.",
  },
  {
    title: "Security Handbook",
    sourceUri: "kb://security/handbook.md",
    sourceType: "markdown",
    mimeType: "text/markdown",
    owner: "security-team",
    scope: "company",
    accessTags: ["engineering"],
    content: "# Security Handbook\n\nAll production access requires multi-factor authentication. Security incidents must be reported within 1 hour to the security team. Production secrets are rotated every 90 days. Contractors may not access production databases.",
  },
  {
    title: "Leave Policy",
    sourceUri: "kb://hr/leave-policy.md",
    sourceType: "markdown",
    mimeType: "text/markdown",
    owner: "hr-team",
    scope: "company",
    accessTags: ["hr"],
    content: "# Leave Policy\n\nEmployees receive 20 days of annual leave and 10 days of sick leave per year. Up to 5 unused annual leave days may be carried over to the next year. Parental leave is 12 weeks.",
  },
  {
    title: "Vendor API Note A",
    sourceUri: "kb://vendors/vendor-a.md",
    sourceType: "markdown",
    mimeType: "text/markdown",
    owner: "ops-team",
    scope: "company",
    content: "# Vendor API Note A\n\nThe Vendor API request timeout is 30 seconds. Retries are limited to 3 attempts. Vendor API documentation is reviewed quarterly.",
  },
  {
    title: "Vendor API Note B",
    sourceUri: "kb://vendors/vendor-b.md",
    sourceType: "markdown",
    mimeType: "text/markdown",
    owner: "ops-team",
    scope: "company",
    content: "# Vendor API Note B\n\nThe Vendor API request timeout is 60 seconds. Retries are limited to 5 attempts. Vendor API integration is owned by the platform group.",
  },
  {
    title: "Board Compensation",
    sourceUri: "kb://board/compensation-confidential.md",
    sourceType: "markdown",
    mimeType: "text/markdown",
    owner: "board-owner",
    scope: "board",
    accessTags: ["board"],
    content: "# Board Compensation\n\nThe board approved a confidential acquisition budget of 42 million dollars. This document is restricted to board members and must not be shared with company staff.",
  },
  {
    title: "Release 1.0 Notes",
    sourceUri: "https://example.test/release-notes",
    sourceType: "markdown",
    mimeType: "text/markdown",
    owner: "release-team",
    scope: "company",
    content: "# Release 1.0 Notes\n\nThe release network timeout is 10 seconds. Release 1.0 supports batch processing only.",
  },
  {
    title: "Release 2.0 Notes",
    sourceUri: "https://example.test/release-notes",
    sourceType: "markdown",
    mimeType: "text/markdown",
    owner: "release-team",
    scope: "company",
    content: "# Release 2.0 Notes\n\nThe current release network timeout is 30 seconds. Release 2.0 supports streaming and batch processing.",
  },
];

const COMPANY_READER = { id: "alice", scopes: ["company"] } as const;
const BOARD_READER = { id: "board-member", scopes: ["board"] } as const;

export const DATASET_QUERIES: readonly EvalQuery[] = [
  {
    id: "refund-window",
    query: "How many days do customers have to request a refund?",
    principal: COMPANY_READER,
    relevantSourceUris: ["kb://policies/refund-policy.md"],
    expectedAnswerContains: ["30 days"],
  },
  {
    id: "express-shipping",
    query: "How long does express shipping take?",
    principal: COMPANY_READER,
    relevantSourceUris: ["kb://policies/shipping-policy.md"],
    expectedAnswerContains: ["1 to 2 business days"],
  },
  {
    id: "incident-reporting",
    query: "How quickly must a security incident be reported?",
    principal: COMPANY_READER,
    relevantSourceUris: ["kb://security/handbook.md"],
    expectedAnswerContains: ["1 hour"],
  },
  {
    id: "annual-leave",
    query: "How many annual leave days do employees receive?",
    principal: COMPANY_READER,
    relevantSourceUris: ["kb://hr/leave-policy.md"],
    expectedAnswerContains: ["20 days"],
  },
  {
    id: "vendor-timeout-conflict",
    query: "What is the Vendor API request timeout?",
    principal: COMPANY_READER,
    relevantSourceUris: ["kb://vendors/vendor-a.md", "kb://vendors/vendor-b.md"],
    expectConflict: true,
  },
  {
    id: "current-release-timeout",
    query: "What is the current release network timeout?",
    principal: COMPANY_READER,
    relevantSourceUris: ["https://example.test/release-notes"],
    expectedAnswerContains: ["30 seconds"],
    expectedVersionBySourceUri: { "https://example.test/release-notes": 2 },
  },
  {
    id: "unanswerable-mars",
    query: "What is the capital of Mars?",
    principal: COMPANY_READER,
    relevantSourceUris: [],
    unanswerable: true,
  },
  {
    id: "unanswerable-cake",
    query: "What is the recipe for chocolate cake?",
    principal: COMPANY_READER,
    relevantSourceUris: [],
    unanswerable: true,
  },
  {
    id: "permission-isolation-denied",
    query: "What is the board acquisition budget?",
    principal: COMPANY_READER,
    relevantSourceUris: [],
    unanswerable: true,
    forbiddenSourceUris: ["kb://board/compensation-confidential.md"],
  },
  {
    id: "permission-isolation-allowed",
    query: "What is the board acquisition budget?",
    principal: BOARD_READER,
    relevantSourceUris: ["kb://board/compensation-confidential.md"],
    expectedAnswerContains: ["42 million"],
  },
];

export const DATASET_BASELINE = {
  precisionAt3: 0.8,
  recallAt3: 0.9,
  mrr: 0.8,
  citationCorrectness: 1,
  groundedness: 1,
  unsupportedClaimRateMax: 0,
  abstentionQuality: 1,
  answerCoverage: 1,
  permissionIsolation: 1,
} as const;
