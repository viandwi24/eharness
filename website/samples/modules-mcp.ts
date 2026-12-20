// Sample modules-mcp: MCP servers as tool sources, with a safe subset of tools, pinning and a risk level.
import { defineHarnessAgent } from 'eharness'
import { clearMcpPins, mcpServerSource, remoteMcpSource } from 'eharness/mcp'

const docs = mcpServerSource({
  name: 'docs',
  transport: { type: 'http', url: 'https://mcp.example.com/mcp' },
  allow: ['search', 'fetch_page'], // server tool names, before the `docs_` prefix
  risk: 'read', // a trusted read-only server: no approval prompt for these tools
  timeoutMs: 10_000,
  refresh: 'turn', // list again before every turn
})

const tracker = remoteMcpSource({
  name: 'tracker',
  url: 'https://tracker.example.com/mcp',
  getAccessToken: async () => process.env.TRACKER_TOKEN ?? '', // read for every request
  deny: ['delete_issue'],
  defer: 'auto', // tool_search when the server exposes more than 20 tools
})

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  mcp: [docs, tracker],
  onWarning: (warning) => {
    // W_MCP_DRIFT: a pinned tool definition changed on the server and was excluded.
    if (warning.code === 'W_MCP_DRIFT') console.warn(warning.message, warning.details)
  },
})

// After the owner reviewed the changed tools, trust the current definitions again.
await clearMcpPins(agent, 'chat-1', 'tracker')
await agent.close()
