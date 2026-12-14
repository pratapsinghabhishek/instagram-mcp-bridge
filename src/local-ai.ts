/**
 * local-ai.ts — "Local AI / your own agent" connection details for the
 * dashboard and docs: LM Studio, Open WebUI, Ollama routes and generic
 * MCP clients / hand-written agents.
 *
 * Two transports, both already in the bridge:
 *   stdio  — the local AI launches this program itself (default mode).
 *            No port, no secret token: the process boundary is the
 *            security boundary, exactly like Claude Code / Cursor.
 *   HTTP   — `--http` Streamable HTTP at /mcp (default port 8788),
 *            for clients that only speak HTTP (Open WebUI native MCP).
 *            It listens on all interfaces (so Tailscale / Docker can
 *            reach it) and is gated by MCP_SECRET_TOKEN: live mode
 *            refuses to start without one (see src/index.ts).
 *
 * This module only BUILDS copy-paste text. It never receives or returns
 * the MCP_SECRET_TOKEN value — only whether one is set — so the secret
 * cannot leak into the dashboard, a copied config or a log line. The
 * user sets the token themselves in the settings folder's .env and
 * pastes the same value into their local AI; the dashboard shows it
 * masked, with instructions, never the value.
 *
 * Idle-off: a stdio/HTTP bridge exits after IDLE_TIMEOUT_MINUTES
 * (default 5) with no tool calls. A local-model chat can sit idle far
 * longer than that between messages, and some hosts do not relaunch a
 * dead MCP server — so the generated configs set
 * IDLE_TIMEOUT_MINUTES=1440 for the copy the local AI launches. The
 * host app owns that process and stops it when it quits / the server
 * is disabled there.
 */
import type { BridgeCommand } from "./ai-clients.js";

export interface LocalAiOptions {
  bridgeCommand: BridgeCommand;
  /** HTTP port for --http mode (config.httpPort, default 8788). */
  httpPort: number;
  /** Whether MCP_SECRET_TOKEN is set. The value itself is never passed in. */
  secretTokenSet: boolean;
  /** Settings folder (where .env lives) — shown in the setup instructions. */
  settingsFolder: string;
}

export interface LocalAiInfo {
  /** Config for ~/.lmstudio/mcp.json (LM Studio 0.3.17+ native MCP). */
  lmStudioConfig: string;
  lmStudioConfigPath: string;
  /** Generic stdio config for any other MCP client / agent framework. */
  genericConfig: string;
  http: {
    /** Same-machine URL (Open WebUI running natively). */
    url: string;
    /** URL from inside a Docker container (Open WebUI in Docker). */
    dockerUrl: string;
    /** How the client must authenticate; placeholder, never the value. */
    authHeader: string;
    secretTokenSet: boolean;
    /** Masked state for display — never the token value. */
    secretTokenMasked: string;
    /** Command that starts the HTTP bridge (the user runs it; nothing auto-starts). */
    startCommand: string;
    /** .env file the user edits to set MCP_SECRET_TOKEN. */
    envPath: string;
    /** Lines to add to that .env (placeholder token, not a real one). */
    envLines: string;
  };
  /** mcpo stdio→OpenAPI route for Open WebUI (older versions / stdio-only). */
  mcpoCommand: string;
  /** Minimal Python agent example (LangChain MCP adapter + Ollama). */
  pythonExample: string;
  /** Minimal JavaScript MCP client example (official SDK, stdio). */
  jsExample: string;
}

/** Quote one argv word for copy-paste into a terminal (POSIX + Windows). */
function quoteArg(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(word) ? word : `"${word.replace(/"/g, '\\"')}"`;
}

function commandLine(cmd: BridgeCommand, extraArgs: string[] = []): string {
  return [cmd.command, ...(cmd.args ?? []), ...extraArgs].map(quoteArg).join(" ");
}

function stdioEntry(cmd: BridgeCommand, withType: boolean): Record<string, unknown> {
  return {
    ...(withType ? { type: "stdio" } : {}),
    command: cmd.command,
    ...(cmd.args?.length ? { args: cmd.args } : {}),
    // Keep the copy the local AI launches alive between chats; the
    // host app stops it when it quits (see header).
    env: { IDLE_TIMEOUT_MINUTES: "1440" },
  };
}

export function buildLocalAiInfo(opts: LocalAiOptions): LocalAiInfo {
  const cmd = opts.bridgeCommand;
  const port = opts.httpPort;
  const sep = opts.settingsFolder.includes("\\") && !opts.settingsFolder.includes("/") ? "\\" : "/";
  const envPath = `${opts.settingsFolder.replace(/[\\/]+$/, "")}${sep}.env`;

  // Python: the command/args as Python literals (JSON strings are valid
  // Python string literals for the paths we emit).
  const pyArgs = JSON.stringify(cmd.args ?? []);
  const pythonExample = [
    "# pip install langchain-mcp-adapters langchain-ollama langgraph",
    "# Ollama must be running with a tool-calling model pulled,",
    "# e.g. `ollama pull qwen3` (small models may struggle with tools).",
    "import asyncio",
    "from langchain_mcp_adapters.client import MultiServerMCPClient",
    "from langchain_ollama import ChatOllama",
    "from langgraph.prebuilt import create_react_agent",
    "",
    "async def main():",
    "    client = MultiServerMCPClient({",
    '        "instagram-bridge": {',
    `            "command": ${JSON.stringify(cmd.command)},`,
    `            "args": ${pyArgs},`,
    '            "transport": "stdio",',
    '            "env": {"IDLE_TIMEOUT_MINUTES": "1440"},',
    "        }",
    "    })",
    "    tools = await client.get_tools()  # the bridge's 14 tools",
    '    agent = create_react_agent(ChatOllama(model="qwen3"), tools)',
    '    result = await agent.ainvoke({"messages": "List my Instagram posts"})',
    '    print(result["messages"][-1].content)',
    "",
    "asyncio.run(main())",
  ].join("\n");

  const jsExample = [
    "// npm install @modelcontextprotocol/sdk",
    "// Minimal MCP client over stdio — plug listTools() into your own",
    "// model/agent loop (Ollama, LM Studio, or any LLM you run).",
    'import { Client } from "@modelcontextprotocol/sdk/client/index.js";',
    'import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";',
    "",
    "const transport = new StdioClientTransport({",
    `  command: ${JSON.stringify(cmd.command)},`,
    `  args: ${JSON.stringify(cmd.args ?? [])},`,
    '  env: { IDLE_TIMEOUT_MINUTES: "1440" }, // SDK merges in the default env',
    "});",
    'const client = new Client({ name: "my-agent", version: "1.0.0" });',
    "await client.connect(transport);",
    "",
    "const { tools } = await client.listTools();",
    'console.log(tools.map((t) => t.name)); // the bridge\'s 14 tools',
    "",
    "const posts = await client.callTool({",
    '  name: "list_posts",',
    "  arguments: { limit: 5 },",
    "});",
    "console.log(posts);",
    "await client.close();",
  ].join("\n");

  return {
    lmStudioConfig: JSON.stringify(
      { mcpServers: { "instagram-bridge": stdioEntry(cmd, false) } },
      null,
      2,
    ),
    lmStudioConfigPath: "~/.lmstudio/mcp.json",
    genericConfig: JSON.stringify(
      { mcpServers: { "instagram-bridge": stdioEntry(cmd, true) } },
      null,
      2,
    ),
    http: {
      url: `http://127.0.0.1:${port}/mcp`,
      dockerUrl: `http://host.docker.internal:${port}/mcp`,
      authHeader: "Authorization: Bearer <your MCP_SECRET_TOKEN>",
      secretTokenSet: opts.secretTokenSet,
      secretTokenMasked: opts.secretTokenSet
        ? "•••••••• (set — the value is never shown here)"
        : "not set yet",
      startCommand: commandLine(cmd, ["--http"]),
      envPath,
      envLines: [
        "# Add these two lines, replacing the token with your own long",
        "# random value (generate one, e.g.: openssl rand -hex 32).",
        "# Paste that same value into your local AI as the Bearer token.",
        "MCP_SECRET_TOKEN=<your-long-random-token>",
        "# Keep HTTP mode alive between chats (default idle-off is 5 min):",
        "IDLE_TIMEOUT_MINUTES=1440",
      ].join("\n"),
    },
    mcpoCommand:
      `uvx mcpo --port 8000 --api-key <choose-an-api-key> -- ${commandLine(cmd)}`,
    pythonExample,
    jsExample,
  };
}
