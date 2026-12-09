import { bcfToolResult, bcfViewResult, toolError } from "./tool-results.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { MAX_VIEWER_IMAGE_BASE64_BYTES, MAX_VIEWER_RESULT_BYTES } from "./constants.js";
import { tokenUrlSafe } from "./utils.js";

// Opening the app and importing a large model can take a while.
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

let configuredDesktopViewer = null;

export function configureDesktopViewer(config = null) {
  if (!config) {
    configuredDesktopViewer = null;
    return;
  }

  const exePath = cleanString(config.exePath);
  if (!exePath) {
    throw new Error("Desktop viewer config requires exePath.");
  }
  const clearArg = cleanString(config.clearArg);
  if (!clearArg) {
    throw new Error("Desktop viewer config requires clearArg.");
  }

  configuredDesktopViewer = {
    exePath,
    argsPrefix: normalizeStringArray(config.argsPrefix),
    clearArg,
    spawnEnv: normalizeEnvObject(config.spawnEnv),
    // A viewer that answers requests names the argument that carries the request file.
    requestArg: cleanString(config.requestArg),
    requestTimeoutMs: config.requestTimeoutMs > 0 ? config.requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS,
  };
}

export function isDesktopViewerMode() {
  return Boolean(configuredDesktopViewer);
}

export async function launchDesktopViewer({
  filePaths = [],
  clearViewer = false,
  requestPath = null,
} = {}) {
  const config = desktopViewerConfig();
  const args = [...config.argsPrefix];
  if (clearViewer) {
    args.push(config.clearArg);
  }
  if (requestPath) {
    args.push(`${config.requestArg}=${requestPath}`);
  }
  args.push(...filePaths);

  const child = spawn(config.exePath, args, {
    detached: true,
    env: config.spawnEnv,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();

  return {
    exe_path: config.exePath,
    args,
    pid: child.pid || null,
    request_path: null,
  };
}

export async function materializeDesktopViewerFile({ filename, path: sourcePath, bytes }) {
  if (!bytes) {
    return sourcePath;
  }

  const root = await desktopViewerFolder();
  const name = safeLeaf(filename || sourcePath, "workflow-file");
  const target = path.join(root, `${Date.now()}-${tokenUrlSafe(6)}-${name}`);
  await fs.writeFile(target, Buffer.from(bytes));
  return target;
}

export async function openWithDesktopViewer({ view, activeModel }) {
  if (!isDesktopViewerMode()) {
    return null;
  }
  const launch = await launchDesktopViewer();
  return {
    ...desktopViewerResponse(view, {
      addedModel: false,
      activeModel,
      launch,
    }),
    opened_viewer: true,
  };
}

export async function loadFileWithDesktopViewer({ view, model, added }) {
  if (!isDesktopViewerMode()) {
    return null;
  }
  const desktopPath = await materializeDesktopViewerFile(model);
  model.desktopPath = desktopPath;
  const launch = await launchDesktopViewer({
    filePaths: [desktopPath],
  });
  return {
    ...desktopViewerResponse(view, {
      addedModel: added,
      activeModel: model,
      launch,
      desktopFilePaths: [desktopPath],
    }),
    loaded_ifc_file: true,
  };
}

export async function clearWithDesktopViewer({ view }) {
  if (!isDesktopViewerMode()) {
    return null;
  }
  const launch = await launchDesktopViewer({
    clearViewer: true,
  });
  return {
    ...desktopViewerResponse(view, {
      addedModel: false,
      activeModel: null,
      launch,
    }),
    cleared_viewer: true,
  };
}

export async function applyBcfStateWithDesktopViewer({
  view,
  bcfSource = null,
  bcfBytes = null,
  bcfFilename = "viewpoint.bcfzip",
  signal,
}) {
  if (!isDesktopViewerMode()) {
    return null;
  }
  const desktopModelPaths = await materializeDesktopModelPaths(view);
  const desktopBcfPath = await materializeDesktopViewerFile({
    path: bcfSource?.path || null,
    filename: bcfFilename,
    bytes: bcfBytes,
  });
  const desktopFilePaths = [...desktopModelPaths, desktopBcfPath].filter(Boolean);
  if (!desktopViewerConfig().requestArg) {
    await launchDesktopViewer({ filePaths: desktopFilePaths });
    return bcfToolResult();
  }
  return bcfToolResult(await askDesktopViewer({
    filePaths: desktopFilePaths,
    request: { bcf_topic_guid: topicGuid(view) },
    signal,
  }));
}

// The viewer app applies the files and writes its answer next to the request file.
// Both stay in this server's own temporary folder, which is the only place the app accepts.
async function askDesktopViewer({ filePaths, request, signal }) {
  const { requestTimeoutMs } = desktopViewerConfig();
  const name = path.join(await desktopViewerFolder(), `${Date.now()}-${tokenUrlSafe(12)}`);
  const requestPath = `${name}.request.json`;
  const resultPath = `${name}.result.json`;
  await fs.writeFile(requestPath, JSON.stringify(request), { flag: "wx" });
  try {
    await launchDesktopViewer({ filePaths, requestPath });
    const deadline = Date.now() + requestTimeoutMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const size = await fs.stat(resultPath).then((stat) => stat.size, (error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (size !== undefined) {
        if (size > MAX_VIEWER_RESULT_BYTES + MAX_VIEWER_IMAGE_BASE64_BYTES) return toolError("The viewer's answer is too large.");
        return desktopBcfAnswer(await fs.readFile(resultPath, "utf8"));
      }
      // Report the caller's own reason for stopping, not the timer's.
      await delay(100, undefined, { signal }).catch(() => signal.throwIfAborted());
    }
    // No answer in time: the caller reports that the view is unconfirmed.
    return undefined;
  } finally {
    await Promise.all([requestPath, resultPath].map((file) => fs.rm(file, { force: true })));
  }
}

// Only the report fields and one picture are taken from the answer. The result is built
// the same way as a browser viewer's.
function desktopBcfAnswer(text) {
  let answer;
  try { answer = JSON.parse(text); } catch { answer = null; }
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return toolError("The viewer sent an unreadable answer.");

  const viewerReport = answer.report && typeof answer.report === "object" ? answer.report : null;
  const issues = (Array.isArray(viewerReport?.issues) ? viewerReport.issues : [])
    .filter((issue) => typeof issue?.message === "string")
    .map((issue) => ({ severity: issue.severity === "warning" ? "warning" : "error", message: issue.message }));
  if (typeof answer.error === "string") issues.push({ severity: "error", message: answer.error });
  const report = viewerReport
    ? { loaded: viewerReport.loaded === true, application: String(viewerReport.application), issues }
    : { loaded: false, application: "failed", issues };

  const { image } = answer;
  const picture = ["image/png", "image/jpeg"].includes(image?.mimeType) && typeof image.data === "string"
    && image.data.length <= MAX_VIEWER_IMAGE_BASE64_BYTES && /^[A-Za-z0-9+/]+={0,2}$/.test(image.data);
  return bcfViewResult(report, {
    image: picture ? image : undefined,
    imageError: typeof answer.image_error === "string" ? answer.image_error : undefined,
  });
}

async function desktopViewerFolder() {
  const root = path.join(os.tmpdir(), "ifc-mcp-desktop-viewer", String(process.pid));
  await fs.mkdir(root, { recursive: true });
  return root;
}

function desktopViewerConfig() {
  if (!configuredDesktopViewer) {
    throw new Error("Desktop viewer mode is not configured.");
  }

  return configuredDesktopViewer;
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item) => typeof item === "string" && item.trim());
}

function normalizeEnvObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Desktop viewer config requires spawnEnv.");
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry) => typeof entry[1] === "string"),
  );
}

function cleanString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function safeLeaf(value, fallback) {
  const name = String(value || fallback || "workflow-file").replace(/\\/g, "/").split("/").pop();
  return (name || fallback || "workflow-file").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
}

async function materializeDesktopModelPaths(view) {
  const paths = [];
  for (const model of view.models) {
    if (model.desktopPath) {
      paths.push(model.desktopPath);
      continue;
    }
    if (!model.bytes) {
      paths.push(model.path);
      continue;
    }
    model.desktopPath = await materializeDesktopViewerFile(model);
    paths.push(model.desktopPath);
  }
  return paths;
}

function desktopViewerResponse(view, {
  addedModel,
  activeModel,
  launch,
  desktopFilePaths = [],
}) {
  return {
    url: null,
    desktop_viewer: true,
    desktop_app_exe: launch?.exe_path || null,
    desktop_app_pid: launch?.pid || null,
    desktop_request_path: launch?.request_path || null,
    desktop_file_paths: desktopFilePaths,
    active_model_path: activeModel?.path || null,
    active_model_filename: activeModel?.filename || null,
    model_paths: view.models.map((model) => model.path),
    models: view.models.map(publicDesktopModel),
    model_count: view.models.length,
    added_model: addedModel,
    has_bcf: Boolean(view.bcfPath || view.bcfBytes),
    bcf_version: view.bcfVersion,
    bcf_topic_guid: topicGuid(view),
    viewer_instruction:
      "Open IFC Viewer desktop app was launched or updated. Use show IFC file to add models to this desktop viewer, and set BCF view to apply a BCF viewpoint file.",
    note:
      "The installed Open IFC Viewer desktop app is used for IFC display in this MCP mode.",
  };
}

function publicDesktopModel(model) {
  return {
    id: model.id,
    filename: model.filename,
    path: model.path,
    desktop_path: model.desktopPath || null,
    added_at: model.addedAt,
  };
}

function topicGuid(view) {
  if (!view?.bcfMetadata) {
    return null;
  }
  return String(view.bcfMetadata.topic_guid || view.bcfMetadata.guid || "") || null;
}
