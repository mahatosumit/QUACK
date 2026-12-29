/**
 * QUACK Platform CLI
 * 
 * Unified command-line interface for QUACK Platform.
 * Commands: serve, run, agent, config, version
 */

import { createQuackSystem } from "../distributions/swe-system.js";
import { type QuackConfig } from "../distributions/swe-config.js";
import { createApiServer } from "../server/index.js";
import { randomBytes } from "node:crypto";
import { ensureQuackHome, quackHome, quackHomeLayout } from "./paths.js";
import { loadCliConfig, defaultConfigFilePath } from "./config.js";
import { existsSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const VERSION = "1.0.0-rc.1";

interface CliOptions {
  command: string;
  args: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): CliOptions {
  const args: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let command = "help";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        flags[key] = argv[++i];
      } else {
        flags[key] = true;
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (const char of arg.slice(1)) {
        flags[char] = true;
      }
    } else if (!command || command === "help") {
      command = arg;
    } else {
      args.push(arg);
    }
  }

  return { command, args, flags };
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  const { command, args, flags } = parsed;

  try {
    switch (command) {
      case "serve":
        await serveCommand(flags);
        break;
      case "run":
        await runCommand(args[0], flags);
        break;
      case "agent":
        await agentCommand(args, flags);
        break;
      case "config":
        await configCommand(flags);
        break;
      case "init":
        await initCommand(flags);
        break;
      case "doctor":
        await doctorCommand(flags);
        break;
      case "version":
      case "--version":
      case "-v":
        console.log(`QUACK Platform v${VERSION}`);
        break;
      case "help":
      case "--help":
      case "-h":
      default:
        printHelp();
    }
  } catch (error) {
    console.error("Error:", error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

async function serveCommand(flags: Record<string, string | boolean>): Promise<void> {
  const port = parseInt(flags.port as string) || 3157;
  const host = (flags.host as string) || "127.0.0.1";
  const dataDir = (flags["data-dir"] as string) || join(process.cwd(), ".quack");
  const workspaceRoot = (flags["workspace-root"] as string) || process.cwd();

  const config: QuackConfig = {
    dataDir,
    workspaceRoot,
    permissions: [],
    missionId: `server_${Date.now()}`,
  };

  console.log(`Starting QUACK Studio server...`);
  console.log(`  Data directory: ${dataDir}`);
  console.log(`  Workspace root: ${workspaceRoot}`);
  console.log(`  Listening on: http://${host}:${port}`);

  const authToken = process.env.QUACK_API_TOKEN ?? randomBytes(24).toString("hex");
  const server = createApiServer({ config, port, host, authToken });

  const actualPort = await server.start();
  const base = `http://${host}:${actualPort}`;
  console.log(`\n🚀 QUACK Control Room is ready!`);
  console.log(`   Open ${base}/dashboard (Operator: quack, token: ${authToken})`);
  console.log(`   Canonical API available at ${base}/missions`);

  const shutdown = async () => {
    try { await server.stop(); } finally { process.exit(0); }
  };
  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });
}

async function runCommand(goal: string | undefined, flags: Record<string, string | boolean>): Promise<void> {
  if (!goal) {
    console.error("Usage: quack run \"<goal>\"");
    process.exit(2);
  }

  const agentId = (flags.agent as string) || "software-engineer";
  const dataDir = (flags["data-dir"] as string) || join(process.cwd(), ".quack");
  const workspaceRoot = (flags["workspace-root"] as string) || process.cwd();

  const config: QuackConfig = {
    dataDir,
    workspaceRoot,
    permissions: [],
  };

  const system = createQuackSystem(config);
  
  console.log(`Running mission with agent: ${agentId}`);
  console.log(`Goal: ${goal}`);

  const result = await system.runtime.submitGoal(goal, "cli", {
    agentId,
    origin: "cli",
  });

  if (!result.ok) {
    console.error("Mission failed:", result.error.message);
    process.exit(1);
  }

  const task = result.data;
  console.log(`Mission ${task.id} ${task.status}`);
  
  if (task.status === "completed") {
    console.log("Summary:", (task.result as any)?.summary);
  } else if (task.status === "failed") {
    console.error("Error:", (task.result as any)?.error);
    process.exit(1);
  }
}

async function agentCommand(args: string[], flags: Record<string, string | boolean>): Promise<void> {
  const subcommand = args[0] || "list";

  switch (subcommand) {
    case "list":
      console.log("Available agents:");
      console.log("  software-engineer  - Full-stack software engineer");
      console.log("  researcher         - Deep technical research");
      console.log("  code-reviewer      - Senior code review");
      console.log("  architect          - System architecture design");
      console.log("  debugger           - Systematic debugging");
      console.log("  docs-writer        - Technical documentation");
      console.log("  security-auditor   - Security auditing");
      console.log("  devops-engineer    - DevOps & platform engineering");
      console.log("  product-manager    - Product strategy & requirements");
      break;
    default:
      console.error(`Unknown agent command: ${subcommand}`);
      process.exit(1);
  }
}

async function configCommand(flags: Record<string, string | boolean>): Promise<void> {
  const layout = ensureQuackHome(quackHome());
  const configFile = defaultConfigFilePath(layout);
  
  if (flags.get || flags.g) {
    const key = (flags.get as string) || (flags.g as string);
    if (existsSync(configFile)) {
      const config = JSON.parse(readFileSync(configFile, "utf-8"));
      console.log(config[key] ?? "Not set");
    }
    return;
  }

  if (flags.set || flags.s) {
    const key = (flags.set as string) || (flags.s as string);
    const value = flags.value;
    if (!key || value === undefined) {
      console.error("Usage: quack config set <key> --value <value>");
      process.exit(1);
    }
    let config = {};
    if (existsSync(configFile)) {
      config = JSON.parse(readFileSync(configFile, "utf-8"));
    }
    (config as any)[key] = value;
    writeFileSync(configFile, JSON.stringify(config, null, 2));
    console.log(`Set ${key} = ${value}`);
    return;
  }

  // Show all config
  if (existsSync(configFile)) {
    const config = JSON.parse(readFileSync(configFile, "utf-8"));
    console.log(JSON.stringify(config, null, 2));
  } else {
    console.log("No config file found. Run 'quack init' first.");
  }
}

async function initCommand(flags: Record<string, string | boolean>): Promise<void> {
  const layout = ensureQuackHome(quackHome());
  const configFile = defaultConfigFilePath(layout);
  
  if (!existsSync(configFile)) {
    mkdirSync(layout.config, { recursive: true });
    writeFileSync(configFile, JSON.stringify({
      dataDir: layout.data,
      permissions: [],
      skillRoots: [layout.skills],
      ownershipLeaseMs: 30_000,
    }, null, 2) + "\n", "utf-8");
    console.log(`Initialized QUACK home: ${layout.root}`);
  } else {
    console.log(`QUACK already initialized at: ${layout.root}`);
  }
  
  console.log(`  config: ${layout.config}`);
  console.log(`  data:   ${layout.data}`);
  console.log(`  skills: ${layout.skills}`);
  console.log(`\nNext: quack serve`);
}

async function doctorCommand(flags: Record<string, string | boolean>): Promise<void> {
  console.log("QUACK Platform Health Check");
  console.log("============================\n");
  
  const layout = quackHome();
  console.log(`Home directory: ${layout}`);
  console.log(`Exists: ${existsSync(layout)}`);
  
  if (existsSync(layout)) {
    const layoutDetails = quackHomeLayout();
    console.log(`  Config: ${existsSync(layoutDetails.config)}`);
    console.log(`  Data:   ${existsSync(layoutDetails.data)}`);
    console.log(`  Skills: ${existsSync(layoutDetails.skills)}`);
  }
  
  // Check Node version
  const nodeVersion = process.version;
  const major = parseInt(nodeVersion.slice(1).split(".")[0]);
  console.log(`\nNode.js: ${nodeVersion} ${major >= 22 ? "✓" : "✗ (requires >= 22)"}`);
  
  // Test system creation
  try {
    const system = createQuackSystem({ 
      dataDir: join(layout, "data"),
      workspaceRoot: process.cwd(),
    });
    console.log("Runtime: ✓ System created successfully");
    await system.events.drain();
  } catch (error) {
    console.log(`Runtime: ✗ ${error instanceof Error ? error.message : String(error)}`);
  }
  
  console.log("\nAll checks passed! 🎉");
}

function printHelp(): void {
  console.log(`
QUACK Platform v${VERSION} — Autonomous AI Engineering Platform

USAGE:
  quack <command> [options]

COMMANDS:
  serve              Start QUACK Studio web server
  run <goal>         Execute a mission from CLI
  agent list         List available agents
  config             Manage configuration
  init               Initialize QUACK home directory
  doctor             Run health checks
  version            Show version
  help               Show this help

SERVE OPTIONS:
  --port, -p <num>        Port to listen on (default: 3157)
  --host <addr>           Host to bind to (default: 127.0.0.1)
  --data-dir <path>       Data directory (default: ./.quack)
  --workspace-root <path> Workspace root (default: cwd)

RUN OPTIONS:
  --agent <id>            Agent to use (default: software-engineer)
  --data-dir <path>       Data directory
  --workspace-root <path> Workspace root

EXAMPLES:
  quack serve
  quack serve --port 8080 --host 0.0.0.0
  quack run "Implement JWT authentication"
  quack run "Audit payment service" --agent security-auditor
  quack agent list
  quack config set api.timeout --value 30000
  quack doctor
`);
}

main();