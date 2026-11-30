import { createApprovedPythonFiles } from "./approved-python-files.js";
import { createDefaultIfcMcpToolHandlers } from "./default-handlers.js";
import { createLocalPythonRuntime } from "./python-local.js";
import { IFC_MCP_TOOL_NAMES } from "./tool-definitions.js";
import { toolError, toolResult } from "./tool-results.js";
import { tokenUrlSafe } from "./utils.js";
import { createViewerSession } from "./viewer.js";

const SESSION_IDLE_MS = 60 * 60_000;
const PYTHON_IDLE_MS = 5 * 60_000;
const MAX_SESSIONS = 16;

export function createDesktopSessions({ fileHandoffEntry, useDesktopViewer }) {
  const sessions = new Map();
  const cleaning = new Set();
  let closed = false;

  function stop(session) {
    sessions.delete(session.id);
    clearTimeout(session.expiry);
    clearTimeout(session.pythonIdle);
    session.controller.abort(new Error("IFC session has closed."));
    const cleanup = Promise.allSettled([session.runtime.reset(), session.viewer.dispose()])
      .then(results => {
        for (const result of results) if (result.status === "rejected") console.error(result.reason);
      })
      .finally(() => cleaning.delete(cleanup));
    cleaning.add(cleanup);
    return cleanup;
  }

  function createSession() {
    if (sessions.size >= MAX_SESSIONS) {
      const oldestIdle = [...sessions.values()].find(session => session.active === 0);
      if (!oldestIdle) throw new Error("All IFC sessions are busy. Retry when a call finishes.");
      void stop(oldestIdle);
    }
    const id = tokenUrlSafe(32);
    const runtime = createLocalPythonRuntime();
    const approvedFiles = createApprovedPythonFiles(id => runtime.revoke(id));
    const viewer = createViewerSession({ files: approvedFiles, useDesktopViewer });
    const handlers = createDefaultIfcMcpToolHandlers({ fileHandoffEntry, runtime, viewer, approvedFiles });
    return { id, runtime, viewer, handlers, controller: new AbortController(), active: 0 };
  }

  async function call(name, { session_id, ...input }, request) {
    if (closed) return toolError("IFC MCP is shutting down.");
    const session = session_id === undefined ? createSession() : sessions.get(session_id);
    if (!session) return toolError("Unknown or expired IFC session_id. Omit session_id to start a new IFC session.");

    clearTimeout(session.expiry);
    clearTimeout(session.pythonIdle);
    sessions.delete(session.id);
    sessions.set(session.id, session);
    session.active++;
    const controller = new AbortController();
    const { signal } = controller;
    const cancelCall = () => controller.abort(request.signal.reason);
    const cancelSession = () => controller.abort(session.controller.signal.reason);
    request.signal.addEventListener("abort", cancelCall, { once: true });
    session.controller.signal.addEventListener("abort", cancelSession, { once: true });
    if (request.signal.aborted) cancelCall();
    try {
      signal.throwIfAborted();
      const result = toolResult(await session.handlers[name](input, { ...request, signal }));
      return withSessionId(result, session.id);
    } catch (error) {
      return withSessionId(toolError(error), session.id);
    } finally {
      request.signal.removeEventListener("abort", cancelCall);
      session.controller.signal.removeEventListener("abort", cancelSession);
      session.active--;
      if (session.active === 0 && !session.controller.signal.aborted) {
        if (session_id === undefined && signal.aborted) {
          void stop(session);
        } else {
          session.expiry = setTimeout(() => void stop(session), SESSION_IDLE_MS).unref();
          session.pythonIdle = setTimeout(() => {
            void session.runtime.reset()?.catch(error => console.error(error));
          }, PYTHON_IDLE_MS).unref();
        }
      }
    }
  }

  return {
    handlers: Object.fromEntries(IFC_MCP_TOOL_NAMES.map(name =>
      [name, (input, request) => call(name, input, request)])),
    close() {
      closed = true;
      for (const session of sessions.values()) void stop(session);
      return Promise.all(cleaning);
    },
  };
}

function withSessionId(result, id) {
  const { content, structuredContent } = result;
  const data = { ...structuredContent, session_id: id };
  const isJsonResult = content.length === 1 && content[0].type === "text" &&
    content[0].text === JSON.stringify(structuredContent);
  const sessionBlock = { type: "text", text: JSON.stringify(isJsonResult ? data : { session_id: id }) };
  return { ...result, structuredContent: data, content: isJsonResult ? [sessionBlock] : [...content, sessionBlock] };
}
