// Sample: tools, a runtime tool source and an MCP server. Shown on "Tools and MCP".
import { tool } from 'ai'
import { defineHarnessAgent, defineToolSource } from 'eharness'
import { mcpServerSource } from 'eharness/mcp'
import { z } from 'zod/v4'

export const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  instructions: [
    'You are the support agent of Acme.',
    // refreshed every turn: sent as a turn reminder, not in the system prompt
    { text: () => `Current time: ${new Date().toISOString()}`, refresh: 'turn', id: 'clock' },
  ],
  tools: [
    {
      get_price: tool({
        description: 'Price of a product',
        inputSchema: z.object({ sku: z.string() }),
        // return an error string for expected failures: the model reads it and corrects itself
        execute: async ({ sku }) => (sku === 'A1' ? '12.00 EUR' : `ERROR: unknown sku ${sku}`),
      }),
    },
    // listed at runtime: per user, per tenant, from a database
    defineToolSource({
      id: 'tenant-actions',
      refresh: 'turn', // default 'session': listed once, at the first turn
      list: async (ctx) => ({
        [`notify_${String(ctx.runtime.tenant)}`]: tool({
          description: 'Notify the tenant team',
          inputSchema: z.object({ text: z.string() }),
          execute: async ({ text }) => `Sent: ${text}`,
        }),
      }),
    }),
  ],
  mcp: [
    mcpServerSource({
      name: 'github', // tools become github_<tool>
      transport: (ctx) => ({
        type: 'http',
        url: 'https://mcp.example.com/github',
        headers: { authorization: `Bearer ${String(ctx.runtime.githubToken)}` },
      }),
      allow: ['search_issues', 'create_issue'],
    }),
  ],
})
