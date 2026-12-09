import { createIfcMcpHostHandlers } from "./host-handlers.js";
import { IFC_MCP_TOOL_DEFINITIONS, IFC_MCP_TOOL_NAMES, publicToolDefinition, withoutIfcSession } from "./tool-definitions.js";
import { createIfcMcpToolHost } from "./tool-host.js";
import { createIfcMcpBrowserRuntime } from "./browser-runtime.js";
import { createIfcSessions } from "./ifc-sessions.js";

export function createIfcMcpHost({
  viewer = null,
  python = null,
  files = null,
  loadPython,
  context = {},
  onCall = null,
  timeoutMs,
  maxConcurrentCalls,
} = {}) {
  // With local files, viewer callbacks receive resolved bytes through the runtime.
  const handlers = createIfcMcpHostHandlers({ viewer: files ? null : viewer, python });
  const sessions = files && createIfcSessions({
    createId: createBrowserSessionId,
    toolNames: IFC_MCP_TOOL_NAMES.filter(name => !handlers[name] &&
      (name === "run-python" || (viewer && name === "open-ifc-viewer") || typeof viewer?.[name] === "function")),
    createSession(id) {
      const sessionFiles = typeof files === "function" ? files(id) : files;
      if (typeof sessionFiles?.get !== "function" || typeof sessionFiles?.keys !== "function") {
        throw new TypeError("Browser IFC sessions require a file map.");
      }
      const runtime = createIfcMcpBrowserRuntime({ id, files: sessionFiles, viewer, loadPython });
      return { ...runtime, dispose: runtime.clearFiles };
    },
  });
  const toolHost = createIfcMcpToolHost({
    defaultHandlers: sessions?.handlers,
    handlers,
    tools: IFC_MCP_TOOL_DEFINITIONS.map(tool => sessions?.handlers[tool.name] ? tool : withoutIfcSession(tool)),
    context,
    onCall,
    timeoutMs,
    maxConcurrentCalls,
  });

  function sessionFor(id) {
    const [session, other] = sessions.select(id);
    if (other) throw new Error("Pass ifc_session_id when the browser host has more than one IFC session.");
    return session;
  }

  return {
    ...(sessions ? {
      getGeneratedFiles: id => sessionFor(id)?.getGeneratedFiles() ?? [],
      clearFiles: id => sessionFor(id)?.clearFiles(),
      closeSession: sessions.closeSession,
      ...(!loadPython ? {
        resetPythonSession: id => sessionFor(id)?.resetPython(),
      } : {}),
    } : {}),
    tools: toolHost.tools.map(publicToolDefinition),

    async handleToolCall(toolCall, options) {
      const name = toolCall?.name;
      const input = toolCall?.input ?? toolCall?.arguments ?? {};
      return toolHost.callTool(name, input, options);
    },
  };
}

function createBrowserSessionId() {
  if (!globalThis.crypto?.getRandomValues) throw new Error("Browser IFC sessions require Web Crypto.");
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export {
  IFC_MCP_TOOL_DEFINITIONS,
  IFC_MCP_TOOL_NAMES,
  getIfcMcpToolDefinition,
} from "./tool-definitions.js";
export { toolResult, toolError, toolResultText, bcfToolResult, bcfViewResult } from "./tool-results.js";
