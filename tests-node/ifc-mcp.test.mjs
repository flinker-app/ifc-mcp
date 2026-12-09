import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { httpFetch, viewerFetch } from "./fixtures/viewer-http.mjs";
import vm from "node:vm";

import { createBcfBytes, createBcfFile, readBcfTopics } from "../src-node/bcf.js";
import { configureDesktopViewer } from "../src-node/desktop-viewer.js";
import { toolResult, toolError, toolResultText, bcfToolResult, bcfViewResult } from "../src-node/tool-results.js";
import { executeIfcPython } from "../src-node/python-runner.js";
import {
  clearViewer,
  createDownloadUrl,
  loadIfcFile,
  openViewer,
  resetViewerForTests,
  setViewerBcfState,
} from "../src-node/viewer.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("run Python executes generated code once", async () => {
  const fixture = await sampleIfcFixture();
  const executed = await executeIfcPython({
    code: `
print("done")
import ifcopenshell
import ifcopenshell.util.element as element_util

model = ifcopenshell.open("sample.ifc")
result = {
    "schema": model.schema,
    "walls": [
        {"GlobalId": wall.GlobalId, "Name": wall.Name, "psets": element_util.get_psets(wall)}
        for wall in model.by_type("IfcWall")
    ],
}
`,
    files: [fixture.path],
    workingDirectory: fixture.root,
    runtime: await import(await fakePythonRuntimeUrl(fixture.root)),
  });

  assert.equal(executed.ok, true);
  assert.equal(executed.runner, "node_pyodide");
  assert.equal(executed.result.schema, "IFC4");
  assert.equal(executed.result.walls[0].GlobalId, fixture.wallGuid);
  assert.equal(executed.result.walls[0].psets.Pset_WallCommon.FireRating, "EI60");
  assert.deepEqual(executed.uploaded_files.map((file) => file.name), ["sample.ifc"]);
  assert.equal(executed.uploaded_files[0].path, fixture.path);
  assert.equal(executed.stdout, "done\n");
});

test("run Python reports errors", async () => {
  const fixture = await sampleIfcFixture();
  const executed = await executeIfcPython({
    code: 'raise RuntimeError("boom")',
    files: [fixture.path],
    workingDirectory: fixture.root,
    runtime: await import(await fakePythonRuntimeUrl(fixture.root)),
  });

  assert.equal(executed.ok, false);
  assert.match(executed.stderr, /RuntimeError: boom/);
});

test("run Python saves runtime output files", async () => {
  resetViewerForTests();
  const fixture = await sampleIfcFixture();
  const executed = await executeIfcPython({
    code: 'result = {"make_saved_file": True}  # make_saved_file',
    files: [fixture.path],
    workingDirectory: fixture.root,
    runtime: await import(await fakePythonRuntimeUrl(fixture.root)),
  });

  assert.equal(executed.ok, true);
  assert.equal(executed.saved_files[0].name, "report.csv");
  assert.equal("output_path" in executed.saved_files[0], false);
  assert.equal(executed.saved_files[0].type, "text/csv");
  assert.match(executed.saved_files[0].url, /^http:\/\/127\.0\.0\.1:\d+\/downloads\//);

  const response = await fetch(executed.saved_files[0].url);
  assert.equal(response.ok, true);
  assert.match(response.headers.get("content-disposition") || "", /attachment/);
  assert.equal(await response.text(), "name,value\nwall,1\n");
});

test("run Python works without an IFC file", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ifc-mcp-node-"));
  const executed = await executeIfcPython({
    code: 'print("ok")',
    workingDirectory: root,
    runtime: await import(await fakePythonRuntimeUrl(root)),
  });

  assert.equal(executed.ok, true);
  assert.equal(executed.uploaded_files.length, 0);
  assert.equal(executed.stderr, "");
});

test("BCF round trip", async () => {
  const fixture = await sampleIfcFixture();
  const output = path.join(fixture.root, "viewpoint.bcfzip");
  const created = await createBcfFile({
    outputPath: output,
    title: "Review Wall A",
    selectedGlobalIds: [fixture.wallGuid],
    isolatedGlobalIds: [fixture.wallGuid],
    ifcPath: fixture.path,
  });

  assert.equal(created.output_path, output);
  const parsed = await readBcfTopics(output);
  assert.equal(parsed.topic_count, 1);
  assert.equal(parsed.topics[0].title, "Review Wall A");
  assert.deepEqual(parsed.topics[0].viewpoints[0].selected_global_ids, [fixture.wallGuid]);
  assert.equal(parsed.topics[0].viewpoints[0].visibility_default, "false");
  assert.deepEqual(parsed.topics[0].viewpoints[0].visibility_exceptions, [fixture.wallGuid]);
});

test("viewer uses one stable URL and serves multiple IFC models", async () => {
  resetViewerForTests();
  const fixture = await sampleIfcFixture();
  const secondModel = path.join(fixture.root, "second sample.ifc");
  await fs.copyFile(fixture.path, secondModel);

  const openedEmpty = (await openViewer()).structuredContent;
  assert.equal(openedEmpty.opened_viewer, true);
  assert.equal(openedEmpty.model_count, 0);

  const opened = (await loadIfcFile({ filePath: fixture.path })).structuredContent;
  const url = new URL(opened.url);

  assert.match(url.hash, /^#[A-Za-z0-9_-]{43}$/);
  assert.equal(url.hostname, "127.0.0.1");
  assert.ok(Number(url.port) > 0);
  assert.equal(url.pathname, "/");
  assert.equal(url.search, "");
  assert.equal("session" in opened, false);
  assert.equal("vscode_simple_browser_command_uri" in opened, false);
  assert.equal("vscode_simple_browser_instruction" in opened, false);
  assert.match(opened.viewer_instruction, /browser or webview/);
  assert.equal(opened.loaded_ifc_file, false, "No connected viewer confirmed loading");
  assert.equal(opened.model_count, 1);

  const metadata = await jsonFrom(opened.url, "/metadata");
  assert.equal(metadata.model_count, 1);
  assert.equal(metadata.models[0].filename, "sample.ifc");
  assert.equal(metadata.has_bcf, false);

  const modelBytes = Buffer.from(await (await viewerFetch(opened.url, `/models/${metadata.models[0].id}`)).arrayBuffer());
  assert.equal(modelBytes.subarray(0, 10).toString("utf8"), "ISO-10303-");

  const openedSecond = (await loadIfcFile({ filePath: secondModel })).structuredContent;
  assert.equal(openedSecond.url, opened.url);
  assert.equal(openedSecond.model_count, 2);
  assert.deepEqual(
    openedSecond.models.map((model) => model.filename),
    ["sample.ifc", "second sample.ifc"],
  );

  const updated = await setViewerBcfState({
    selectedGlobalIds: [fixture.wallGuid],
    isolatedGlobalIds: [fixture.wallGuid],
    coloredComponents: [{ color: "#FF0000", global_ids: [fixture.wallGuid] }],
  });
  assert.equal(updated.isError, true);
  assert.match(toolResultText(updated), /No browser viewer is connected/);

  const reopened = (await loadIfcFile({ filePath: fixture.path })).structuredContent;
  assert.equal(reopened.url, opened.url);
  assert.equal(reopened.model_count, 2);
  assert.equal(reopened.added_model, false);

  const state = await jsonFrom(opened.url, "/state");
  assert.equal(state.has_bcf, true);
  assert.equal(state.bcf_version, 1);
  assert.ok(state.bcf_topic_guid);

  const bcfBytes = Buffer.from(await (await viewerFetch(opened.url, "/bcf")).arrayBuffer());
  assert.equal(bcfBytes.subarray(0, 2).toString("utf8"), "PK");

  const cleared = (await clearViewer()).structuredContent;
  assert.equal(cleared.url, opened.url);
  assert.equal(cleared.cleared_viewer, Boolean(cleared.desktop_viewer));
  assert.equal(cleared.model_count, 0);
  assert.deepEqual(cleared.models, []);
  assert.equal(cleared.has_bcf, false);
  assert.equal(cleared.bcf_topic_guid, null);

  const clearedState = await jsonFrom(opened.url, "/state");
  assert.equal(clearedState.model_count, 0);
  assert.deepEqual(clearedState.models, []);
  assert.equal(clearedState.has_bcf, false);
});

test("browser viewer waits for long loads and returns load, BCF and clear results", async t => {
  resetViewerForTests();
  const realSetTimeout = setTimeout;
  const fixture = await sampleIfcFixture();
  const opened = (await loadIfcFile({ filePath: fixture.path })).structuredContent;
  let poll;
  let report = bcfToolResult({ application: "applied", issues: [{ severity: "warning", message: "Removed #." }] });
  let failure = false;
  let selection;
  let loseReply = false;
  let bcfAdds = 0;
  let clears = 0;
  const script = (await fs.readFile(path.join(repoRoot, "src-node/static/viewer.html"), "utf8"))
    .match(/<script type="module">([\s\S]*?)<\/script>/)[1].replace(/^\s*import .*;$/gm, "");
  try {
    await vm.runInNewContext(`(async () => { ${script} })()`, {
      toolResult, toolError, bcfViewResult,
      Viewer: class {
        ready = Promise.resolve();
        async add(name) {
          if (!name.endsWith(".bcfzip")) return;
          bcfAdds++;
          if (failure) throw new Error("BCF failed");
          return report;
        }
        async clear() { clears++; }
        async selectTopic() { return selection; }
      },
      fetch: (url, options = {}) => {
        if (loseReply && options.body && JSON.parse(options.body).id) {
          loseReply = false;
          throw new Error("Temporary connection loss");
        }
        return httpFetch(new URL(url, opened.url), {
          ...options, headers: { ...options.headers, Origin: new URL(opened.url).origin },
        });
      },
      location: new URL(opened.url),
      window: { setInterval(callback) { poll = callback; } },
      document: { querySelector: () => ({}) },
      console: { warn() {}, error(error) { throw error; } }, Uint8Array,
    });
    assert.equal(typeof poll, "function");
    async function requestState() {
      for (let attempt = 0; attempt < 100; attempt++) {
        const state = await (await viewerFetch(opened.url, "/state")).json();
        if (state.request_id) return state;
        await new Promise((resolve) => realSetTimeout(resolve, 10));
      }
      throw new Error("No pending viewer request.");
    }
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const loading = loadIfcFile({ filePath: fixture.path });
    await requestState();
    let settled = false;
    void loading.then(() => { settled = true; });
    t.mock.timers.tick(120_000);
    await new Promise(resolve => realSetTimeout(resolve, 0));
    assert.equal(settled, false, "A large IFC must keep loading beyond one minute");
    t.mock.timers.reset();
    await poll();
    assert.equal((await loading).isError, false);

    const applying = setViewerBcfState({ selectedGlobalIds: [fixture.wallGuid] });
    await requestState();
    loseReply = true;
    await poll();
    await poll();
    assert.deepEqual((await applying), report);
    assert.equal(bcfAdds, 1, "A lost reply must not apply the BCF twice.");

    report = { loaded: true, application: "not-applied", issues: [{ severity: "warning", message: "Import warning." }] };
    selection = { application: "applied", issues: [] };
    const selecting = setViewerBcfState({ selectedGlobalIds: [fixture.wallGuid] });
    await requestState();
    await poll();
    const selected = await selecting;
    assert.equal(selected.isError, false);
    assert.match(toolResultText(selected), /BCF applied\.\nWarning: Import warning\./);
    selection = undefined;

    failure = true;
    report = toolError("BCF failed");
    const failing = setViewerBcfState({ selectedGlobalIds: [fixture.wallGuid] });
    await requestState();
    await poll();
    const failed = await failing;
    assert.equal(failed.isError, true);
    assert.deepEqual(failed, report);

    report = undefined;
    const failingWithoutReport = setViewerBcfState({ selectedGlobalIds: [fixture.wallGuid] });
    await requestState();
    await poll();
    assert.deepEqual(await failingWithoutReport, toolError("BCF failed"));

    failure = false;
    const legacy = setViewerBcfState({ selectedGlobalIds: [fixture.wallGuid] });
    await requestState();
    await poll();
    const unconfirmed = await legacy;
    assert.equal(unconfirmed.isError, true);
    assert.match(toolResultText(unconfirmed), /could not be confirmed/);

    const superseded = loadIfcFile({ filePath: fixture.path });
    await requestState();
    const clearing = clearViewer();
    assert.match(toolResultText(await superseded), /superseded/);
    await poll();
    assert.equal((await clearing).isError, false);
    assert.equal(clears, 1);
  } finally {
    resetViewerForTests();
  }
});

test("viewer validates acknowledgements and releases cancelled requests", async () => {
  resetViewerForTests();
  const opened = (await openViewer()).structuredContent;
  const exchange = message => viewerFetch(opened.url, "/state", {
    method: "POST", headers: { Origin: new URL(opened.url).origin, "Content-Type": "application/json" },
    body: JSON.stringify(message),
  });
  await exchange({});
  const controller = new AbortController();
  const pending = clearViewer({ signal: controller.signal });
  let state;
  for (let i = 0; i < 100; i++) {
    state = await jsonFrom(opened.url, "/state");
    if (state.request_id) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(state.request_id);
  for (const result of [{ content: "invalid" }, { content: [{ type: "image" }] }, { success: true }]) {
    assert.equal((await exchange({ id: state.request_id, result })).status, 400);
    assert.equal((await jsonFrom(opened.url, "/state")).request_id, state.request_id);
  }
  controller.abort(new Error("Stop viewer wait"));
  assert.match(toolResultText(await pending), /Stop viewer wait/);
  assert.equal((await jsonFrom(opened.url, "/state")).request_id, null);
  assert.equal((await exchange({ id: state.request_id, result: toolResult("late") })).status, 409);
  // The development viewer must serve helpers that can load without a bundler.
  const source = await (await httpFetch(new URL("/tool-results.js", opened.url))).text();
  const helper = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  assert.deepEqual(helper.toolResult("ready"), toolResult("ready"));
});

test("viewer can load a generated IFC download URL", async () => {
  resetViewerForTests();
  const fixture = await sampleIfcFixture();
  const ifcBytes = await fs.readFile(fixture.path);
  const download = await createDownloadUrl({
    name: "generated-model.ifc",
    bytes: ifcBytes,
    type: "application/octet-stream",
  });

  const opened = (await loadIfcFile({ filePath: download.url })).structuredContent;

  assert.equal(opened.loaded_ifc_file, false, "No connected viewer confirmed loading");
  assert.equal(opened.active_model_path, download.url);
  assert.equal(opened.active_model_filename, "generated-model.ifc");
  assert.equal(opened.model_count, 1);
  assert.equal(opened.models[0].filename, "generated-model.ifc");

  const servedBytes = Buffer.from(await (await viewerFetch(opened.url, `/models/${opened.models[0].id}`)).arrayBuffer());
  assert.equal(servedBytes.subarray(0, 10).toString("utf8"), "ISO-10303-");

  const openedAgain = (await loadIfcFile({ filePath: `${download.url}?ignored=true` })).structuredContent;
  assert.equal(openedAgain.model_count, 1);
  assert.equal(openedAgain.added_model, false);
});

test("viewer can apply a generated BCF download URL", async () => {
  resetViewerForTests();
  const fixture = await sampleIfcFixture();
  const opened = (await loadIfcFile({ filePath: fixture.path })).structuredContent;
  const created = await createBcfBytes({
    title: "Generated BCF",
    selectedGlobalIds: [fixture.wallGuid],
    isolatedGlobalIds: [fixture.wallGuid],
    ifcFilename: path.basename(fixture.path),
  });
  const download = await createDownloadUrl({
    name: "generated-view.bcfzip",
    bytes: created.bytes,
    type: "application/octet-stream",
  });

  const updated = await setViewerBcfState({ bcfPath: download.url });

  assert.equal(updated.isError, true);
  assert.match(toolResultText(updated), /No browser viewer is connected/);

  const state = await jsonFrom(opened.url, "/state");
  assert.equal(state.bcf_filename, "generated-view.bcfzip");
  assert.equal(state.bcf_metadata.source_path, new URL(download.url).origin + new URL(download.url).pathname);
  assert.equal(state.bcf_topic_guid, created.metadata.topic_guid);

  const bcfBytes = Buffer.from(await (await viewerFetch(opened.url, "/bcf")).arrayBuffer());
  assert.equal(bcfBytes.subarray(0, 2).toString("utf8"), "PK");
});

test("desktop viewer mode launches the configured app for viewer tools", async () => {
  resetViewerForTests();
  const fixture = await sampleIfcFixture();
  const created = await createBcfBytes({
    title: "Desktop BCF",
    selectedGlobalIds: [fixture.wallGuid],
    isolatedGlobalIds: [fixture.wallGuid],
    ifcFilename: path.basename(fixture.path),
  });
  const bcfPath = path.join(fixture.root, "desktop-view.bcfzip");
  await fs.writeFile(bcfPath, created.bytes);

  const logPath = path.join(fixture.root, "desktop-launches.ndjson");
  const launcherPath = path.join(fixture.root, "desktop-launcher.mjs");
  await fs.writeFile(
    launcherPath,
    `
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args }) + "\\n");
`,
  );

  configureDesktopViewer({
    exePath: process.execPath,
    argsPrefix: [launcherPath],
    clearArg: "--ifc-mcp-clear-viewer",
    spawnEnv: process.env,
  });

  try {
    const opened = (await openViewer()).structuredContent;
    assert.equal(opened.desktop_viewer, true);
    assert.equal(opened.opened_viewer, true);
    assert.equal(opened.url, null);

    const loaded = (await loadIfcFile({ filePath: fixture.path })).structuredContent;
    assert.equal(loaded.desktop_viewer, true);
    assert.equal(loaded.loaded_ifc_file, true);
    assert.deepEqual(loaded.desktop_file_paths, [fixture.path]);

    const updated = await setViewerBcfState({ bcfPath });
    assert.equal(updated.isError, true);
    assert.match(toolResultText(updated), /could not be confirmed/);

    const cleared = (await clearViewer()).structuredContent;
    assert.equal(cleared.desktop_viewer, true);
    assert.equal(cleared.cleared_viewer, Boolean(cleared.desktop_viewer));

    const launches = await waitForLaunches(logPath, 4);
    assertLaunchesInclude(launches, [
      [],
      [fixture.path],
      [fixture.path, bcfPath],
      ["--ifc-mcp-clear-viewer"],
    ]);
  } finally {
    configureDesktopViewer(null);
    resetViewerForTests();
  }
});

test("a desktop viewer that answers confirms the BCF view with its screenshot", async () => {
  resetViewerForTests();
  const fixture = await sampleIfcFixture();
  const created = await createBcfBytes({
    title: "Desktop BCF",
    selectedGlobalIds: [fixture.wallGuid],
    ifcFilename: path.basename(fixture.path),
  });
  const bcfPath = path.join(fixture.root, "desktop-view.bcfzip");
  await fs.writeFile(bcfPath, created.bytes);

  // Stands in for the viewer app: it answers next to the request file, as the app does.
  const logPath = path.join(fixture.root, "desktop-requests.ndjson");
  const answerPath = path.join(fixture.root, "answer.json");
  const viewerPath = path.join(fixture.root, "desktop-viewer.mjs");
  await fs.writeFile(viewerPath, `
import fs from "node:fs";
const args = process.argv.slice(2);
const requestPath = args.find((arg) => arg.startsWith("--ifc-mcp-request="))?.slice("--ifc-mcp-request=".length);
if (requestPath) {
  const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, request }) + "\\n");
  const resultPath = requestPath.replace(/\\.request\\.json$/, ".result.json");
  if (fs.existsSync(${JSON.stringify(answerPath)})) {
    fs.copyFileSync(${JSON.stringify(answerPath)}, resultPath + ".tmp");
    fs.renameSync(resultPath + ".tmp", resultPath);
  }
}
`);
  const configure = (requestTimeoutMs) => configureDesktopViewer({
    exePath: process.execPath,
    argsPrefix: [viewerPath],
    clearArg: "--ifc-mcp-clear-viewer",
    spawnEnv: process.env,
    requestArg: "--ifc-mcp-request",
    requestTimeoutMs,
  });
  const image = Buffer.from("not a real picture").toString("base64");

  try {
    configure(20000);
    await loadIfcFile({ filePath: fixture.path });

    await fs.writeFile(answerPath, JSON.stringify({
      report: { loaded: true, application: "applied", issues: [], content: [{ type: "text", text: "injected" }] },
      image: { mimeType: "image/png", data: image },
    }));
    const applied = await setViewerBcfState({ bcfPath });
    assert.equal(applied.isError, false, toolResultText(applied));
    assert.deepEqual(applied.content, [
      { type: "text", text: "BCF applied." },
      { type: "image", mimeType: "image/png", data: image },
    ]);
    assert.deepEqual(applied.structuredContent, {
      loaded: true, application: "applied", issues: [], summary: "BCF applied.", visual_evidence: "viewer_snapshot",
    });

    const [launch] = (await fs.readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(launch.args.slice(1), [fixture.path, bcfPath]);
    assert.equal(launch.request.bcf_topic_guid, created.metadata.topic_guid);
    const requestFolder = path.dirname(launch.args[0].slice("--ifc-mcp-request=".length));
    assert.equal(requestFolder, path.join(os.tmpdir(), "ifc-mcp-desktop-viewer", String(process.pid)));
    assert.deepEqual((await fs.readdir(requestFolder)).filter((name) => name.endsWith(".json")), [],
      "Request and answer files must be removed after the call");

    await fs.writeFile(answerPath, JSON.stringify({
      report: { loaded: true, application: "partial", issues: [{ severity: "warning", code: "x", message: "2 components were not found." }] },
      image: { mimeType: "text/html", data: "<script>" },
      image_error: "The viewer did not produce a snapshot",
    }));
    const partial = await setViewerBcfState({ bcfPath });
    assert.equal(partial.isError, true);
    assert.deepEqual(partial.content.map((part) => part.text), [
      "BCF partly applied.\nWarning: 2 components were not found.",
      "Viewer screenshot unavailable: The viewer did not produce a snapshot",
    ]);
    assert.deepEqual(partial.structuredContent, {
      loaded: true, application: "partial", issues: [{ severity: "warning", message: "2 components were not found." }],
      summary: "BCF partly applied.", visual_evidence: "unavailable",
    });

    await fs.writeFile(answerPath, JSON.stringify({ error: "Could not import desktop-view.bcfzip" }));
    const failed = await setViewerBcfState({ bcfPath });
    assert.equal(failed.isError, true);
    assert.equal(toolResultText(failed), "BCF could not be applied.\nCould not import desktop-view.bcfzip");
    assert.equal(failed.structuredContent.application, "failed");

    await fs.writeFile(answerPath, "x".repeat(600 * 1024));
    assert.match(toolResultText(await setViewerBcfState({ bcfPath })), /answer is too large/);

    // A viewer that does not answer leaves the view unconfirmed, and a cancelled call stops waiting.
    await fs.rm(answerPath);
    configure(1500);
    const silent = await setViewerBcfState({ bcfPath });
    assert.equal(silent.isError, true);
    assert.match(toolResultText(silent), /could not be confirmed/);

    configure(20000);
    const started = Date.now();
    await assert.rejects(setViewerBcfState({ bcfPath, signal: AbortSignal.timeout(500) }), { name: "TimeoutError" });
    assert.ok(Date.now() - started < 10000);
  } finally {
    configureDesktopViewer(null);
    resetViewerForTests();
  }
});

async function sampleIfcFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ifc-mcp-node-"));
  const source = path.join(repoRoot, "examples", "sample.ifc");
  const target = path.join(root, "sample.ifc");
  await fs.copyFile(source, target);
  return {
    root,
    path: target,
    wallGuid: "0000000000000000000005",
  };
}

async function fakePythonRuntimeUrl(root) {
  const sdk = path.join(root, "fake-copilot-sdk.mjs");
  await fs.writeFile(
    sdk,
    `
function resultForPython() {
  return {
    schema: "IFC4",
    walls: [
      {
        GlobalId: "0000000000000000000005",
        Name: "Wall A",
        psets: { Pset_WallCommon: { FireRating: "EI60" } },
      },
    ],
  };
}

export async function runPythonInWorker(python) {
  python = String(python || "");
  if (python.includes('raise RuntimeError("boom")')) {
    throw { error: "RuntimeError: boom", stdout: "", stderr: "" };
  }

  const files = [];
  if (python.includes("make_saved_file")) {
    files.push({
      path: "/home/pyodide/report.csv",
      blob: new Blob(["name,value\\nwall,1\\n"], { type: "text/csv" }),
    });
  }

  return {
    result: { result: resultForPython(python) },
    files,
    displays: [],
    displayFiles: [],
    stdout: python.includes('print("done")') ? "done\\n" : "",
    stderr: "",
  };
}
`,
    "utf8",
  );
  return pathToFileURL(sdk).href;
}

async function jsonFrom(url, pathname) {
  const response = await viewerFetch(url, pathname);
  assert.equal(response.ok, true);
  return response.json();
}

async function waitForLaunches(logPath, expectedCount) {
  const started = Date.now();
  while (Date.now() - started < 5000) {
    try {
      const lines = (await fs.readFile(logPath, "utf8")).trim().split(/\r?\n/).filter(Boolean);
      if (lines.length >= expectedCount) {
        return lines.map((line) => JSON.parse(line));
      }
    } catch {
      // Wait for the detached test launcher to write its first line.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${expectedCount} desktop launches.`);
}

function assertLaunchesInclude(launches, expectedArgsList) {
  const remaining = launches.map((launch) => JSON.stringify(launch.args));
  for (const expectedArgs of expectedArgsList) {
    const expected = JSON.stringify(expectedArgs);
    const index = remaining.indexOf(expected);
    assert.notEqual(index, -1, `Missing desktop launch args: ${expected}`);
    remaining.splice(index, 1);
  }
}
