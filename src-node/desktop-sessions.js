import { createApprovedPythonFiles } from "./approved-python-files.js";
import { createDefaultIfcMcpToolHandlers } from "./default-handlers.js";
import { createIfcSessions } from "./ifc-sessions.js";
import { createLocalPythonRuntime } from "./python-local.js";
import { tokenUrlSafe } from "./utils.js";
import { createViewerSession } from "./viewer.js";

export function createDesktopSessions({ fileHandoffEntry, useDesktopViewer }) {
  return createIfcSessions({
    createId: () => tokenUrlSafe(32),
    createSession() {
      const runtime = createLocalPythonRuntime();
      const approvedFiles = createApprovedPythonFiles(id => runtime.revoke(id));
      const viewer = createViewerSession({ files: approvedFiles, useDesktopViewer });
      return {
        handlers: createDefaultIfcMcpToolHandlers({ fileHandoffEntry, runtime, viewer, approvedFiles }),
        resetPython: runtime.reset,
        dispose: viewer.dispose,
      };
    },
  });
}
