import { executeIfcPython } from "./python-runner.js";
import { createIfcMcpToolHandlers } from "./host-handlers.js";
import { describePythonFileHandoff } from "./python-file-handoff.js";
import { toolResult } from "./tool-results.js";

export function createDefaultIfcMcpToolHandlers({ fileHandoffEntry, runtime, viewer, approvedFiles }) {
  const { consumePythonFileHandoffs, getApprovedPythonFile } = approvedFiles;
  const { clearViewer, loadIfcFile, openViewer, openPythonFilePicker, setViewerBcfState, createDownloadUrl } = viewer;
  return createIfcMcpToolHandlers({
    "run-python": async ({ code, files, signal }) => {
      const attachments = files.map(getApprovedPythonFile);
      if (attachments.some(file => !file)) {
        const { file_picker_url } = await openPythonFilePicker();
        const missing = files.flatMap((file, index) => attachments[index] ? [] : [{ file, index }]);
        const file_handoff = fileHandoffEntry && missing.every(({ file }) => !file.startsWith("ifc-file:"))
          ? describePythonFileHandoff(fileHandoffEntry, file_picker_url, missing)
          : undefined;
        let message = "Select the IFC files at file_picker_url, then pass their tool_path IDs in files with this ifc_session_id.";
        if (file_handoff) {
          message = "Run the file handoff in your local terminal under its current permissions. Use the command and args, or the shell command for your terminal. Do not request broader permissions for the handoff. Retry run-python with this ifc_session_id and the returned single-use tool_path IDs, replacing the entries at file_indices in order. If the handoff is unavailable, offer file_picker_url as an optional fallback.";
        } else if (fileHandoffEntry) {
          message = "A file ID is unavailable in this session, expired, or was already used. Use the ifc_session_id that issued it, pass the original local paths for a new handoff, or select the files at file_picker_url.";
        }
        return toolResult({ ok: false, message, file_handoff, file_picker_url });
      }
      signal?.throwIfAborted();
      const releaseHandoffs = consumePythonFileHandoffs(attachments);
      try {
        return await executeIfcPython({ code, attachments, runtime, publishDownload: createDownloadUrl, signal });
      } finally {
        await releaseHandoffs();
      }
    },
    "open-ifc-viewer": openViewer,
    "show-ifc-file": (filePath, { signal }) => loadIfcFile({ filePath, signal }),
    "clear-ifc-viewer": clearViewer,
    "set-bcf-view": (bcfPath, { signal }) => setViewerBcfState({ bcfPath, signal }),
  });
}
