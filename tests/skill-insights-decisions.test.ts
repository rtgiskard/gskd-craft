import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

test("SDK feedback commands preserve raw feedback and exclude historical candidates", async () => {
	const root = await mkdtemp(join(tmpdir(), "gskd-insights-decision-"));
	try {
		// A separate process keeps the SDK profile environment isolated from other tests.
		const script = `
import assert from "node:assert/strict";
import { createAgentSession, SessionManager, Settings, AgentRegistry } from "@oh-my-pi/pi-coding-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import insights from ${JSON.stringify(pathToFileURL(resolve(import.meta.dir, "../extensions/skill-insights.ts")).href)};
import { StatsStore } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dir, "../extensions/skill-stats-core.ts")).href)};
const root = process.env.REVIEW_PROJECT;
const agentDir = process.env.PI_CODING_AGENT_DIR;
const store = new StatsStore(agentDir + "/gskd-skill-insights.sqlite");
const manager = SessionManager.inMemory(root);
const { session } = await createAgentSession({ cwd: root, agentDir, sessionManager: manager, settings: Settings.isolated({ "memory.backend": "off", "memories.enabled": false, "telemetry.otlpExportEnabled": false }), agentRegistry: new AgentRegistry(), bindProcessState: false, hasUI: false, cacheWarming: false, autoTitle: false, enableMCP: false, enableLsp: false, enableIrc: false, skipPythonPreflight: true, toolNames: [], skills: [], rules: [], contextFiles: [], promptTemplates: [], slashCommands: [], preloadedCustomToolPaths: [], disableExtensionDiscovery: true, extensions: [insights] });
const notices = []; const errors = [];
try {
 assert(session.extensionRunner);
 await initializeExtensions(session, { mode: "rpc", uiContext: { ...session.extensionRunner.getUIContext(), notify: text => notices.push(text) }, reportRuntimeError: error => errors.push(error), reportSendError: (_action, error) => errors.push(error) });
 const base = { cwd: root, session: manager.getSessionId(), agent: "main:main", branch: null };
 const candidate = { skill: "review", text: "Discuss before implementing", category: "execution", polarity: "correction", evidence: ["entry#0"] };
 store.record({ ...base, id: "analysis-example", kind: "analysis", at: 1000, data: { status: "completed", candidates: [candidate, { ...candidate, text: "Keep unrelated settings unchanged" }] } });
 store.record({ ...base, id: "prior-confirmation", kind: "feedback", at: 1001, data: { ...candidate, origin: "model", candidateId: "analysis-example:1", decision: "confirm", confirmed: true } });
 await session.prompt("/gskd-insights feedback list");
 assert.equal(notices.at(-1), "No feedback records.");
 await session.prompt("/gskd-insights feedback confirm analysis-example:0");
 await session.prompt("/gskd-insights feedback reject analysis-example:1");
 assert.equal(store.events(root).filter(row => row.kind === "feedback").length, 1);
 for (const [prefix, raw, skill, polarity] of [
  ["feedback", "first line\\n\\t  indented  second line  ", "unknown", "unknown"],
  ["feedback --skill review", "  preserve   spacing\\n\\tcode();  ", "review", "unknown"],
  ["feedback + --skill review", "\\n  exact  positive\\ttext  ", "review", "positive"],
  ["feedback -", "  needs correction\\n  details  ", "unknown", "problem"],
  ["feedback +", "helpful", "unknown", "positive"],
  ["feedback", "confirm the target first", "unknown", "unknown"],
  ["feedback - --skill review", "wrong target", "review", "problem"],
 ]) {
  const before = new Set(store.events(root).map(row => row.id));
  await session.prompt("/gskd-insights " + prefix + " " + raw);
  const added = store.events(root).filter(row => row.kind === "feedback" && !before.has(row.id));
  assert.deepEqual(added.map(row => ({ text: row.data.text, skill: row.data.skill, polarity: row.data.polarity })), [{ text: raw, skill, polarity }]);
 }
 await session.prompt("/gskd-insights feedback list review");
 assert(notices.at(-1).includes("wrong target"));
 assert(!notices.at(-1).includes("Discuss before implementing"));
 assert(!notices.at(-1).includes("helpful"));
 assert.deepEqual(errors, []);
} finally { store.close(); await session.dispose(); }
`;
		const child = Bun.spawn([process.execPath, "--eval", script], {
			cwd: resolve(import.meta.dir, ".."),
			env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent"), REVIEW_PROJECT: root },
			stdout: "pipe", stderr: "pipe",
		});
		const [, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		expect(code, stderr).toBe(0);
	} finally { await rm(root, { recursive: true, force: true }); }
}, 60_000);
