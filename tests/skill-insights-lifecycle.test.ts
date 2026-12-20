import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

test("SDK skill read provenance and shutdown", async () => {
	const root = await mkdtemp(join(tmpdir(), "gskd-insights-lifecycle-"));
	try {
		const script = `
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createAgentSession, SessionManager, Settings, AgentRegistry } from "@oh-my-pi/pi-coding-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { StatsStore, statisticsSnapshot } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dir, "../extensions/skill-stats-core.ts")).href)};
import insights from ${JSON.stringify(pathToFileURL(resolve(import.meta.dir, "../extensions/skill-insights.ts")).href)};
const root = process.env.REVIEW_PROJECT;
const a = root + "/a", b = root + "/b";
await mkdir(a); await mkdir(b);
const agentDir = process.env.PI_CODING_AGENT_DIR;
const dbPath = agentDir + "/gskd-skill-insights.sqlite";
const ledger = new StatsStore(dbPath);
const closed = new Set();
const close = StatsStore.prototype.close;
StatsStore.prototype.close = function() { if (this !== ledger) closed.add(this); return close.call(this); };
const errors = [];
let commandProvenance;
const extension = api => {
 insights(new Proxy(api, { get(target, key, receiver) {
 if (key === "getCommands") return () => commandProvenance ?? target.getCommands();
 return Reflect.get(target, key, receiver);
} }));
};
async function create(cwd, sub = false) {
 const { session } = await createAgentSession({ cwd, agentDir, getApiKey: async () => "test-only", sessionManager: SessionManager.inMemory(cwd), taskDepth: sub ? 1 : 0, agentId: sub ? "insights-child" : "insights-main", settings: Settings.isolated({ "memory.backend": "off", "memories.enabled": false, "telemetry.otlpExportEnabled": false, "compaction.enabled": false, "retry.enabled": false }), agentRegistry: new AgentRegistry(), bindProcessState: false, hasUI: false, cacheWarming: false, autoTitle: false, enableMCP: false, enableLsp: false, enableIrc: false, skipPythonPreflight: true, toolNames: [], skills: [], rules: [], contextFiles: [], promptTemplates: [], slashCommands: [], preloadedCustomToolPaths: [], disableExtensionDiscovery: true, extensions: [extension] });
 await initializeExtensions(session, { mode: "rpc", uiContext: { ...session.extensionRunner.getUIContext(), notify: () => {} }, reportRuntimeError: error => errors.push(error), reportSendError: (_action, error) => errors.push(error) });
 return session;
}
let main, sub;
try {
 main = await create(a);
 assert(ledger.events(a).some(row => row.kind === "availability"));
 await main.dispose(); main = undefined;

 // A rebound subagent extension opens a ledger only after a completed read.
 sub = await create(b, true);
 const runner = sub.extensionRunner;
 const source = b + "/SKILL.md";
 const call = { type: "tool_call", toolName: "read", toolCallId: "read-1", input: { path: "skill://review" } };
 const receipt = { type: "tool_result", toolName: "read", toolCallId: "read-1", input: { path: "skill://review" }, isError: false, content: [{ type: "text", text: "first returned evidence" }], details: { resolvedPath: source, meta: { source: { type: "internal", value: "skill://review" } } } };
 // Registered command provenance is captured at invocation, not re-read on receipt.
 commandProvenance = [{ name: "skill:review", source: "skill", path: source }];
 await runner.emitToolCall(call);
 commandProvenance = [{ name: "skill:wrong-owner", source: "skill", path: source }];
 await runner.emitToolCall(call);
 await runner.emitToolResult(receipt);
 const first = ledger.events(b).find(row => row.kind === "read");
 assert(first); assert.equal(first.data.skill, "review"); assert.equal(first.data.source, source); assert.equal(first.data.section, "entry");
 assert(first.agent.startsWith("sub:"));
 commandProvenance = [{ name: "skill:review", source: "skill", path: source }];
 await runner.emitToolCall(call);
 await runner.emitToolResult({ ...receipt, content: [{ type: "text", text: "duplicate replacement" }] });
 assert.deepEqual(ledger.events(b).filter(row => row.kind === "read"), [first]);
 // A same-turn move must not attribute subsequent filesystem reads to the old registration.
 const moved = b + "/moved/SKILL.md";
 commandProvenance = [{ name: "skill:review", source: "skill", path: moved }];
 for (const path of [source, moved]) {
  const input = { path }, toolCallId = "file:" + path;
  await runner.emitToolCall({ ...call, input, toolCallId });
  await runner.emitToolResult({ ...receipt, input, toolCallId, details: { resolvedPath: path, meta: { source: { type: "path", value: path } } } });
 }
 const reads = ledger.events(b).filter(row => row.kind === "read");
 assert.deepEqual(reads.map(row => row.data.source), [source, moved]);
 await runner.emitToolCall({ ...call, toolCallId: "read-pending" });
 const closedBefore = closed.size;
 await sub.dispose(); sub = undefined;
 assert.equal(closed.size, closedBefore + 1, "Subagent shutdown closes its owned SQLite connection");
 await runner.emitToolResult({ ...receipt, toolCallId: "read-pending" });
 assert.deepEqual(ledger.events(b).filter(row => row.kind === "read"), reads);
 const exported = statisticsSnapshot(dbPath, b);
 assert.deepEqual(exported.events, ledger.events(b));
 assert(ledger.summary(b).includes("Reads: 1 entry, 0 reference"));
 assert.deepEqual(errors, []);
} finally {
 await main?.dispose(); await sub?.dispose(); ledger.close();
}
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
