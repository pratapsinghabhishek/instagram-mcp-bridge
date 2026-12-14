# Local AI / your own agent

Run a model on your own computer — LM Studio, Open WebUI, Ollama, or an
agent you wrote yourself — and give it the same 14 Instagram bridge
tools every other AI gets (`post_reel`, `list_posts`, `bridge_status`,
`transfer_access`, …). The master power switch and your approval mode
(ask / draft / auto, dashboard section 3) apply exactly as they do to
Claude Code or a web AI. Nothing about local AI bypasses them.

**Easiest path:** open the bridge app → **Connect your AI → Local AI /
your own agent**. Every config below is generated there with the real
path to this install of the bridge, with copy buttons. The examples in
this file use `/path/to/instagram-bridge-core` as a placeholder — in the
desktop app that is the sidecar inside the install folder
(`…\Instagram Bridge\instagram-bridge-core.exe` on Windows,
`Instagram Bridge.app/Contents/MacOS/instagram-bridge-core` on macOS);
developers running from source use `"command": "node"` with
`"args": ["/path/to/instagram-mcp-bridge/dist/index.js"]`.

**One requirement for every route:** your local model must support
**tool calling**. Very small models often struggle with multi-step
posting (pick file → approve → publish). Test with a read first —
"list my Instagram posts" — before trusting a model to post.

There are two transports:

- **stdio** — the local AI launches the bridge itself. No port, no
  secret token: only programs on your computer that you configured can
  start it. This is the LM Studio / generic-config route.
- **Streamable HTTP** (`--http`, `http://127.0.0.1:8788/mcp`) — for
  clients that only speak HTTP, mainly Open WebUI. Gated by a secret
  token you set yourself (below).

The bridge exits after `IDLE_TIMEOUT_MINUTES` (default 5) with no tool
calls. A local-model chat can sit idle far longer than that, and some
hosts do not relaunch a dead MCP server — so every config below sets
`IDLE_TIMEOUT_MINUTES=1440` (24 hours) for the copy your local AI
launches or connects to. The host app owns that process and stops it
when it quits.

## LM Studio (native MCP, 0.3.17+)

LM Studio 0.3.17 or newer speaks MCP natively. Copy this into
`~/.lmstudio/mcp.json` — if that file already lists other servers,
merge the `instagram-bridge` entry into it instead of replacing the
file:

```json
{
  "mcpServers": {
    "instagram-bridge": {
      "command": "/path/to/instagram-bridge-core",
      "env": { "IDLE_TIMEOUT_MINUTES": "1440" }
    }
  }
}
```

Then restart LM Studio (or toggle the server on in its MCP settings)
and load a tool-calling model. The dashboard's **Copy LM Studio
config** button gives you this block with the real path filled in.

## Open WebUI (native MCP, 0.6.31+)

Open WebUI 0.6.31 or newer connects to MCP servers natively over
Streamable HTTP. Three steps:

1. **Set a secret token.** In the `.env` file inside your bridge
   settings folder (Windows: `%APPDATA%\InstagramPostingBridge\.env`;
   macOS: `~/Library/Application Support/InstagramPostingBridge/.env`;
   Linux: `~/.config/instagram-posting-bridge/.env` — create the file
   if it does not exist), add:

   ```ini
   MCP_SECRET_TOKEN=<your-long-random-token>
   IDLE_TIMEOUT_MINUTES=1440
   ```

   Replace the placeholder with your own long random value (for
   example `openssl rand -hex 32`). The dashboard shows whether a
   token is set, masked — it never displays the value. Restart the
   bridge after editing `.env`.

2. **Start the bridge in HTTP mode** and keep it running while Open
   WebUI posts:

   ```bash
   /path/to/instagram-bridge-core --http
   # developers: node dist/index.js --http
   ```

   Live mode refuses to start without `MCP_SECRET_TOKEN` — that is
   deliberate, so an unprotected port can never post to your account.

3. **Connect Open WebUI:** Settings → Integrations → External Tool
   Servers → add an MCP (Streamable HTTP) server with:

   - URL: `http://127.0.0.1:8788/mcp`
   - Authentication: Bearer, token = your `MCP_SECRET_TOKEN` value

   **Open WebUI in Docker?** Use `http://host.docker.internal:8788/mcp`
   instead — `127.0.0.1` inside a container is the container itself,
   not your computer.

**Keep HTTP mode private.** It listens on all network interfaces so
Docker and Tailscale can reach it, and the secret token is the gate.
Never port-forward port 8788 or expose it to the public internet —
same computer, your LAN firewall, or Tailscale only.

### Older Open WebUI: the mcpo route

Older Open WebUI versions (or if you prefer stdio) can use
[mcpo](https://github.com/open-webui/mcpo), which proxies a stdio MCP
server as an OpenAPI tool server:

```bash
uvx mcpo --port 8000 --api-key <choose-an-api-key> -- /path/to/instagram-bridge-core
```

Then add `http://127.0.0.1:8000` as an OpenAPI tool server in Open
WebUI with that API key. The mcpo API key is separate from
`MCP_SECRET_TOKEN`; stdio itself needs no token. Keep mcpo running
while Open WebUI posts, and do not expose port 8000 publicly either.

## Ollama (honest note)

**Ollama itself is not an MCP host.** It runs models, but it cannot
connect to MCP servers on its own — there is no Ollama setting that
adds this bridge directly. Use Ollama through a host that speaks MCP:

- **Open WebUI** with Ollama as its model backend (above) — the
  simplest route;
- **goose** (Block's open-source agent), which is an MCP host and can
  use Ollama models — add the bridge with the generic stdio config
  below;
- **your own agent code** calling Ollama (Python example below).

Pick a tool-calling model either way.

## Generic stdio config (any other MCP client)

Any MCP client that takes an `mcpServers` block can use this — the
dashboard's **Copy generic config** button fills in the real path:

```json
{
  "mcpServers": {
    "instagram-bridge": {
      "type": "stdio",
      "command": "/path/to/instagram-bridge-core",
      "env": { "IDLE_TIMEOUT_MINUTES": "1440" }
    }
  }
}
```

Some clients use a different root key (for example VS Code's user
`mcp.json` uses `servers`) — the entry itself stays the same. No
secret goes into any of these configs; your Instagram token stays in
the bridge's OS credential store.

## Your own agent — minimal examples

Posting tools take a real file path on this computer (or a public
https URL), so tell your agent where the video or image actually is.
In ask/draft approval mode it must show you the exact post and wait
for your approval, like every other AI: the draft carries an
`approval_id`, the exact media bytes are snapshotted + SHA-256
hashed, and the approved re-call must repeat the same arguments with
that `approval_id`. Auto-approve is per-AI with a daily cap
(dashboard → Approval mode → Auto-approve limits; LM Studio / Open
WebUI / goose are tickable clients) and every posting decision is
audit-logged locally. Local routes never use the web relay, so
captions/media stay on this computer.

### Python (LangChain MCP adapter + Ollama)

```python
# pip install langchain-mcp-adapters langchain-ollama langgraph
# Ollama must be running with a tool-calling model pulled,
# e.g. `ollama pull qwen3` (small models may struggle with tools).
import asyncio
from langchain_mcp_adapters.client import MultiServerMCPClient
from langchain_ollama import ChatOllama
from langgraph.prebuilt import create_react_agent

async def main():
    client = MultiServerMCPClient({
        "instagram-bridge": {
            "command": "/path/to/instagram-bridge-core",
            "args": [],
            "transport": "stdio",
            "env": {"IDLE_TIMEOUT_MINUTES": "1440"},
        }
    })
    tools = await client.get_tools()  # the bridge's 14 tools
    agent = create_react_agent(ChatOllama(model="qwen3"), tools)
    result = await agent.ainvoke({"messages": "List my Instagram posts"})
    print(result["messages"][-1].content)

asyncio.run(main())
```

### JavaScript (official MCP SDK, stdio)

```js
// npm install @modelcontextprotocol/sdk
// Minimal MCP client over stdio — plug listTools() into your own
// model/agent loop (Ollama, LM Studio, or any LLM you run).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "/path/to/instagram-bridge-core",
  args: [],
  env: { IDLE_TIMEOUT_MINUTES: "1440" }, // SDK merges in the default env
});
const client = new Client({ name: "my-agent", version: "1.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(tools.map((t) => t.name)); // the bridge's 14 tools

const posts = await client.callTool({
  name: "list_posts",
  arguments: { limit: 5 },
});
console.log(posts);
await client.close();
```

The dashboard generates both examples with this install's real command
and arguments, ready to copy.
