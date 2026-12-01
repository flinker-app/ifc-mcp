import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { chromium } from "@playwright/test";
import { startCodexBenchmark } from "./benchmark-codex.mjs";
import { readBenchmarkSource } from "./benchmark-source.mjs";

const exec = promisify(execFile);
const fixtures = {
  "office.ifc": "tests-node/fixtures/prompt-model.ifc",
  "facade.ifc": "tests-browser/fixtures/wall.ifc",
};
const benchmarkPaths = ["scripts/benchmark-ifcopenshell.mjs", "scripts/benchmark-desktop-session.mjs",
  "scripts/benchmark-codex.mjs", "scripts/benchmark-source.mjs", "scripts/build-package.mjs",
  "scripts/build-python-runtime.mjs", "scripts/python-wheels.json", "scripts/WindowsPythonSandbox.cs",
  "scripts/linux-python-sandbox.c", ...Object.values(fixtures)];
const cases = [
  { id: "first-model", session: "new", viewer: "open", file: "office.ifc", count: /\b(?:2|two)\b/i,
    prompt: "Using IFC MCP, could you open the viewer and tell me how many windows are in office.ifc?" },
  { id: "changed-input", session: "continue", viewer: "load", file: "facade.ifc", count: /\b(?:1|one|single)\b/i,
    prompt: "Now check facade.ifc. How many walls does it have? Show it in the viewer we already have open." },
  { id: "viewer-follow-up", session: "continue", viewer: "load", file: "office.ifc",
    prompt: "Add the first model to that viewer too so I can compare the two models." },
  { id: "separate-job", session: "new", viewer: "open", file: "facade.ifc", count: /\b(?:1|one|single)\b/i,
    prompt: "I'm starting a separate job. Open a fresh viewer for it and check how many walls are in facade.ifc. Keep my comparison viewer as it is." },
];

export async function benchmarkDesktopSession(repository, args) {
  const { values: { model, effort } } = parseArgs({ args, options: {
    model: { type: "string", default: "gpt-5.6-luna" },
    effort: { type: "string", default: "medium" },
  } });
  const source = await readBenchmarkSource(repository, benchmarkPaths);
  console.log(`Building desktop IFC MCP ${source.revision.slice(0, 7)}`);
  await exec(process.execPath, ["scripts/build-package.mjs"], { cwd: repository, windowsHide: true });

  const temp = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(temp, "ifc-session-benchmark-"));
  const signal = AbortSignal.timeout(600_000);
  let browser, agent, measurements;
  try {
    await Promise.all(Object.entries(fixtures).map(([name, file]) =>
      fs.copyFile(path.join(repository, file), path.join(directory, name))));
    agent = await startCodexBenchmark({ directory, model, effort, signal,
      mcp: { name: "ifc_mcp_benchmark", command: process.execPath, args: [path.join(repository, "dist/ifc-mcp.js")] } });
    assert.equal(agent.model, model, "Codex resolved a different benchmark model");
    browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
    measurements = await measureChat(agent, await browser.newPage(), directory, signal);
  } finally {
    try {
      await Promise.all([agent?.close(), browser?.close()]);
    } finally {
      const resolved = await fs.realpath(directory);
      assert.equal(path.dirname(resolved), temp, "Benchmark directory escaped the temp root");
      await fs.rm(resolved, { recursive: true, force: true, maxRetries: 4 });
    }
  }

  assert.deepEqual(await readBenchmarkSource(repository, benchmarkPaths), source, "Benchmark source changed during the run");
  const report = { measured_at: new Date().toISOString(), source, model, effort, node: process.version,
    platform: `${process.platform} ${process.arch}`, cpu: os.cpus()[0]?.model,
    method: "Four ordinary user turns in one native Codex chat with the built IFC MCP server and Codex's terminal. MCP arguments and results come from app-server events. Session labels stand in for the actual IDs. Chromium opens the viewer link after the first turn.",
    measurements };
  const reportName = ".ifc-mcp/ifcopenshell-session-benchmark.json";
  const target = path.join(repository, reportName);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify(report, null, 2) + "\n");
  console.table(measurements.map(item => ({ case: item.id, "Python ms": item.python_ms ?? "–",
    "Answer s": (item.answer_ms / 1000).toFixed(2), result: item.issues.length ? "failed" : "passed" })));
  console.log(`Raw measurements saved in ${reportName}`);
  if (measurements.some(item => item.issues.length)) process.exitCode = 1;
}

async function measureChat(agent, page, directory, signal) {
  const measurements = [];
  const sessionLabels = new Map();
  let originalSession, originalViewer;
  function label(session) {
    if (!session) return null;
    if (!sessionLabels.has(session)) sessionLabels.set(session, sessionLabels.size + 1);
    return sessionLabels.get(session);
  }

  for (const item of cases) {
    console.log(`Asking ${agent.model} to run ${item.id}`);
    const prompt = item.prompt.replace(/\b(?:office|facade)\.ifc\b/g, name => `"${path.join(directory, name)}"`);
    const turn = await agent.ask(prompt);
    const calls = turn.items.filter(call => call.type === "mcpToolCall");
    const callsWithSession = calls.filter(call => call.result?.structuredContent?.ifc_session_id);
    const first = callsWithSession[0];
    const session = first?.result.structuredContent.ifc_session_id;
    const issues = [];
    if (!first) issues.push("No IFC session was returned");
    if (item.session === "new" && (first?.arguments?.ifc_session_id != null || (originalSession && session === originalSession))) {
      issues.push("The agent did not start a fresh IFC session");
    }
    if (item.session === "continue" && (!originalSession || first?.arguments?.ifc_session_id !== originalSession || session !== originalSession)) {
      issues.push("The agent did not carry the original IFC session into this turn");
    }
    if (first && calls.slice(calls.indexOf(first) + 1).some(call => call.arguments?.ifc_session_id !== session ||
      call.result?.structuredContent?.ifc_session_id !== session)) {
      issues.push("An IFC follow-up lost the session ID");
    }

    const commands = turn.items.filter(call => call.type === "commandExecution");
    const handoffs = commands.filter(call => /\battach\b/.test(call.command));
    const executions = calls.filter(call => call.tool === "run-python" && call.result?.structuredContent?.uploaded_files?.length);
    const execution = executions.find(call => {
      const data = call.result.structuredContent;
      return item.count?.test(JSON.stringify([data.result, data.stdout])) && data.uploaded_files.some(file => file.name === item.file);
    });
    if (item.count) {
      if (!execution || !item.count.test(turn.answer)) issues.push("The IFC Python result and answer did not confirm the expected count");
      if (!execution?.arguments?.files?.some(ref => ref.startsWith("ifc-file:") &&
        handoffs.some(command => command.exitCode === 0 && command.aggregatedOutput?.includes(ref)))) {
        issues.push("The agent did not retry with an approval ID from the native terminal handoff");
      }
    }

    const viewerTool = item.viewer === "open" ? "open-ifc-viewer" : "show-ifc-file";
    const view = calls.find(call => call.tool === viewerTool && call.result?.structuredContent?.url)?.result.structuredContent;
    if (!view) issues.push("The requested viewer action did not return a viewer URL");
    if (item.id === "first-model") {
      originalSession = session;
      if (view) {
        originalViewer = localViewerUrl(view.url);
        const connected = page.waitForResponse(response => response.ok() && response.url() === new URL("/state", originalViewer).href);
        await Promise.all([page.goto(originalViewer.href), connected]);
        await page.evaluate(() => window.ifcMcpViewer.ready);
      }
    }
    if (item.viewer === "load" && (!view?.loaded_ifc_file || view.url !== originalViewer?.href)) {
      issues.push("The requested model load was not confirmed in the original viewer");
    }
    if (item.id === "separate-job" && (!view || view.model_count !== 0 || view.url === originalViewer?.href)) {
      issues.push("The separate job did not open an empty viewer");
    }
    const originalModels = originalViewer ? await viewerModels(originalViewer, signal) : [];
    const expected = item.id === "changed-input" ? ["facade.ifc"] :
      item.id === "viewer-follow-up" || item.id === "separate-job" ? ["facade.ifc", "office.ifc"] : [];
    if (expected.some(file => !originalModels.includes(file))) issues.push("The original viewer is missing an expected model");

    const answer = turn.answer.replaceAll(directory, "[fixtures]")
      .replace(/http:\/\/127\.0\.0\.1:\d+[^\s)\x60]*/g, "[IFC link]")
      .replace(/ifc-file:[\w-]+|[\w-]{43}/g, "[IFC token]");
    measurements.push({ id: item.id, prompt: item.prompt, expected_session: item.session, answer, answer_ms: turn.elapsed_ms,
      python_ms: execution?.durationMs ?? null, original_viewer_models: originalModels, issues,
      calls: calls.map(call => {
        const data = call.result?.structuredContent;
        return { tool: call.tool, elapsed_ms: call.durationMs, supplied_session: label(call.arguments?.ifc_session_id),
          returned_session: label(data?.ifc_session_id), handoff_requested: Boolean(data?.file_handoff), status: call.status };
      }),
      terminal_handoffs: handoffs.map(call => ({ status: call.status, exit_code: call.exitCode, elapsed_ms: call.durationMs })) });
    if (issues.length) console.log(`${item.id}: ${issues.join(". ")}`);
  }
  return measurements;
}

function localViewerUrl(url) {
  const viewer = new URL(url);
  assert.ok(viewer.protocol === "http:" && viewer.hostname === "127.0.0.1" && viewer.port &&
    viewer.pathname === "/" && /^#[\w-]{43}$/.test(viewer.hash), "Unexpected local viewer URL");
  return viewer;
}

async function viewerModels(viewer, signal) {
  const response = await fetch(new URL("/metadata", viewer), {
    headers: { "X-IFC-Viewer-Token": viewer.hash.slice(1) }, signal,
  });
  assert.ok(response.ok, `Could not check the existing IFC viewer (HTTP ${response.status})`);
  return (await response.json()).models.map(model => model.filename).sort();
}
