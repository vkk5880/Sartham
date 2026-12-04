import { mcpPlugin } from '@payloadcms/plugin-mcp';
import type { MCPPluginConfig } from '@payloadcms/plugin-mcp';
import type { Plugin } from 'payload';

/**
 * Collections exposed through MCP API keys. Users, Jobs, AuditLogs, PendingApprovals and AISettings
 * (provider secrets) are deliberately absent. Delete is disabled everywhere.
 */
export const MCP_PLUGIN_OPTIONS = {
  collections: {
    pages: { description: 'Site pages', enabled: { create: true, delete: false, find: true, update: true } },
    posts: { description: 'Blog posts', enabled: { create: true, delete: false, find: true, update: true } },
    custom_entries: {
      description: 'Custom schema entries',
      enabled: { create: true, delete: false, find: true, update: true },
    },
  },
} as unknown as MCPPluginConfig;

/** Returns the configured `@payloadcms/plugin-mcp` plugin so the `payload-mcp-api-keys` collection exists. */
export function createMcpPlugin(options: MCPPluginConfig = MCP_PLUGIN_OPTIONS): Plugin {
  return mcpPlugin(options);
}
