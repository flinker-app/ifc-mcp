import { executeIfcPython } from "./python-runner.js";
import { createIfcMcpToolHandlers } from "./host-handlers.js";

export function createDefaultIfcMcpToolHandlers({ runtime, viewer }) {
  const { clearViewer, loadIfcFile, openViewer, setViewerBcfState, createDownloadUrl } = viewer;
  return createIfcMcpToolHandlers({
    // files are local IFC/IFCZIP paths. The sandbox only receives staged copies.
    "run-python": ({ code, files, signal }) =>
      executeIfcPython({ code, files, runtime, publishDownload: createDownloadUrl, signal }),
    "open-ifc-viewer": openViewer,
    "show-ifc-file": (filePath, { signal }) => loadIfcFile({ filePath, signal }),
    "clear-ifc-viewer": clearViewer,
    "set-bcf-view": (bcfPath, { signal }) => setViewerBcfState({ bcfPath, signal }),
  });
}
