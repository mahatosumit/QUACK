/**
 * Collaboration Manager — Team collaboration for QUACK missions
 *
 * Enables multi-user mission collaboration, shared context, and team workflows.
 */

import { EventBus } from "../events/event-bus.js";
import { createId, now, type JsonObject } from "../core/types.js";

export interface TeamMember {
  id: string;
  name: string;
  email: string;
  role: "owner" | "admin" | "member" | "viewer";
  joinedAt: string;
  avatarUrl?: string;
}

export interface CollaborationSession {
  id: string;
  missionId: string;
  teamId: string;
  ownerId: string;
  members: TeamMember[];
  createdAt: string;
  updatedAt: string;
  status: "active" | "paused" | "completed" | "archived";
  sharedContext: Record<string, unknown>;
  permissions: CollaborationPermissions;
}

export interface CollaborationPermissions {
  canEditMission: string[]; // member IDs
  canApprove: string[];
  canView: string[];
  canInvite: string[];
}

export interface CollaborationEvent {
  type: "member_joined" | "member_left" | "permission_changed" | "context_updated" | "comment_added" | "approval_requested" | "approval_resolved";
  sessionId: string;
  actorId: string;
  timestamp: string;
  data: JsonObject;
}

export interface Comment {
  id: string;
  sessionId: string;
  authorId: string;
  content: string;
  createdAt: string;
  updatedAt?: string;
  threadId?: string;
  mentions: string[];
}

export class CollaborationManager {
  private sessions = new Map<string, CollaborationSession>();
  private events = new Map<string, CollaborationEvent[]>();
  private comments = new Map<string, Comment[]>();
  private eventBus: EventBus;
  private teamId: string;
  private currentUserId: string;

  constructor(eventBus: EventBus, teamId: string, currentUserId: string) {
    this.eventBus = eventBus;
    this.teamId = teamId;
    this.currentUserId = currentUserId;
  }

  /**
   * Create a new collaboration session for a mission
   */
  async createSession(missionId: string, initialMembers: TeamMember[] = []): Promise<CollaborationSession> {
    const session: CollaborationSession = {
      id: createId("collab"),
      missionId,
      teamId: this.teamId,
      ownerId: this.currentUserId,
      members: [
        { id: this.currentUserId, name: "You", email: "", role: "owner", joinedAt: now() },
        ...initialMembers,
      ],
      createdAt: now(),
      updatedAt: now(),
      status: "active",
      sharedContext: {},
      permissions: {
        canEditMission: [this.currentUserId],
        canApprove: [this.currentUserId],
        canView: [this.currentUserId, ...initialMembers.map((m) => m.id)],
        canInvite: [this.currentUserId],
      },
    };

    this.sessions.set(session.id, session);
    this.events.set(session.id, []);
    this.comments.set(session.id, []);

    this.emitEvent(session.id, {
      type: "member_joined",
      sessionId: session.id,
      actorId: this.currentUserId,
      timestamp: now(),
      data: { member: { ...session.members[0] } },
    });

    return session;
  }

  /**
   * Get a collaboration session
   */
  getSession(sessionId: string): CollaborationSession | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Get session by mission ID
   */
  getSessionByMission(missionId: string): CollaborationSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.missionId === missionId) return session;
    }
    return undefined;
  }

  /**
   * List all sessions for the team
   */
  listSessions(): CollaborationSession[] {
    return Array.from(this.sessions.values()).filter((s) => s.teamId === this.teamId);
  }

  /**
   * Invite a member to a session
   */
  async inviteMember(sessionId: string, member: TeamMember, invitedBy: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    if (!session.permissions.canInvite.includes(invitedBy)) {
      throw new Error("Not authorized to invite members");
    }

    if (session.members.some((m) => m.id === member.id)) {
      return false; // Already a member
    }

    session.members.push(member);
    session.permissions.canView.push(member.id);
    session.updatedAt = now();

    this.emitEvent(sessionId, {
      type: "member_joined",
      sessionId,
      actorId: invitedBy,
      timestamp: now(),
      data: { member: { ...member } },
    });

    return true;
  }

  /**
   * Remove a member from a session
   */
  async removeMember(sessionId: string, memberId: string, removedBy: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    if (session.ownerId === memberId) {
      throw new Error("Cannot remove session owner");
    }

    if (!session.permissions.canInvite.includes(removedBy) && removedBy !== memberId) {
      throw new Error("Not authorized to remove this member");
    }

    session.members = session.members.filter((m) => m.id !== memberId);
    session.permissions.canView = session.permissions.canView.filter((id) => id !== memberId);
    session.permissions.canEditMission = session.permissions.canEditMission.filter((id) => id !== memberId);
    session.permissions.canApprove = session.permissions.canApprove.filter((id) => id !== memberId);
    session.permissions.canInvite = session.permissions.canInvite.filter((id) => id !== memberId);
    session.updatedAt = now();

    this.emitEvent(sessionId, {
      type: "member_left",
      sessionId,
      actorId: removedBy,
      timestamp: now(),
      data: { memberId },
    });

    return true;
  }

  /**
   * Update member permissions
   */
  async updatePermissions(
    sessionId: string,
    memberId: string,
    permissions: Partial<CollaborationPermissions>,
    updatedBy: string
  ): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    if (!session.permissions.canInvite.includes(updatedBy) && updatedBy !== session.ownerId) {
      throw new Error("Not authorized to change permissions");
    }

    const member = session.members.find((m) => m.id === memberId);
    if (!member) return false;

    for (const [key, value] of Object.entries(permissions)) {
      if (value && Array.isArray(value)) {
        (session.permissions as any)[key] = value;
      }
    }
    session.updatedAt = now();

    this.emitEvent(sessionId, {
      type: "permission_changed",
      sessionId,
      actorId: updatedBy,
      timestamp: now(),
      data: { memberId, permissions },
    });

    return true;
  }

  /**
   * Update shared context
   */
  async updateContext(sessionId: string, context: JsonObject, updatedBy: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    if (!session.permissions.canEditMission.includes(updatedBy)) {
      throw new Error("Not authorized to update context");
    }

    session.sharedContext = { ...session.sharedContext, ...context };
    session.updatedAt = now();

    this.emitEvent(sessionId, {
      type: "context_updated",
      sessionId,
      actorId: updatedBy,
      timestamp: now(),
      data: { context },
    });

    return true;
  }

  /**
   * Add a comment to a session
   */
  async addComment(sessionId: string, content: string, authorId: string, threadId?: string): Promise<Comment> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Session not found");

    if (!session.permissions.canView.includes(authorId)) {
      throw new Error("Not a member of this session");
    }

    const comment: Comment = {
      id: createId("comment"),
      sessionId,
      authorId,
      content,
      createdAt: now(),
      threadId,
      mentions: this.extractMentions(content),
    };

    const comments = this.comments.get(sessionId) ?? [];
    comments.push(comment);
    this.comments.set(sessionId, comments);

    return comment;
  }

  /**
   * Get comments for a session
   */
  getComments(sessionId: string): Comment[] {
    return this.comments.get(sessionId) ?? [];
  }

  /**
   * Get events for a session
   */
  getEvents(sessionId: string): CollaborationEvent[] {
    return this.events.get(sessionId) ?? [];
  }

  /**
   * Subscribe to session events
   */
  subscribe(sessionId: string, callback: (event: CollaborationEvent) => void): () => void {
    // In a real implementation, this would use the event bus
    return () => {};
  }

  /**
   * Archive a session
   */
  async archiveSession(sessionId: string, archivedBy: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    if (session.ownerId !== archivedBy) {
      throw new Error("Only owner can archive session");
    }

    session.status = "archived";
    session.updatedAt = now();
    return true;
  }

  private emitEvent(sessionId: string, event: CollaborationEvent): void {
    const events = this.events.get(sessionId) ?? [];
    events.push(event);
    this.events.set(sessionId, events);

    // Also emit to global event bus
    this.eventBus.emit("collaboration.event", { ...event });
  }

  private extractMentions(content: string): string[] {
    const mentions = content.match(/@(\w+)/g);
    return mentions ? mentions.map((m) => m.slice(1)) : [];
  }
}

/**
 * Create a collaboration manager
 */
export function createCollaborationManager(eventBus: EventBus, teamId: string, currentUserId: string): CollaborationManager {
  return new CollaborationManager(eventBus, teamId, currentUserId);
}