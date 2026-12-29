import { createId, now, type IsoTimestamp, type JsonObject, type InteractionMode } from "./types.js";
import { type EventBus } from "../events/event-bus.js";

export type SessionStatus = "idle" | "active" | "paused" | "completed" | "failed";

export interface SessionIdentity {
  readonly sessionId: string;
  readonly createdAt: IsoTimestamp;
  readonly updatedAt: IsoTimestamp;
  readonly metadata: Record<string, string>;
}

export interface SessionConfig {
  readonly mode: InteractionMode;
  readonly workspaceRoot: string;
  readonly defaultModel?: string;
  readonly maxTokens?: number;
  readonly temperature?: number;
}

export interface MessageRecord {
  readonly id: string;
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly timestamp: IsoTimestamp;
  readonly metadata?: JsonObject;
}

export interface SessionConversationContext {
  readonly systemPrompt?: string;
  readonly history: readonly MessageRecord[];
  readonly variables: Record<string, string>;
}

export interface SessionRuntimeState {
  readonly status: SessionStatus;
  readonly activeMissionId?: string;
  readonly activeExecutionId?: string;
  readonly currentPlanId?: string;
  readonly error?: string;
}

export interface SessionSnapshot {
  readonly snapshotId: string;
  readonly timestamp: IsoTimestamp;
  readonly state: SessionRuntimeState;
  readonly conversation: SessionConversationContext;
}

export interface Session {
  readonly identity: SessionIdentity;
  readonly config: SessionConfig;
  readonly context: SessionConversationContext;
  readonly runtimeState: SessionRuntimeState;
  addMessage(role: MessageRecord["role"], content: string, metadata?: JsonObject): MessageRecord;
  updateStatus(status: SessionStatus, error?: string): void;
  setActiveMission(missionId: string | undefined): void;
  createSnapshot(): SessionSnapshot;
  restoreSnapshot(snapshot: SessionSnapshot): void;
}

export class CoreSession implements Session {
  private _updatedAt: IsoTimestamp;
  private _status: SessionStatus = "idle";
  private _activeMissionId?: string;
  private _activeExecutionId?: string;
  private _currentPlanId?: string;
  private _error?: string;
  private _history: MessageRecord[] = [];
  private _variables: Record<string, string> = {};
  private _systemPrompt?: string;
  private readonly _undoStack: SessionSnapshot[] = [];
  private readonly _redoStack: SessionSnapshot[] = [];

  constructor(
    readonly identity: SessionIdentity,
    readonly config: SessionConfig,
    private readonly eventBus?: EventBus,
  ) {
    this._updatedAt = identity.updatedAt;
  }

  get context(): SessionConversationContext {
    return {
      systemPrompt: this._systemPrompt,
      history: [...this._history],
      variables: { ...this._variables },
    };
  }

  get runtimeState(): SessionRuntimeState {
    return {
      status: this._status,
      activeMissionId: this._activeMissionId,
      activeExecutionId: this._activeExecutionId,
      currentPlanId: this._currentPlanId,
      error: this._error,
    };
  }

  addMessage(role: MessageRecord["role"], content: string, metadata?: JsonObject): MessageRecord {
    const msg: MessageRecord = {
      id: createId("msg"),
      role,
      content,
      timestamp: now(),
      metadata,
    };
    this._history.push(msg);
    this._updatedAt = now();
    return msg;
  }

  updateStatus(status: SessionStatus, error?: string): void {
    this._status = status;
    this._error = error;
    this._updatedAt = now();
    if (this.eventBus) {
      void this.eventBus.emit("session.paused", {
        sessionId: this.identity.sessionId,
        status,
        error: error ?? null,
      }, { sessionId: this.identity.sessionId });
    }
  }

  setActiveMission(missionId: string | undefined): void {
    this._activeMissionId = missionId;
    this._updatedAt = now();
  }

  createSnapshot(): SessionSnapshot {
    const snapshot: SessionSnapshot = {
      snapshotId: createId("snap"),
      timestamp: now(),
      state: { ...this.runtimeState },
      conversation: { ...this.context },
    };
    this._undoStack.push(snapshot);
    return snapshot;
  }

  restoreSnapshot(snapshot: SessionSnapshot): void {
    this._status = snapshot.state.status;
    this._activeMissionId = snapshot.state.activeMissionId;
    this._activeExecutionId = snapshot.state.activeExecutionId;
    this._currentPlanId = snapshot.state.currentPlanId;
    this._error = snapshot.state.error;
    this._systemPrompt = snapshot.conversation.systemPrompt;
    this._history = [...snapshot.conversation.history];
    this._variables = { ...snapshot.conversation.variables };
    this._updatedAt = now();
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, CoreSession>();

  constructor(private readonly eventBus?: EventBus) {}

  createSession(options: {
    sessionId?: string;
    mode?: InteractionMode;
    workspaceRoot?: string;
    defaultModel?: string;
    metadata?: Record<string, string>;
  } = {}): Session {
    const sessionId = options.sessionId ?? createId("ses");
    if (this.sessions.has(sessionId)) {
      throw new Error(`Session already exists: ${sessionId}`);
    }

    const identity: SessionIdentity = {
      sessionId,
      createdAt: now(),
      updatedAt: now(),
      metadata: options.metadata ?? {},
    };

    const config: SessionConfig = {
      mode: options.mode ?? "chat",
      workspaceRoot: options.workspaceRoot ?? process.cwd(),
      defaultModel: options.defaultModel,
    };

    const session = new CoreSession(identity, config, this.eventBus);
    this.sessions.set(sessionId, session);

    if (this.eventBus) {
      void this.eventBus.emit("session.created", {
        sessionId,
        mode: config.mode,
        workspaceRoot: config.workspaceRoot,
      }, { sessionId });
    }

    return session;
  }

  getSession(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  listSessions(): readonly Session[] {
    return [...this.sessions.values()];
  }

  deleteSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.runtimeState.status === "active") {
      throw new Error(`Cannot delete active session: ${sessionId}`);
    }
    const deleted = this.sessions.delete(sessionId);
    if (deleted && this.eventBus) {
      void this.eventBus.emit("session.ended", { sessionId }, { sessionId });
    }
    return deleted;
  }
}
