import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { createDesktopSessions } from "./desktop-sessions.js";
import { createIfcMcpHostHandlers } from "./host-handlers.js";
import { createIfcMcpToolHost } from "./tool-host.js";
import { configureDesktopViewer } from "./desktop-viewer.js";
import { IFC_MCP_TOOL_DEFINITIONS, publicToolDefinition, withoutIfcSession } from "./tool-definitions.js";

const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

export function createServer(options) {
  return buildServer(options).server;
}

function buildServer({
  desktopViewer = null,
  viewer = null,
  python = null,
  context = {},
  onCall = null,
  // Hosts with their own sandbox, such as the desktop viewer, open it here.
  openPythonSandbox = undefined,
  timeoutMs,
  maxConcurrentCalls,
} = {}) {
  configureDesktopViewer(desktopViewer);

  const sessions = createDesktopSessions({ useDesktopViewer: Boolean(desktopViewer), openPythonSandbox });
  const hostHandlers = createIfcMcpHostHandlers({ viewer, python });
  const toolHost = createIfcMcpToolHost({
    defaultHandlers: sessions.handlers,
    handlers: hostHandlers,
    tools: IFC_MCP_TOOL_DEFINITIONS.map(tool => hostHandlers[tool.name] ? withoutIfcSession(tool) : tool),
    context,
    onCall,
    timeoutMs,
    maxConcurrentCalls,
  });

  const server = new Server({ name, version }, { capabilities: { tools: {} } });
  server.onclose = () => { void sessions.close(); };
  server.setRequestHandler("tools/list", () => ({ tools: toolHost.tools.map(publicToolDefinition) }));
  server.setRequestHandler("tools/call", ({ params }, { mcpReq }) =>
    toolHost.callTool(params.name, params.arguments, { signal: mcpReq.signal }));

  return { server, closeSessions: sessions.close };
}

export async function main(options = {}) {
  const reportError = error => console.error(error);
  const transport = new StdioServerTransport();
  const serverCleanups = [];
  const handle = serveStdio(() => {
    const { server, closeSessions } = buildServer(options);
    serverCleanups.push(closeSessions);
    return server;
  }, { transport, onerror: reportError });
  let shutdown;
  const close = () => {
    if (!shutdown) {
      shutdown = (async () => {
        process.off("SIGINT", onShutdown);
        process.off("SIGTERM", onShutdown);
        try {
          await handle.close();
        } finally {
          await Promise.all(serverCleanups.map(cleanup => cleanup()));
        }
      })();
    }
    return shutdown;
  };
  const onShutdown = () => { void close().catch(reportError); };
  const onTransportClose = transport.onclose;
  transport.onclose = () => { onTransportClose?.(); onShutdown(); };
  process.once("SIGINT", onShutdown);
  process.once("SIGTERM", onShutdown);
  return { close };
}

export {
  IFC_MCP_TOOL_DEFINITIONS,
  IFC_MCP_TOOL_NAMES,
} from "./tool-host.js";
export { createIfcMcpHost } from "./browser.js";
