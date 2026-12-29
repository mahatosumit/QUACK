/**
 * Integration Hub — Connect QUACK with external services
 *
 * Provides webhooks, API integrations, and event forwarding to external systems.
 */

import { EventBus } from "../events/event-bus.js";
import { createId, now } from "../core/types.js";

export interface Integration {
  id: string;
  name: string;
  type: IntegrationType;
  config: IntegrationConfig;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastTriggeredAt?: string;
  triggerCount: number;
}

export type IntegrationType =
  | "webhook"
  | "github"
  | "gitlab"
  | "slack"
  | "discord"
  | "linear"
  | "jira"
  | "notion"
  | "custom";

export interface IntegrationConfig {
  retryPolicy?: WebhookConfig["retryPolicy"];
  // Webhook config
  url?: string;
  secret?: string;
  events?: string[];

  // GitHub config
  githubToken?: string;
  githubRepo?: string;
  githubOwner?: string;

  // GitLab config
  gitlabToken?: string;
  gitlabProjectId?: string;

  // Slack config
  slackWebhookUrl?: string;
  slackChannel?: string;
  slackBotToken?: string;

  // Discord config
  discordWebhookUrl?: string;

  // Linear config
  linearApiKey?: string;
  linearTeamId?: string;

  // Jira config
  jiraBaseUrl?: string;
  jiraEmail?: string;
  jiraApiToken?: string;
  jiraProjectKey?: string;

  // Notion config
  notionApiKey?: string;
  notionDatabaseId?: string;

  // Custom config
  headers?: Record<string, string>;
  payloadTemplate?: string;
}

export interface WebhookConfig {
  url: string;
  secret?: string;
  events: string[];
  retryPolicy?: {
    maxRetries: number;
    backoffMs: number;
  };
}

export interface IntegrationEvent {
  type: string;
  payload: unknown;
  timestamp: string;
  integrationId: string;
  signature?: string;
}

export class IntegrationHub {
  private integrations = new Map<string, Integration>();
  private eventBus: EventBus;
  private webhookQueue: Array<{ integration: Integration; event: IntegrationEvent }> = [];
  private processing = false;

  constructor(eventBus: EventBus) {
    this.eventBus = eventBus;
    this.setupEventForwarding();
  }

  private setupEventForwarding(): void {
    // Forward QUACK events to integrations
    this.eventBus.onAny((event) => {
      this.forwardEvent(event.type, event.payload);
    });
  }

  /**
   * Register a new integration
   */
  register(integration: Omit<Integration, "id" | "createdAt" | "updatedAt" | "triggerCount" | "lastTriggeredAt">): Integration {
    const fullIntegration: Integration = {
      ...integration,
      id: createId("int"),
      createdAt: now(),
      updatedAt: now(),
      triggerCount: 0,
    };

    this.integrations.set(fullIntegration.id, fullIntegration);
    return fullIntegration;
  }

  /**
   * Register a webhook integration
   */
  registerWebhook(config: WebhookConfig): Integration {
    return this.register({
      name: config.url,
      type: "webhook",
      config: {
        url: config.url,
        secret: config.secret,
        events: config.events,
        retryPolicy: config.retryPolicy,
      },
      enabled: true,
    });
  }

  /**
   * Register GitHub integration
   */
  registerGitHub(config: {
    token: string;
    owner: string;
    repo: string;
    events?: string[];
  }): Integration {
    return this.register({
      name: `GitHub: ${config.owner}/${config.repo}`,
      type: "github",
      config: {
        githubToken: config.token,
        githubOwner: config.owner,
        githubRepo: config.repo,
        events: config.events ?? ["mission.completed", "mission.failed", "approval.requested"],
      },
      enabled: true,
    });
  }

  /**
   * Register Slack integration
   */
  registerSlack(config: {
    webhookUrl?: string;
    botToken?: string;
    channel?: string;
    events?: string[];
  }): Integration {
    return this.register({
      name: `Slack: ${config.channel ?? "default"}`,
      type: "slack",
      config: {
        slackWebhookUrl: config.webhookUrl,
        slackBotToken: config.botToken,
        slackChannel: config.channel,
        events: config.events ?? ["mission.completed", "mission.failed", "approval.requested"],
      },
      enabled: true,
    });
  }

  /**
   * Register Linear integration
   */
  registerLinear(config: {
    apiKey: string;
    teamId: string;
    events?: string[];
  }): Integration {
    return this.register({
      name: `Linear: ${config.teamId}`,
      type: "linear",
      config: {
        linearApiKey: config.apiKey,
        linearTeamId: config.teamId,
        events: config.events ?? ["mission.completed", "mission.failed"],
      },
      enabled: true,
    });
  }

  /**
   * Get an integration by ID
   */
  get(id: string): Integration | undefined {
    return this.integrations.get(id);
  }

  /**
   * List all integrations
   */
  list(): Integration[] {
    return Array.from(this.integrations.values());
  }

  /**
   * Enable/disable an integration
   */
  setEnabled(id: string, enabled: boolean): boolean {
    const integration = this.integrations.get(id);
    if (!integration) return false;
    integration.enabled = enabled;
    integration.updatedAt = now();
    return true;
  }

  /**
   * Delete an integration
   */
  delete(id: string): boolean {
    return this.integrations.delete(id);
  }

  /**
   * Manually trigger an integration
   */
  async trigger(integrationId: string, eventType: string, payload: unknown): Promise<boolean> {
    const integration = this.integrations.get(integrationId);
    if (!integration || !integration.enabled) return false;

    const event: IntegrationEvent = {
      type: eventType,
      payload,
      timestamp: now(),
      integrationId,
    };

    // Add signature if secret configured
    if (integration.config.secret) {
      event.signature = await this.signPayload(JSON.stringify(payload), integration.config.secret);
    }

    return this.deliver(integration, event);
  }

  /**
   * Forward an event to matching integrations
   */
  private async forwardEvent(eventType: string, payload: unknown): Promise<void> {
    for (const integration of this.integrations.values()) {
      if (!integration.enabled) continue;

      const events = integration.config.events ?? [];
      if (events.length > 0 && !events.includes(eventType)) continue;

      const event: IntegrationEvent = {
        type: eventType,
        payload,
        timestamp: now(),
        integrationId: integration.id,
      };

      if (integration.config.secret) {
        event.signature = await this.signPayload(JSON.stringify(payload), integration.config.secret);
      }

      this.queueDelivery(integration, event);
    }
  }

  private queueDelivery(integration: Integration, event: IntegrationEvent): void {
    this.webhookQueue.push({ integration, event });
    this.processQueue();
  }

  private async processQueue(): Promise<void> {
    if (this.processing || this.webhookQueue.length === 0) return;
    this.processing = true;

    while (this.webhookQueue.length > 0) {
      const item = this.webhookQueue.shift()!;
      await this.deliver(item.integration, item.event);
    }

    this.processing = false;
  }

  private async deliver(integration: Integration, event: IntegrationEvent): Promise<boolean> {
    try {
      switch (integration.type) {
        case "webhook":
          return await this.deliverWebhook(integration, event);
        case "github":
          return await this.deliverGitHub(integration, event);
        case "slack":
          return await this.deliverSlack(integration, event);
        case "linear":
          return await this.deliverLinear(integration, event);
        default:
          return await this.deliverGeneric(integration, event);
      }
    } catch (error) {
      console.error(`Integration delivery failed for ${integration.id}:`, error);
      return false;
    } finally {
      integration.triggerCount++;
      integration.lastTriggeredAt = now();
    }
  }

  private async deliverWebhook(integration: Integration, event: IntegrationEvent): Promise<boolean> {
    const url = integration.config.url;
    if (!url) return false;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "QUACK-Integration/1.0",
      "X-QUACK-Event": event.type,
      "X-QUACK-Timestamp": event.timestamp,
      ...integration.config.headers,
    };

    if (event.signature) {
      headers["X-QUACK-Signature"] = event.signature;
    }

    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(event),
    });

    return response.ok;
  }

  private async deliverGitHub(integration: Integration, event: IntegrationEvent): Promise<boolean> {
    // Create a GitHub issue or comment based on event type
    const { githubToken, githubOwner, githubRepo } = integration.config;
    if (!githubToken || !githubOwner || !githubRepo) return false;

    if (event.type === "mission.failed") {
      // Create issue for failed missions
      const payload = event.payload as any;
      const title = `Mission Failed: ${payload.goal ?? payload.missionId}`;
      const body = this.formatGitHubIssue(event);

      const response = await fetch(`https://api.github.com/repos/${githubOwner}/${githubRepo}/issues`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${githubToken}`,
          "Accept": "application/vnd.github.v3+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title, body }),
      });

      return response.ok;
    }

    return true;
  }

  private async deliverSlack(integration: Integration, event: IntegrationEvent): Promise<boolean> {
    const { slackWebhookUrl, slackBotToken, slackChannel } = integration.config;

    if (slackWebhookUrl) {
      // Use webhook
      const text = this.formatSlackMessage(event);
      const response = await fetch(slackWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, channel: slackChannel }),
      });
      return response.ok;
    }

    if (slackBotToken && slackChannel) {
      // Use Bot API
      const text = this.formatSlackMessage(event);
      const response = await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${slackBotToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ channel: slackChannel, text }),
      });
      const data = await response.json();
      return data.ok;
    }

    return false;
  }

  private async deliverLinear(integration: Integration, event: IntegrationEvent): Promise<boolean> {
    const { linearApiKey, linearTeamId } = integration.config;
    if (!linearApiKey || !linearTeamId) return false;

    if (event.type === "mission.completed" || event.type === "mission.failed") {
      const payload = event.payload as any;
      const title = `${event.type === "mission.completed" ? "✅" : "❌"} Mission ${event.type.split(".")[1]}: ${payload.goal ?? payload.missionId}`;
      const description = this.formatLinearDescription(event);

      const response = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: {
          "Authorization": linearApiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: `
            mutation CreateIssue($input: IssueCreateInput!) {
              issueCreate(input: $input) {
                success
                issue { id }
              }
            }
          `,
          variables: {
            input: {
              title,
              description,
              teamId: linearTeamId,
            },
          },
        }),
      });

      const data = await response.json();
      return data.data?.issueCreate?.success === true;
    }

    return true;
  }

  private async deliverGeneric(integration: Integration, event: IntegrationEvent): Promise<boolean> {
    const { url, headers } = integration.config;
    if (!url) return false;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "QUACK-Integration/1.0",
        ...headers,
      },
      body: JSON.stringify(event),
    });

    return response.ok;
  }

  private formatGitHubIssue(event: IntegrationEvent): string {
    const payload = event.payload as any;
    return `## Mission ${event.type.split(".")[1]}

**Mission ID:** ${payload.missionId}
**Goal:** ${payload.goal ?? "N/A"}
**Status:** ${payload.status ?? "unknown"}
**Duration:** ${payload.durationMs ?? "N/A"}ms

${payload.error ? `**Error:** ${payload.error}` : ""}

---
*Generated by QUACK Integration Hub*`;
  }

  private formatSlackMessage(event: IntegrationEvent): string {
    const payload = event.payload as any;
    const emoji = event.type.includes("completed") ? "✅" : event.type.includes("failed") ? "❌" : "ℹ️";
    return `${emoji} *Mission ${event.type.split(".")[1]}*\n` +
      `*Mission:* ${payload.missionId}\n` +
      `*Goal:* ${payload.goal ?? "N/A"}\n` +
      `*Status:* ${payload.status ?? "unknown"}`;
  }

  private formatLinearDescription(event: IntegrationEvent): string {
    const payload = event.payload as any;
    return `**Mission ID:** ${payload.missionId}
**Goal:** ${payload.goal ?? "N/A"}
**Status:** ${payload.status ?? "unknown"}
**Duration:** ${payload.durationMs ?? "N/A"}ms

${payload.error ? `**Error:** ${payload.error}` : ""}

---
*Generated by QUACK Integration Hub*`;
  }

  private async signPayload(payload: string, secret: string): Promise<string> {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
    return Array.from(new Uint8Array(signature))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
}

/**
 * Create an integration hub
 */
export function createIntegrationHub(eventBus: EventBus): IntegrationHub {
  return new IntegrationHub(eventBus);
}