import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { CallToolResultSchema } from "@modelcontextprotocol/core";

import { BCF_SUFFIXES, DEFAULT_VIEWER_PORT, IFC_SUFFIXES } from "./constants.js";
import { createBcfBytes, readBcfTopics, readBcfTopicsFromBytes } from "./bcf.js";
import {
  applyBcfStateWithDesktopViewer,
  clearWithDesktopViewer,
  loadFileWithDesktopViewer,
  openWithDesktopViewer,
} from "./desktop-viewer.js";
import { addDownload, clearDownloads, createDownloadStore, getDownload } from "./downloads.js";
import { createApprovedPythonFiles } from "./approved-python-files.js";
import { resolvePath } from "./paths.js";
import { nowIso, tokenUrlSafe } from "./utils.js";
import { toolResult, toolError, toolResultText, bcfToolResult } from "./tool-results.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const viewerHtmlPath = path.join(moduleDir, "static", "viewer.html");
const pickerHtmlPath = path.join(moduleDir, "static", "python-files.html");
const VIEWER_TITLE = "IFC MCP Viewer";
const VIEWPOINT_TITLE = "IFC MCP Viewpoint";
const MAX_VIEWER_RESULT_BYTES = 64 * 1024;
const FILE_HANDOFF_EXPIRY_MS = 5 * 60_000;
// The viewer SDK caps snapshot files at 256 KiB before base64 encoding.
const MAX_VIEWER_IMAGE_BASE64_BYTES = 4 * Math.ceil((256 * 1024) / 3);

export function createViewerSession({
  files = createApprovedPythonFiles(),
  downloads = createDownloadStore(),
  preferredPort = DEFAULT_VIEWER_PORT,
  useDesktopViewer = false,
} = {}) {
  const { addApprovedPythonFile, clearApprovedPythonFiles, listApprovedPythonFiles,
    removeApprovedPythonFile } = files;
  const { addDownload, clearDownloads, getDownload } = downloads;

  let activeView = null;
  let viewerServer = null;
  let viewerPort = null;
  let viewerToken = null;
  let pythonFileToken = null;
  let viewerStartup = null;
  let viewerShutdown = null;
  let viewerLastSeen = 0;
  let pendingViewerResult = null;
  let disposed = false;

  async function openViewer({ signal } = {}) {
    signal?.throwIfAborted();
    const view = ensureActiveView();
    view.title = VIEWER_TITLE;
    view.updatedAt = nowIso();

    const desktopResult = useDesktopViewer && await openWithDesktopViewer({ view, activeModel: activeModel(view) });
    await ensureViewerServer();
    if (desktopResult) return toolResult({ ...desktopResult, ...pythonFilePicker() });

    const response = viewerResponse(view, {
      addedModel: false,
      activeModel: activeModel(view),
    });
    return toolResult({
      ...response,
      opened_viewer: true,
    });
  }

  async function openPythonFilePicker() {
    await ensureViewerServer();
    return pythonFilePicker();
  }

  async function loadIfcFile({
    filePath,
    signal,
  }) {
    signal?.throwIfAborted();
    const modelSource = resolveIfcModelSource(filePath);

    const view = ensureActiveView();
    view.title = VIEWER_TITLE;
    const { model, added } = addModelToView(view, modelSource);

    view.activeModelId = model.id;
    view.updatedAt = nowIso();

    const desktopResult = useDesktopViewer && await loadFileWithDesktopViewer({ view, model, added });
    if (desktopResult) return toolResult(desktopResult);

    await ensureViewerServer();
    const response = viewerResponse(view, {
      addedModel: added,
      activeModel: model,
    });
    const result = await waitForViewerResult(signal);
    return toolResult({
      ...response,
      ...(result.isError ? { error: toolResultText(result) } : {}),
      loaded_ifc_file: !result.isError,
    }, result.isError);
  }

  async function clearViewer({ signal } = {}) {
    signal?.throwIfAborted();
    const view = ensureActiveView();
    view.title = VIEWER_TITLE;
    view.models = [];
    view.activeModelId = null;
    view.bcfPath = null;
    view.bcfBytes = null;
    view.bcfFilename = null;
    view.bcfMetadata = null;
    view.bcfVersion += 1;
    view.updatedAt = nowIso();

    const desktopResult = useDesktopViewer && await clearWithDesktopViewer({ view });
    if (desktopResult) return toolResult(desktopResult);

    await ensureViewerServer();
    const result = await waitForViewerResult(signal);
    return toolResult({
      ...viewerResponse(view, {
        addedModel: false,
        activeModel: null,
      }),
      ...(result.isError ? { error: toolResultText(result) } : {}),
      cleared_viewer: !result.isError,
    }, result.isError);
  }

  async function setViewerBcfState({
    bcfPath = null,
    selectedGlobalIds = null,
    isolatedGlobalIds = null,
    hiddenGlobalIds = null,
    coloredComponents = null,
    signal,
  }) {
    signal?.throwIfAborted();
    const view = ensureActiveView();
    const targetModel = activeModel(view);
    if (!targetModel) {
      throw new Error("Load an IFC file in the viewer before applying viewer state.");
    }

    const bcfSource = bcfPath ? resolveBcfSource(bcfPath) : null;

    let bcfBytes = null;
    let bcfFilename = null;
    let bcfMetadata = null;
    if (bcfSource) {
      bcfFilename = bcfSource.filename;
      bcfMetadata = bcfSource.bytes
        ? await metadataFromBcfBytes(bcfSource.bytes, bcfSource.path)
        : await metadataFromBcfFile(bcfSource.path);
      bcfBytes = bcfSource.bytes;
    } else {
      const created = await createBcfBytes({
        title: VIEWPOINT_TITLE,
        selectedGlobalIds,
        isolatedGlobalIds,
        hiddenGlobalIds,
        coloredComponents,
        ifcFilename: targetModel.filename,
      });
      bcfBytes = created.bytes;
      bcfMetadata = created.metadata;
      bcfFilename = `ifc-mcp-viewpoint-${view.bcfVersion + 1}.bcfzip`;
    }

    signal?.throwIfAborted();
    view.bcfPath = bcfSource?.bytes ? null : bcfSource?.path || null;
    view.bcfBytes = bcfBytes;
    view.bcfFilename = bcfFilename;
    view.bcfMetadata = bcfMetadata;
    view.bcfVersion += 1;
    view.updatedAt = nowIso();

    const desktopResult = useDesktopViewer && await applyBcfStateWithDesktopViewer({
      view,
      bcfSource,
      bcfBytes,
      bcfFilename: bcfFilename || "viewpoint.bcfzip",
    });
    if (desktopResult) return desktopResult;

    return bcfToolResult(await waitForViewerResult(signal));
  }

  function waitForViewerResult(signal) {
    signal?.throwIfAborted();
    if (viewerShutdown) return Promise.resolve(toolError("IFC viewer is shutting down."));
    if (!pendingViewerResult && Date.now() - viewerLastSeen > 5000) {
      return Promise.resolve(toolError("No browser viewer is connected; application is unconfirmed."));
    }
    pendingViewerResult?.finish(toolError("A newer viewer request superseded this one."));
    return new Promise((resolve) => {
      const cancel = () => pending.finish(toolError(signal.reason ?? "Viewer request cancelled."));
      const pending = { id: tokenUrlSafe(12), finish(result) {
        signal?.removeEventListener("abort", cancel);
        if (pendingViewerResult === pending) pendingViewerResult = null;
        resolve(result);
      } };
      pendingViewerResult = pending;
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  async function createDownloadUrl({ name, bytes, type = "application/octet-stream", sdkPath = null }) {
    await ensureViewerServer();
    if (disposed) throw new Error("IFC session has closed.");
    const download = addDownload({
      name,
      bytes,
      type,
      sdkPath,
    });
    return {
      ...download,
      url: `${viewerOrigin()}${download.download_path}`,
    };
  }

  async function ensureViewerServer() {
    if (disposed) throw new Error("IFC session has closed.");
    if (viewerShutdown) throw new Error("IFC viewer is shutting down.");
    if (viewerServer) {
      return viewerPort;
    }

    if (!viewerStartup) {
      viewerStartup = startHttpServer(preferredPort)
        .catch(error => {
          if (!isAddressInUse(error)) throw error;
          return startHttpServer(0);
        })
        .catch(error => {
          throw new Error(`Could not start local IFC viewer. ${error?.message || error}`, { cause: error });
        })
        .finally(() => { viewerStartup = null; });
    }
    return viewerStartup;
  }

  function stopViewerServer() {
    if (!viewerShutdown) {
      viewerShutdown = (async () => {
        await viewerStartup?.catch(() => {});
        pendingViewerResult?.finish(toolError("IFC viewer stopped."));
        const server = viewerServer;
        try {
          if (server) {
            await new Promise((resolve, reject) => {
              const deadline = setTimeout(() => server.closeAllConnections(), 5000);
              server.close(error => {
                clearTimeout(deadline);
                if (error) reject(error); else resolve();
              });
            });
          }
        } finally {
          viewerServer = null;
          viewerPort = null;
          viewerToken = null;
          pythonFileToken = null;
          clearViewerState();
          await clearApprovedPythonFiles();
        }
      })().finally(() => { viewerShutdown = null; });
    }
    return viewerShutdown;
  }

  async function startHttpServer(port) {
    const token = tokenUrlSafe(32);
    const server = http.createServer(handleViewerRequest);
    const actualPort = await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve(server.address().port);
      });
    });
    server.unref();
    viewerPort = actualPort;
    viewerToken = token;
    pythonFileToken = tokenUrlSafe(32);
    viewerServer = server;
    return actualPort;
  }

  async function handleViewerRequest(request, response) {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const host = request.headers.host;
      if (!viewerPort || (host !== `127.0.0.1:${viewerPort}` && host !== `localhost:${viewerPort}`)) {
        sendJson(response, { error: "Invalid viewer Host." }, 403);
        return;
      }
      const origin = `http://${host}`;
      if (request.headers.origin !== undefined && request.headers.origin !== origin) {
        sendJson(response, { error: "Viewer requests must come from the same origin." }, 403);
        return;
      }
      const url = new URL(request.url, origin);
      if (url.origin !== origin) {
        sendJson(response, { error: "Invalid viewer request origin." }, 403);
        return;
      }
      const parts = url.pathname.split("/").filter(Boolean);
      if (url.pathname === "/python-files" || url.pathname === "/python-files/approved") {
        await handlePythonFileRequest(request, response, url, origin);
        return;
      }
      const stateEndpoint = url.pathname === "/state";
      const modelEndpoint = parts.length === 2 && parts[0] === "models";
      const downloadEndpoint = parts.length === 2 && parts[0] === "downloads";
      const privateEndpoint = stateEndpoint || url.pathname === "/metadata" || url.pathname === "/bcf" || modelEndpoint;
      if (privateEndpoint && !hasViewerToken(request)) {
        sendJson(response, { error: "Viewer authorization is required." }, 403);
        return;
      }
      const statePost = stateEndpoint && request.method === "POST";
      const knownEndpoint = privateEndpoint || url.pathname === "/" || url.pathname === "/health"
        || url.pathname === "/tool-results.js" || downloadEndpoint;
      if (knownEndpoint && request.method !== "GET" && request.method !== "HEAD" && !statePost) {
        response.setHeader("Allow", stateEndpoint ? "GET, HEAD, POST" : "GET, HEAD");
        sendJson(response, { error: "Method not allowed." }, 405);
        return;
      }

      if (url.pathname === "/health") {
        sendJson(response, { ok: true });
        return;
      }

      if (url.pathname === "/") {
        sendBytes(response, await fs.readFile(viewerHtmlPath), {
          contentType: "text/html; charset=utf-8",
        });
        return;
      }

      if (url.pathname === "/tool-results.js") {
        sendBytes(response, await fs.readFile(path.join(moduleDir, "tool-results.js")), {
          contentType: "text/javascript; charset=utf-8",
        });
        return;
      }

      if (url.pathname === "/metadata" || stateEndpoint) {
        if (statePost) {
          if (request.headers.origin === undefined) {
            sendJson(response, { error: "Results must come from this viewer." }, 403);
            return;
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > MAX_VIEWER_RESULT_BYTES + MAX_VIEWER_IMAGE_BASE64_BYTES) {
              sendJson(response, { error: "Result is too large." }, 413);
              return;
            }
            chunks.push(chunk);
          }
          let message;
          try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
            if (size > MAX_VIEWER_RESULT_BYTES) sendJson(response, { error: "Result is too large." }, 413);
            else sendJson(response, { error: "Invalid viewer result." }, 400);
            return;
          }
          if (!message || typeof message !== "object" || Array.isArray(message)) {
            sendJson(response, { error: "Invalid viewer result." }, 400); return;
          }
          if (message.id) {
            if (message.id !== pendingViewerResult?.id || !message.result || typeof message.result !== "object" || Array.isArray(message.result)) {
              sendJson(response, { error: "Stale or invalid viewer result." }, 409); return;
            }
            if (!Array.isArray(message.result.content) || !CallToolResultSchema.safeParse(message.result).success) {
              sendJson(response, { error: "Invalid MCP viewer result." }, 400); return;
            }
            const imageBytes = message.result.content.reduce((total, part) =>
              total + (part.type === "image" ? Buffer.byteLength(part.data) : 0), 0);
            if (imageBytes > MAX_VIEWER_IMAGE_BASE64_BYTES || size - imageBytes > MAX_VIEWER_RESULT_BYTES) {
              sendJson(response, { error: "Result is too large." }, 413);
              return;
            }
            pendingViewerResult.finish(message.result);
          } else if (size > MAX_VIEWER_RESULT_BYTES) {
            sendJson(response, { error: "Result is too large." }, 413);
            return;
          }
          viewerLastSeen = Date.now();
        }
        sendJson(response, { ...viewMetadata(activeView), request_id: pendingViewerResult?.id || null });
        return;
      }

      if (modelEndpoint) {
        const model = activeView?.models.find((item) => item.id === parts[1]);
        if (!model) {
          sendJson(response, { error: "Unknown model." }, 404);
          return;
        }
        sendBytes(response, model.bytes || await fs.readFile(model.path), {
          contentType: model.type || "application/octet-stream",
          filename: model.filename,
        });
        return;
      }

      if (downloadEndpoint) {
        const download = getDownload(parts[1]);
        if (!download) {
          sendJson(response, { error: "Unknown or expired download." }, 404);
          return;
        }
        sendBytes(response, download.bytes, {
          contentType: download.type,
          filename: download.name,
          disposition: "attachment",
        });
        return;
      }

      if (url.pathname === "/bcf") {
        if (!activeView) {
          sendJson(response, { error: "No active view." }, 404);
          return;
        }
        if (activeView.bcfPath) {
          sendBytes(response, await fs.readFile(activeView.bcfPath), {
            contentType: "application/octet-stream",
            filename: activeView.bcfFilename,
          });
          return;
        }
        if (activeView.bcfBytes) {
          sendBytes(response, activeView.bcfBytes, {
            contentType: "application/octet-stream",
            filename: activeView.bcfFilename || "viewpoint.bcfzip",
          });
          return;
        }
        sendJson(response, { error: "The active view has no BCF file." }, 404);
        return;
      }

      sendJson(response, { error: "Not found." }, 404);
    } catch (error) {
      sendJson(response, { error: error?.message || String(error) }, 500);
    }
  }

  function hasViewerToken(request) {
    return hasToken(viewerToken, request.headers["x-ifc-viewer-token"]);
  }

  async function handlePythonFileRequest(request, response, url, origin) {
    if (url.pathname === "/python-files") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        sendJson(response, { error: "Method not allowed." }, 405);
        return;
      }
      response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
      sendBytes(response, await fs.readFile(pickerHtmlPath), { contentType: "text/html; charset=utf-8" });
      return;
    }

    const token = pythonFileToken;
    if (!hasToken(token, request.headers["x-ifc-python-file-token"])) {
      sendJson(response, { error: "Python file authorization is required." }, 403);
      return;
    }
    if (request.method === "GET") {
      sendJson(response, { files: listApprovedPythonFiles() });
      return;
    }
    if (request.headers.origin !== origin) {
      sendJson(response, { error: "File selection must come from the IFC MCP picker." }, 403);
      return;
    }
    if (request.method === "DELETE") {
      sendJson(response, { removed: await removeApprovedPythonFile(url.searchParams.get("id")) });
      return;
    }
    if (request.method !== "POST") {
      sendJson(response, { error: "Method not allowed." }, 405);
      return;
    }
    try {
      const name = decodeURIComponent(request.headers["x-ifc-file-name"] || "");
      const expiresInMs = request.headers["x-ifc-file-handoff"] === "1" ? FILE_HANDOFF_EXPIRY_MS : undefined;
      const file = await addApprovedPythonFile(name, request, Number(request.headers["content-length"]),
        () => pythonFileToken === token && !viewerShutdown && !response.destroyed, expiresInMs);
      sendJson(response, { file }, 201);
    } catch (error) {
      if (!response.destroyed) sendJson(response, { error: error.message }, 400);
    }
  }

  function ensureActiveView() {
    if (!activeView) {
      activeView = {
        id: tokenUrlSafe(8),
        models: [],
        activeModelId: null,
        bcfPath: null,
        bcfBytes: null,
        bcfFilename: null,
        bcfMetadata: null,
        bcfVersion: 0,
        title: VIEWER_TITLE,
        updatedAt: nowIso(),
      };
    }
    return activeView;
  }

  function resolveIfcModelSource(filePath) {
    const downloadSource = resolveGeneratedIfcDownload(filePath);
    if (downloadSource) {
      return downloadSource;
    }

    const modelPath = resolvePath(filePath, {
      suffixes: IFC_SUFFIXES,
      description: "IFC file",
    });

    return {
      source: "file",
      path: modelPath,
      filename: path.basename(modelPath),
      bytes: null,
      type: "application/octet-stream",
    };
  }

  function resolveBcfSource(bcfPath) {
    const downloadSource = resolveGeneratedDownload(bcfPath, {
      suffixes: BCF_SUFFIXES,
      description: "BCF file",
    });
    if (downloadSource) {
      return downloadSource;
    }

    const resolvedPath = resolvePath(bcfPath, {
      suffixes: BCF_SUFFIXES,
      description: "BCF file",
    });
    return {
      source: "file",
      path: resolvedPath,
      filename: path.basename(resolvedPath),
      bytes: null,
      type: "application/octet-stream",
    };
  }

  function resolveGeneratedIfcDownload(filePath) {
    return resolveGeneratedDownload(filePath, {
      suffixes: IFC_SUFFIXES,
      description: "IFC file",
    });
  }

  function resolveGeneratedDownload(filePath, { suffixes, description }) {
    const value = String(filePath || "").trim();
    let url = null;
    try {
      url = new URL(value);
    } catch {
      return null;
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }

    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 2 || parts[0] !== "downloads") {
      throw new Error(`${description} input only supports local paths or generated IFC MCP download URLs.`);
    }
    if (!isCurrentViewerUrl(url)) {
      throw new Error(`${description} input only supports download URLs from this running IFC MCP server.`);
    }

    const download = getDownload(parts[1]);
    if (!download) {
      throw new Error("Generated download is unknown or expired. Run Python again to recreate it.");
    }

    const suffix = path.extname(download.name).toLowerCase();
    if (!suffixes.includes(suffix)) {
      throw new Error(`Generated download is not a supported ${description}: ${download.name}`);
    }

    return {
      source: "download",
      path: `${url.origin}${url.pathname}`,
      filename: download.name,
      bytes: download.bytes,
      type: download.type || "application/octet-stream",
    };
  }

  function isCurrentViewerUrl(url) {
    const hostOk = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    if (!hostOk) {
      return false;
    }
    const port = Number(url.port || "80");
    return Boolean(viewerPort) && port === viewerPort;
  }

  function viewerResponse(view, { addedModel, activeModel }) {
    const url = viewerUrl();
    return {
      url,
      ...pythonFilePicker(),
      active_model_path: activeModel?.path || null,
      active_model_filename: activeModel?.filename || null,
      model_paths: view.models.map((model) => model.path),
      models: view.models.map(publicModel),
      model_count: view.models.length,
      added_model: addedModel,
      has_bcf: Boolean(view.bcfPath || view.bcfBytes),
      bcf_version: view.bcfVersion,
      bcf_topic_guid: topicGuid(view),
      viewer_instruction:
        `Open ${url} in a browser or webview available in your MCP client. Use show IFC file to add models to this viewer, and set BCF view to apply a BCF viewpoint file.`,
      note:
        `Open ${url} to view the IFC model. The same local viewer is reused for added models and view-state changes.`,
    };
  }

  function pythonFilePicker() {
    return { file_picker_url: `${viewerOrigin()}/python-files#${pythonFileToken}`,
      python_files: listApprovedPythonFiles() };
  }

  function viewerOrigin() {
    if (!viewerPort) {
      throw new Error("Viewer server is not started.");
    }
    return `http://127.0.0.1:${viewerPort}`;
  }

  function viewerUrl() {
    return `${viewerOrigin()}/#${viewerToken}`;
  }

  function viewMetadata(view) {
    if (!view) {
      return {
        title: "IFC MCP Viewer",
        models: [],
        model_count: 0,
        has_bcf: false,
        bcf_filename: null,
        bcf_metadata: null,
        bcf_version: 0,
        bcf_topic_guid: null,
        updated_at: null,
      };
    }
    return {
      title: view.title,
      models: view.models.map(publicModel),
      model_count: view.models.length,
      active_model_id: view.activeModelId,
      has_bcf: Boolean(view.bcfPath || view.bcfBytes),
      bcf_filename: view.bcfFilename,
      bcf_metadata: view.bcfMetadata,
      bcf_version: view.bcfVersion,
      bcf_topic_guid: topicGuid(view),
      updated_at: view.updatedAt,
    };
  }

  function clearViewerState() {
    pendingViewerResult?.finish(toolError("Viewer reset."));
    viewerLastSeen = 0;
    activeView = null;
    clearDownloads();
  }

  return { openViewer, openPythonFilePicker, loadIfcFile, clearViewer, setViewerBcfState,
    createDownloadUrl, ensureViewerServer, stopViewerServer, clearViewerState,
    dispose() {
      disposed = true;
      return stopViewerServer();
    } };
}

export const {
  openViewer, openPythonFilePicker, loadIfcFile, clearViewer, setViewerBcfState,
  createDownloadUrl, ensureViewerServer, stopViewerServer, clearViewerState: resetViewerForTests,
} = createViewerSession({
  downloads: { addDownload, clearDownloads, getDownload },
  useDesktopViewer: true,
});

export async function viewerCli(args) {
  const parsed = parseViewerArgs(args);
  if (!parsed.filePath) {
    console.error(
      "Usage: ifc-mcp-viewer <file.ifc> [--bcf file.bcfzip]",
    );
    return 2;
  }
  let result = await openViewer();
  result = await loadIfcFile({
    filePath: parsed.filePath,
  });
  if (parsed.bcfPath) {
    result = await setViewerBcfState({
      bcfPath: parsed.bcfPath,
    });
  }
  console.log(JSON.stringify(result, null, 2));
  return result.isError ? 1 : 0;
}

function hasToken(token, supplied) {
  if (!token || typeof supplied !== "string") return false;
  const expected = Buffer.from(token);
  const received = Buffer.from(supplied);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function addModelToView(view, modelSource) {
  const existing = view.models.find((model) => model.path === modelSource.path);
  if (existing) {
    return { model: existing, added: false };
  }
  const model = {
    id: tokenUrlSafe(8),
    source: modelSource.source,
    path: modelSource.path,
    filename: modelSource.filename,
    bytes: modelSource.bytes,
    type: modelSource.type,
    addedAt: nowIso(),
  };
  view.models.push(model);
  return { model, added: true };
}

function activeModel(view) {
  if (!view) {
    return null;
  }
  return view.models.find((model) => model.id === view.activeModelId) || view.models.at(-1) || null;
}

function publicModel(model) {
  return {
    id: model.id,
    filename: model.filename,
    path: model.path,
    added_at: model.addedAt,
  };
}

async function metadataFromBcfFile(bcfPath) {
  const parsed = await readBcfTopics(bcfPath, { maxTopics: 1 });
  if (!parsed.topics.length) {
    return null;
  }
  const topic = parsed.topics[0];
  return {
    topic_guid: topic.guid,
    title: topic.title,
    viewpoints: topic.viewpoints,
    source_path: bcfPath,
  };
}

async function metadataFromBcfBytes(bytes, sourcePath) {
  const parsed = await readBcfTopicsFromBytes(bytes, {
    bcfPath: sourcePath,
    maxTopics: 1,
  });
  if (!parsed.topics.length) {
    return null;
  }
  const topic = parsed.topics[0];
  return {
    topic_guid: topic.guid,
    title: topic.title,
    viewpoints: topic.viewpoints,
    source_path: sourcePath,
  };
}

function topicGuid(view) {
  if (!view?.bcfMetadata) {
    return null;
  }
  return String(view.bcfMetadata.topic_guid || view.bcfMetadata.guid || "") || null;
}

function sendJson(response, payload, status = 200) {
  const data = Buffer.from(JSON.stringify(payload), "utf8");
  sendBytes(response, data, {
    status,
    contentType: "application/json; charset=utf-8",
  });
}

function sendBytes(response, data, {
  status = 200,
  contentType,
  filename = null,
  disposition = "inline",
}) {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(data),
    ...(filename ? { "Content-Disposition": contentDisposition(disposition, filename) } : {}),
  });
  response.end(data);
}

function contentDisposition(disposition, filename) {
  const safeDisposition = disposition === "attachment" ? "attachment" : "inline";
  const safeName = String(filename || "download").replace(/[\r\n"]/g, "_");
  return `${safeDisposition}; filename="${safeName}"`;
}

function parseViewerArgs(args) {
  const parsed = {
    filePath: null,
    bcfPath: null,
  };
  let current = null;
  for (const arg of args) {
    if (arg === "--bcf") {
      current = "bcfPath";
      continue;
    }
    if (current === "bcfPath") {
      parsed.bcfPath = arg;
      current = null;
    } else if (!parsed.filePath) {
      parsed.filePath = arg;
    }
  }
  return parsed;
}

function isAddressInUse(error) {
  return error?.code === "EADDRINUSE";
}
