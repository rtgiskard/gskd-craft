import { createHash, randomUUID } from "node:crypto";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import { stat } from "node:fs/promises";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { StatsStore, summarize, type StatsEvent } from "./skill-stats-core";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const clean = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ");
const help = "/gskd-insights [--all] [skill] [--since YYYY-MM-DD]\n/gskd-insights feedback [+|-] [--skill NAME] <text>\n/gskd-insights feedback list [skill]\n/gskd-insights feedback confirm|reject <analysis-id>:<index>";

interface Candidate { skill: string; text: string; evidence: string[] }

/** Use host provenance, never a marker that ordinary file contents can imitate. */
export async function identifySkillRead(input: string, details: unknown, commands: { name: string; path?: string }[]) {
	if (!object(details) || details.isDirectory === true) return undefined;
	const meta = object(details.meta) && object(details.meta.source) ? details.meta.source : undefined;
	const target = typeof details.resolvedPath === "string" ? details.resolvedPath : meta?.type === "path" && typeof meta.value === "string" ? meta.value : undefined;
	if (!target || !isAbsolute(target)) return undefined;
	const internal = meta?.type === "internal" && typeof meta.value === "string" && meta.value.startsWith("skill://") ? meta.value : undefined;
	const uri = internal ? InternalUrlRouter.instance().split(internal).path : undefined;
	let command: (typeof commands)[number] | undefined;
	let specificity = -1;
	for (const candidate of commands) {
		if (!candidate.path) continue;
		if (uri) {
			const name = candidate.name.replace(/^skill:/, "");
			if ((uri === `skill://${name}` || uri.startsWith(`skill://${name}/`)) && name.length > specificity) {
				command = candidate; specificity = name.length;
			}
		} else {
			if (candidate.path === target) { command = candidate; break; }
			const directory = dirname(candidate.path);
			const part = relative(directory, target);
			if (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`) && directory.length > specificity) {
				command = candidate; specificity = directory.length;
			}
		}
	}
	if (command?.path) return { skill: command.name.replace(/^skill:/, ""), source: command.path, file: input, section: target === command.path ? "entry" : "reference" };
	if (!uri) return undefined;
	const parts = uri.slice(8).split("/").filter(Boolean).map(part => decodeURIComponent(part));
	const candidates: { skill: string; source: string; file: string; section: string }[] = [];
	for (let count = 1; count <= Math.min(parts.length, 2); count++) {
		const tail = parts.slice(count).join(sep) || "SKILL.md";
		if (!target.endsWith(`${sep}${tail}`)) continue;
		const source = join(target.slice(0, -tail.length), "SKILL.md");
		try {
			if ((await stat(source)).isFile()) candidates.push({ skill: parts.slice(0, count).join("/"), source, file: input, section: target === source ? "entry" : "reference" });
		} catch (error) {
			if (!object(error) || !["ENOENT", "ENOTDIR"].includes(String(error.code))) throw error;
		}
	}
	// Multiple possible owners are not enough evidence to assign responsibility.
	return candidates.length === 1 ? candidates[0] : undefined;
}

export default function skillInsights(pi: ExtensionAPI): void {
	let store: StatsStore | undefined;
	const reads = new Map<string, { row: StatsEvent; commands: { name: string; path?: string }[]; sessionFile: string | null }>();
	let stopped = false;
	const db = () => store ??= new StatsStore(join(getAgentDir(), "gskd-skill-insights.sqlite"));
	const event = (ctx: ExtensionContext, kind: StatsEvent["kind"], data: Record<string, unknown>, id = randomUUID()): StatsEvent => ({
		id, kind, at: Date.now(), cwd: ctx.cwd, session: ctx.sessionManager.getSessionId(), agent: `${ctx.agent.kind}:${ctx.agent.id}`,
		branch: ctx.sessionManager.getLeafId(), data,
	});
	function save(ctx: ExtensionContext, row: StatsEvent): boolean {
		try { db().record(row); return true; }
		catch (error) { ctx.ui.notify(`Skill insights storage gap: ${String(error)}`, "warning"); return false; }
	}
	function restore(ctx: ExtensionContext) {
		stopped = false;
		reads.clear();
		if (ctx.agent.kind !== "main") return;
		const skills = pi.getCommands().filter(command => command.source === "skill").map(command => ({ skill: command.name.replace(/^skill:/, ""), source: command.path ?? "unknown" }));
		const model = ctx.models.current();
		save(ctx, event(ctx, "availability", { skills, basis: "registered-skill-commands", promptVisible: "unknown", model: model ? `${model.provider}/${model.id}` : null }));
	}
	pi.on("session_start", (_event, ctx) => { if (ctx.agent.kind === "main") restore(ctx); });
	for (const name of ["session_switch", "session_branch", "session_tree"] as const) pi.on(name, (_event, ctx) => { if (ctx.agent.kind === "main") restore(ctx); });
	pi.on("session_shutdown", () => {
		stopped = true;
		reads.clear();
		store?.close();
		store = undefined;
	});
	pi.on("tool_call", (call, ctx) => {
		if (stopped || call.toolName !== "read") return;
		const key = `${ctx.agent.kind}:${ctx.agent.id}:${call.toolCallId}`;
		if (!reads.has(key)) reads.set(key, { row: event(ctx, "read", {}, `read:${ctx.sessionManager.getSessionId()}:${key}`),
			commands: pi.getCommands().filter(command => command.source === "skill"), sessionFile: ctx.sessionManager.getSessionFile() ?? null });
	});
	pi.on("tool_result", async (result, ctx) => {
		const key = `${ctx.agent.kind}:${ctx.agent.id}:${result.toolCallId}`;
		const invocation = reads.get(key);
		reads.delete(key);
		if (!invocation || stopped || result.toolName !== "read" || result.isError || typeof result.input.path !== "string") return;
		const identity = await identifySkillRead(result.input.path, result.details, invocation.commands);
		if (!identity || stopped) return;
		const text = result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
		save(ctx, { ...invocation.row, at: Date.now(), data: { ...identity, range: result.input.path, version: hash(text), versionBasis: "returned-content",
			bytes: Buffer.byteLength(text), origin: "tool-result", sessionFile: invocation.sessionFile } });
	});
	pi.registerCommand("gskd-insights", {
		description: "Inspect local skill usage and record feedback",
		handler: async (args, ctx) => {
			try {
				const tokens = [...args.matchAll(/\S+/g)];
				const words = tokens.map(token => token[0]);
				if (words[0] === "help" || words[0] === "--help") { ctx.ui.notify(help, "info"); return; }
				if (words[0] === "feedback") {
					if (words[1] === "list") {
						const rows = db().events(ctx.cwd);
						const lines = rows.flatMap(row => {
							if (row.kind === "feedback") return !words[2] || row.data.skill === words[2] ? [`${row.id} [${row.data.origin}; ${row.data.decision ?? "confirmed"}] ${row.data.skill}: ${row.data.text}`] : [];
							if (row.kind !== "analysis" || row.data.status !== "completed" || !Array.isArray(row.data.candidates)) return [];
							return (row.data.candidates as Candidate[]).flatMap((candidate, index) => !words[2] || candidate.skill === words[2] ? [`${row.id}:${index} [model candidate] ${candidate.skill}: ${candidate.text} | ${candidate.evidence.join(", ")}`] : []);
						});
						ctx.ui.notify(clean(lines.join("\n")) || "No feedback records.", "info"); return;
					}
					if (words[1] === "confirm" || words[1] === "reject") {
						const match = words[2]?.match(/^(.+):(\d+)$/);
						if (!match || words.length !== 3) throw new Error(help);
						const analysis = db().events(ctx.cwd).find(row => row.id === match[1] && row.kind === "analysis" && row.data.status === "completed");
						const index = Number(match[2]);
						const candidate = (analysis?.data.candidates as Candidate[] | undefined)?.[index];
						if (!candidate) throw new Error("Candidate not found in this project");
						if (save(ctx, event(ctx, "feedback", { ...candidate, origin: "model", confirmed: words[1] === "confirm", decision: words[1], candidateId: `${analysis!.id}:${index}`, evidenceSession: analysis!.session }))) ctx.ui.notify(`Candidate ${words[1]}ed.`, "info");
						return;
					}
					const polarity = words[1] === "+" ? "positive" : words[1] === "-" ? "problem" : "unknown";
					const branchIds = new Set(ctx.sessionManager.getBranch().map(entry => entry.id));
					const nearby = db().events(ctx.cwd).filter(row => row.session === ctx.sessionManager.getSessionId() && row.kind === "read" && (row.branch === null || branchIds.has(row.branch)))
						.slice(-5).map(row => ({ id: row.id, skill: row.data.skill, source: row.data.source, version: row.data.version }));
					let offset = polarity === "unknown" ? 1 : 2;
					const explicit = words[offset] === "--skill";
					const named = explicit ? words[offset + 1] : undefined;
					if (explicit && !named) throw new Error(help);
					if (explicit) offset += 2;
					const prefix = tokens[offset - 1]!;
					// Consume one command separator; all remaining feedback bytes are evidence.
					const text = args.slice(prefix.index! + prefix[0].length + 1);
					if (!text.trim()) throw new Error(help);
					const suggestions = new Map(nearby.map(read => [JSON.stringify([read.skill, read.source]), read]));
					const suggestion = suggestions.size === 1 ? [...suggestions.values()][0] : undefined;
					const skill = named ?? (suggestion ? String(suggestion.skill) : "unknown");
					const source = suggestion?.skill === skill && typeof suggestion.source === "string" ? suggestion.source : undefined;
					if (save(ctx, event(ctx, "feedback", { skill, ...(source ? { source, sourceBasis: "nearby-read" } : {}), text, origin: "explicit", confirmed: true, attribution: explicit ? "user" : "suggested", polarity, category: "unknown", nearby, sessionFile: ctx.sessionManager.getSessionFile() ?? null }))) ctx.ui.notify("Feedback saved locally.", "info");
					return;
				}
				let all = false; let since = 0; let skill: string | undefined;
				for (let index = 0; index < words.length; index++) {
					const word = words[index]!;
					if (word === "--all") all = true;
					else if (word === "--since") { since = Date.parse(words[++index] ?? ""); if (!Number.isFinite(since)) throw new Error("Invalid --since date"); }
					else if (word.startsWith("--") || skill) throw new Error(help);
					else skill = word;
				}
				let rows = db().events(all ? undefined : ctx.cwd).filter(row => row.at >= since);
				if (skill) rows = rows.filter(row => row.data.skill === skill || row.kind === "analysis").map(row => row.kind === "analysis" && Array.isArray(row.data.candidates) ? { ...row, data: { ...row.data, candidates: row.data.candidates.map(candidate => object(candidate) && candidate.skill === skill ? candidate : null) } } : row);
				ctx.ui.notify(clean(summarize(rows)), "info");
			} catch (error) { ctx.ui.notify(clean(String(error)), "error"); }
		},
	});
}
