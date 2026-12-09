import { createDefaultIfcMcpToolHandlers } from "./default-handlers.js";
import { createIfcSessions } from "./ifc-sessions.js";
import { createLocalPythonRuntime } from "./python-local.js";
import { tokenUrlSafe } from "./utils.js";
import { createViewerSession } from "./viewer.js";

export function createDesktopSessions({ useDesktopViewer, openPythonSandbox }) {
  return createIfcSessions({
    createId: () => tokenUrlSafe(32),
    createSession() {
      const runtime = createLocalPythonRuntime(openPythonSandbox);
      const viewer = createViewerSession({ useDesktopViewer });
      return {
        handlers: createDefaultIfcMcpToolHandlers({ runtime, viewer }),
        resetPython: runtime.reset,
        dispose: viewer.dispose,
      };
    },
  });
}
