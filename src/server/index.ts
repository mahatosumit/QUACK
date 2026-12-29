/**
 * QUACK HTTP API entrypoint — canonical server adapter.
 *
 * The legacy `QuackApiServer` (a second HTTP/WebSocket server over the same
 * QUACK system) has been retired. All HTTP/UI/API traffic is served by the
 * single canonical `QuackHttpServer` in `./control-room.ts`: loopback-only,
 * authenticated, CSRF-protected, SSE event stream, embedded Control Room.
 *
 * `createApiServer` remains as a thin compatibility factory for existing
 * imports (platform CLI, tests, package exports). It does not own a runtime,
 * mission lifecycle, persistence, or a second HTTP implementation.
 */
import { QuackHttpServer, type ApiMissionRecord } from "./control-room.js";
import type { QuackConfig } from "../distributions/swe-config.js";
import type { QuackSystem } from "../distributions/swe-system.js";

export { QuackHttpServer, type ApiMissionRecord };

export interface ApiServerOptions {
  /** Legacy option name: system configuration overrides. */
  config?: QuackConfig;
  /** Canonical option name for the same configuration. */
  systemConfig?: Partial<QuackConfig>;
  /** Optional pre-built system (canonical). */
  system?: QuackSystem;
  /** Bearer token. Defaults to QUACK_API_TOKEN; required like before. */
  authToken?: string;
  /** Ignored legacy static-dir option; Control Room assets are embedded. */
  staticDir?: string;
  port?: number;
  host?: string;
}

export function createApiServer(options: ApiServerOptions = {}): QuackHttpServer {
  const authToken = options.authToken ?? process.env.QUACK_API_TOKEN;
  if (!authToken) {
    throw new Error("Set QUACK_API_TOKEN before starting the local API. Sign in as quack with that token.");
  }
  return new QuackHttpServer({
    system: options.system,
    systemConfig: options.system ? undefined : (options.systemConfig ?? options.config),
    port: options.port,
    host: options.host,
    authToken,
  });
}
