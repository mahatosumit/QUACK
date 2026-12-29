import {
  type JsonObject,
  type QuackError,
  type QuackErrorCategory,
  type QuackResult,
  fail,
} from "./types.js";

export interface QuackErrorOptions {
  readonly code: string;
  readonly message: string;
  readonly category: QuackErrorCategory;
  readonly recoverable?: boolean;
  readonly context?: JsonObject;
  readonly cause?: unknown;
}

export class QuackRuntimeError extends Error implements QuackError {
  readonly code: string;
  readonly category: QuackErrorCategory;
  readonly recoverable: boolean;
  readonly context?: JsonObject;

  constructor(options: QuackErrorOptions) {
    super(options.message, { cause: options.cause });
    this.name = this.constructor.name;
    this.code = options.code;
    this.category = options.category;
    this.recoverable = options.recoverable ?? false;
    this.context = options.context;
  }

  toQuackError(): QuackError {
    return {
      code: this.code,
      message: this.message,
      category: this.category,
      recoverable: this.recoverable,
      ...(this.context ? { context: this.context } : {}),
    };
  }

  toResult<T = never>(): QuackResult<T> {
    return fail(this.toQuackError());
  }
}

export class ValidationError extends QuackRuntimeError {
  constructor(message: string, code = "validation.invalid_input", context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "validation", recoverable: false, context, cause });
  }
}

export class ConfigurationError extends QuackRuntimeError {
  constructor(message: string, code = "config.invalid", context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "configuration", recoverable: false, context, cause });
  }
}

export class ProviderError extends QuackRuntimeError {
  constructor(message: string, code = "provider.failure", recoverable = true, context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "provider", recoverable, context, cause });
  }
}

export class ModelError extends QuackRuntimeError {
  constructor(message: string, code = "model.failure", recoverable = true, context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "model", recoverable, context, cause });
  }
}

export class ToolError extends QuackRuntimeError {
  constructor(message: string, code = "tool.execution_failed", recoverable = false, context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "tool", recoverable, context, cause });
  }
}

export class PermissionError extends QuackRuntimeError {
  constructor(message: string, code = "permission.denied", context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "permission", recoverable: false, context, cause });
  }
}

export class CapabilityDeniedError extends QuackRuntimeError {
  constructor(message: string, code = "capability.denied", context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "permission", recoverable: false, context, cause });
  }
}

export class ExecutionError extends QuackRuntimeError {
  constructor(message: string, code = "execution.failed", recoverable = false, context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "execution", recoverable, context, cause });
  }
}

export class VerificationError extends QuackRuntimeError {
  constructor(message: string, code = "verification.failed", context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "verification", recoverable: false, context, cause });
  }
}

export class PersistenceError extends QuackRuntimeError {
  constructor(message: string, code = "persistence.error", recoverable = true, context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "persistence", recoverable, context, cause });
  }
}

export class CancellationError extends QuackRuntimeError {
  constructor(message = "Operation was cancelled.", code = "cancellation.aborted", context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "cancellation", recoverable: false, context, cause });
  }
}

export class TimeoutError extends QuackRuntimeError {
  constructor(message = "Operation timed out.", code = "timeout.deadline_exceeded", context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "timeout", recoverable: true, context, cause });
  }
}

export class RecoveryError extends QuackRuntimeError {
  constructor(message: string, code = "recovery.failed", context?: JsonObject, cause?: unknown) {
    super({ code, message, category: "recovery", recoverable: false, context, cause });
  }
}

export function isQuackError(val: unknown): val is QuackError {
  return (
    typeof val === "object" &&
    val !== null &&
    "code" in val &&
    "message" in val &&
    "category" in val &&
    "recoverable" in val
  );
}

export function toQuackError(err: unknown, defaultCategory: QuackErrorCategory = "runtime"): QuackError {
  if (err instanceof QuackRuntimeError) {
    return err.toQuackError();
  }
  if (isQuackError(err)) {
    return err;
  }
  if (err instanceof Error) {
    return {
      code: "runtime.unhandled_exception",
      message: err.message,
      category: defaultCategory,
      recoverable: false,
    };
  }
  return {
    code: "runtime.unknown",
    message: String(err),
    category: defaultCategory,
    recoverable: false,
  };
}
