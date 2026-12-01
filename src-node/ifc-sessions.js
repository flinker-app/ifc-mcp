import { IFC_MCP_TOOL_NAMES } from "./tool-definitions.js";
import { toolError, toolResult } from "./tool-results.js";

const SESSION_IDLE_MS = 60 * 60_000;
const PYTHON_IDLE_MS = 5 * 60_000;
const MAX_SESSIONS = 16;

export function createIfcSessions({ createId, createSession, toolNames = IFC_MCP_TOOL_NAMES }) {
  const sessions = new Map();
  const cleaning = new Set();
  let closed = false;

  function stop(session) {
    sessions.delete(session.id);
    clearTimeout(session.expiry);
    clearTimeout(session.pythonIdle);
    session.controller.abort(new Error("IFC session has closed."));
    const cleanup = Promise.allSettled([
      Promise.resolve().then(() => session.resetPython?.()),
      Promise.resolve().then(() => session.dispose?.()),
    ]).then(results => {
      for (const result of results) if (result.status === "rejected") console.error(result.reason);
    }).finally(() => cleaning.delete(cleanup));
    cleaning.add(cleanup);
    return cleanup;
  }

  function start() {
    if (sessions.size >= MAX_SESSIONS) {
      const oldestIdle = [...sessions.values()].find(session => session.active === 0);
      if (!oldestIdle) throw new Error("All IFC sessions are busy. Retry when a call finishes.");
      void stop(oldestIdle);
    }
    const id = createId();
    return { ...createSession(id), id, controller: new AbortController(), active: 0 };
  }

  async function call(name, { ifc_session_id, ...input }, request) {
    if (closed) return toolError("IFC MCP is shutting down.");
    const session = ifc_session_id === undefined ? start() : sessions.get(ifc_session_id);
    if (!session) return toolError("Unknown or expired ifc_session_id. Omit it to start a new IFC session.");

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
      const result = toolResult(await session.handlers[name](input, { ...request, ifc_session_id: session.id, signal }));
      return withIfcSessionId(result, session.id);
    } catch (error) {
      return withIfcSessionId(toolError(error), session.id);
    } finally {
      request.signal.removeEventListener("abort", cancelCall);
      session.controller.signal.removeEventListener("abort", cancelSession);
      session.active--;
      if (session.active === 0 && !session.controller.signal.aborted) {
        if (ifc_session_id === undefined && signal.aborted) {
          void stop(session);
        } else {
          session.expiry = setTimeout(() => void stop(session), SESSION_IDLE_MS);
          session.expiry.unref?.();
          session.pythonIdle = setTimeout(() => {
            void Promise.resolve().then(() => session.resetPython?.()).catch(error => console.error(error));
          }, PYTHON_IDLE_MS);
          session.pythonIdle.unref?.();
        }
      }
    }
  }

  return {
    handlers: Object.fromEntries(toolNames.map(name => [name, (input, request) => call(name, input, request)])),
    select(id) {
      if (id === undefined) return Array.from(sessions.values());
      const session = sessions.get(id);
      return session ? [session] : [];
    },
    closeSession(id) {
      const session = sessions.get(id);
      if (session) return stop(session);
    },
    close() {
      closed = true;
      for (const session of sessions.values()) void stop(session);
      return Promise.all(cleaning);
    },
  };
}

function withIfcSessionId(result, id) {
  const { content, structuredContent } = result;
  const data = { ...structuredContent, ifc_session_id: id };
  const isJsonResult = content.length === 1 && content[0].type === "text" &&
    content[0].text === JSON.stringify(structuredContent);
  const sessionBlock = { type: "text", text: JSON.stringify(isJsonResult ? data : { ifc_session_id: id }) };
  return { ...result, structuredContent: data, content: isJsonResult ? [sessionBlock] : [...content, sessionBlock] };
}
