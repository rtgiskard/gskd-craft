import { spawn } from "node:child_process";
import { sessionHeaderFromPrefix } from "@oh-my-pi/pi-coding-agent/session/session-header-id";
import { constants } from "node:fs";
import { chmod, type FileHandle, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { statisticsSnapshot, type StatisticsSnapshot } from "./skill-stats-core";

export interface ExportOptions {
	sourceDir: string;
	cwd: string;
	outputDir: string;
	all?: boolean;
	statsOnly?: boolean;
	/** Explicit host --session-dir, including directories outside the agent root. */
	sessionDir?: string;
	signal?: AbortSignal;
}

export interface ExportResult {
	archive?: string;
	files: number;
	message: string;
	warnings: string[];
}

interface SourceFile { path: string; root: string; member: string; transcript?: boolean }
interface Session extends SourceFile { id: string; cwd: string; parent?: string }
interface InventoryFile { path: string; bytes: number; sha256: string }

const digest = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const codeIs = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException)?.code === code;
const within = (root: string, path: string): boolean => {
	const part = relative(root, path);
	return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
};

async function canonical(path: string): Promise<string> {
	try { return await realpath(path); }
	catch (error) {
		if (!codeIs(error, "ENOENT")) throw error;
		const absolute = resolve(path);
		const parent = dirname(absolute);
		return parent === absolute ? absolute : join(await canonical(parent), relative(parent, absolute));
	}
}

/** Never dereference links discovered inside an explicitly selected source root. */
async function assertContained(root: string, path: string): Promise<void> {
	if (!within(root, path)) throw new Error(`Export source escapes its root: ${path}`);
	let current = root;
	for (const part of relative(root, path).split(sep).filter(Boolean)) {
		current = join(current, part);
		if ((await lstat(current)).isSymbolicLink()) throw new Error(`Export refuses symbolic link: ${current}`);
	}
	if (!within(root, await realpath(path))) throw new Error(`Export source escapes its root: ${path}`);
}

/** Read only the bytes present at open, not an actively growing transcript's future tail. */
async function snapshot(file: SourceFile, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	await assertContained(file.root, file.path);
	const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error(`Export source is not a regular file: ${file.path}`);
		const bytes = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < bytes.length) {
			signal?.throwIfAborted();
			const result = await handle.read(bytes, offset, bytes.length - offset, offset);
			if (!result.bytesRead) throw new Error(`Export source was truncated during snapshot: ${file.path}`);
			offset += result.bytesRead;
		}
		const after = await handle.stat();
		const current = await lstat(file.path);
		if (after.size < stat.size || (after.size === stat.size && after.mtimeMs !== stat.mtimeMs)
			|| current.ino !== stat.ino || current.dev !== stat.dev) {
			throw new Error(`Export source changed during snapshot; try again after writes settle: ${file.path}`);
		}
		await assertContained(file.root, file.path);
		if (!file.transcript) return bytes;
		// The host persists one newline-terminated event at a time. A partial last
		// write is not an event, even when its prefix happens to parse as JSON.
		return bytes.subarray(0, bytes.lastIndexOf(10) + 1);
	} finally { await handle.close(); }
}

// Discovery reads through the checked file descriptor. Staging must parse the
// snapshot's own header, not reuse a result that could predate a rewrite.
async function headerPrefix(source: FileHandle | Buffer) {
	const size = Buffer.isBuffer(source) ? source.length : (await source.stat()).size;
	for (const limit of [16 * 1024, 1024 * 1024]) {
		let bytes: Buffer;
		if (Buffer.isBuffer(source)) {
			bytes = source.subarray(0, limit);
		} else {
			bytes = Buffer.allocUnsafe(Math.min(size, limit));
			let offset = 0;
			while (offset < bytes.length) {
				const { bytesRead } = await source.read(bytes, offset, bytes.length - offset, offset);
				if (!bytesRead) break;
				offset += bytesRead;
			}
			bytes = bytes.subarray(0, offset);
		}
		const prefix = sessionHeaderFromPrefix(bytes);
		// A parseable final object without its newline is still an in-flight write.
		if (prefix && bytes.indexOf(10, prefix.end) !== -1) return prefix;
		if (bytes.length < limit || size <= limit) return undefined;
	}
}

async function sessionHeader(file: SourceFile): Promise<Session | undefined> {
	await assertContained(file.root, file.path);
	const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const prefix = await headerPrefix(handle);
		if (!prefix) return undefined;
		const { id, cwd, parentSession } = prefix.header;
		if (typeof cwd !== "string") throw new Error(`Invalid session header: ${file.path}`);
		return { ...file, transcript: true, id, cwd: await canonical(cwd), parent: typeof parentSession === "string" ? parentSession : undefined };
	} finally { await handle.close(); }
}

/** Historical names are lineage keys, never paths to open or add to the archive. */
function historicalSessionPaths(header: { previousSessionFiles?: string[] }, file: SourceFile): string[] {
	if (!Array.isArray(header.previousSessionFiles)) return [];
	const paths = new Set<string>();
	for (const previous of header.previousSessionFiles) {
		// Host bucket moves retain the transcript filename. Ignore untrusted aliases
		// outside this selected storage root or belonging to another transcript.
		if (typeof previous !== "string" || !isAbsolute(previous) || basename(previous) !== basename(file.path)) continue;
		const path = resolve(previous);
		if (path !== file.root && within(file.root, path) && path.endsWith(".jsonl")) paths.add(path);
	}
	return [...paths];
}

async function discoverSessions(sessionsRoot: string, sessionDir?: string): Promise<Session[]> {
	const sessions: Session[] = [];
	let covered = false;
	async function directory(path: string, root: string, prefix: string): Promise<void> {
		if (path === sessionDir) covered = true;
		let entries;
		try { entries = await readdir(path, { withFileTypes: true }); }
		catch (error) { if (codeIs(error, "ENOENT")) return; throw error; }
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const child = join(path, entry.name);
			if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				const header = await sessionHeader({ path: child, root, member: `${prefix}/${relative(root, child).split(sep).join("/")}` });
				if (header) sessions.push(header);
			} else if (path === sessionsRoot && entry.isDirectory()) {
				// Only project buckets here; child transcripts are captured with the
				// selected session's artifacts, not mistaken for project roots.
				try { await lstat(`${child}.jsonl`); }
				catch (error) {
					if (!codeIs(error, "ENOENT")) throw error;
					await directory(child, root, prefix);
				}
			} else if (entry.isSymbolicLink() && entry.name.endsWith(".jsonl")) {
				throw new Error(`Export refuses symbolic link: ${child}`);
			}
		}
	}
	await directory(sessionsRoot, sessionsRoot, "sessions");
	// The host normally returns a project bucket already visited above.
	if (sessionDir && !covered) {
		if (within(sessionsRoot, sessionDir)) await directory(sessionDir, sessionsRoot, "sessions");
		else await directory(sessionDir, sessionDir, `sessions-custom/${digest(sessionDir).slice(0, 12)}`);
	}
	return sessions;
}

async function collectFiles(session: Session): Promise<SourceFile[]> {
	const files: SourceFile[] = [session];
	async function artifacts(path: string, root: string, member: string): Promise<void> {
		let entries;
		try { await assertContained(root, path); entries = await readdir(path, { withFileTypes: true }); }
		catch (error) { if (codeIs(error, "ENOENT")) return; throw error; }
		for (const entry of entries) {
			// Host atomic-publish temporaries are dotfiles, not completed artifacts.
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const child = join(path, entry.name);
			const childMember = `${member}/${entry.name}`;
			if (entry.isSymbolicLink()) throw new Error(`Export refuses symbolic link: ${child}`);
			if (entry.isDirectory()) await artifacts(child, root, childMember);
			else if (entry.isFile()) {
				const file: SourceFile = { path: child, root, member: childMember };
				const transcript = child.endsWith(".jsonl") ? await sessionHeader(file) : undefined;
				files.push(transcript ?? file);
			}
			else throw new Error(`Export source is not a regular file: ${child}`);
		}
	}
	await artifacts(session.path.slice(0, -6), session.root, session.member.slice(0, -6));
	return files.sort((a, b) => a.member.localeCompare(b.member));
}

async function scanTranscript(bytes: Buffer, path: string, hashes: Set<string>) {
	const prefix = await headerPrefix(bytes);
	if (!prefix) throw new Error(`Invalid session header: ${path}`);
	// References occur inside persisted JSON values, not arbitrary prose that
	// happens to mention the prefix. Source paths and file:// links are not read.
	const visit = (value: unknown): void => {
		if (typeof value === "string" && /^blob:sha256:[a-f0-9]{64}$/.test(value)) hashes.add(value.slice(12));
		else if (Array.isArray(value)) for (const item of value) visit(item);
		else if (value && typeof value === "object") for (const item of Object.values(value)) visit(item);
	};
	visit(prefix.header);
	for (let start = prefix.end; start < bytes.length;) {
		const end = bytes.indexOf(10, start);
		const line = bytes.toString("utf8", start, end);
		start = end + 1;
		if (!line.trim()) continue;
		let record: unknown;
		try { record = JSON.parse(line); }
		catch { throw new Error(`Malformed complete JSONL event in ${path}`); }
		visit(record);
	}
	return prefix.header;
}

async function command(binary: string, args: string[], signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	const { promise, resolve: accept, reject } = Promise.withResolvers<void>();
	const child = spawn(binary, args, { stdio: ["ignore", "ignore", "pipe"], signal });
	let stderr = "";
	let failure: Error | undefined;
	child.stderr.on("data", chunk => { if (stderr.length < 4096) stderr += String(chunk).slice(0, 4096 - stderr.length); });
	child.once("error", error => { failure = codeIs(error, "ENOENT")
		? new Error(`Session export requires '${binary}' on PATH; install it before exporting.`) : error; });
	child.once("close", code => {
		if (failure) reject(failure);
		else if (code === 0) accept();
		else reject(new Error(`${binary} failed (${code}): ${stderr.trim()}`));
	});
	await promise;
}

/** Local snapshots of persisted sessions and skill statistics. */
export async function exportSessions(options: ExportOptions): Promise<ExportResult> {
	const { signal } = options;
	signal?.throwIfAborted();
	const source = await realpath(options.sourceDir);
	const cwd = await canonical(options.cwd);
	const sessionsRoot = join(source, "sessions");
	const custom = !options.statsOnly && options.sessionDir ? await realpath(options.sessionDir) : undefined;
	const external = custom && !within(sessionsRoot, custom) ? custom : undefined;
	const output = resolve(options.outputDir);
	// Staging must never become an artifact of the export currently being read.
	if (within(sessionsRoot, await canonical(output)) || (external && within(external, await canonical(output)))) {
		throw new Error("Export output directory must be outside session storage.");
	}
	let staging: string | undefined;
	try {
		const candidates = options.statsOnly ? [] : await discoverSessions(sessionsRoot, custom);
		const selected = candidates.filter(session => options.all || session.cwd === cwd);
		// Resolve descendants by either persisted parent ID or transcript path.
		const children = new Map<string, Session[]>();
		for (const session of candidates) {
			if (!session.parent) continue;
			for (const key of new Set([session.parent, resolve(session.parent)])) {
				const group = children.get(key);
				if (group) group.push(session);
				else children.set(key, [session]);
			}
		}
		const files: SourceFile[] = [];
		const collected = new Set<string>();
		async function enqueue(session: Session): Promise<void> {
			if (collected.has(session.path)) return;
			for (const file of await collectFiles(session)) {
				if (collected.has(file.path)) continue;
				collected.add(file.path);
				files.push(file);
			}
		}
		async function descendants(key: string): Promise<void> {
			const group = children.get(key);
			if (!group) return;
			children.delete(key);
			for (const session of group) await enqueue(session);
		}
		async function sourceSession(path: string): Promise<Session> {
			const root = within(sessionsRoot, path) ? sessionsRoot : external && within(external, path) ? external : undefined;
			if (!root || !path.endsWith(".jsonl")) throw new Error(`Seance source is outside available session storage: ${path}`);
			const prefix = root === sessionsRoot ? "sessions" : `sessions-custom/${digest(root).slice(0, 12)}`;
			// sessionHeader refuses symlinks and verifies containment before opening.
			const session = await sessionHeader({ path, root, member: `${prefix}/${relative(root, path).split(sep).join("/")}` });
			if (!session) throw new Error(`Invalid seance source session: ${path}`);
			return session;
		}
		for (const session of selected) await enqueue(session);
		await mkdir(output, { recursive: true, mode: 0o700 });
		staging = await mkdtemp(join(output, ".gskd-export-"));
		const payload = join(staging, "payload");
		await mkdir(payload, { mode: 0o700 });
		const inventory: InventoryFile[] = [];
		const blobs = new Set<string>();
		async function stageBytes(member: string, bytes: Buffer): Promise<void> {
			const sha256 = digest(bytes);
			if (member.startsWith("blobs/") && sha256 !== member.slice(6)) {
				throw new Error(`Referenced blob does not match its SHA-256 address: ${member}`);
			}
			inventory.push({ path: member, bytes: bytes.length, sha256 });
			const destination = join(payload, member);
			await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
			await writeFile(destination, bytes, { mode: 0o600 });
		}
		async function stage(file: SourceFile): Promise<void> {
			const bytes = await snapshot(file, signal);
			if (file.transcript) {
				const header = await scanTranscript(bytes, file.path, blobs);
				await descendants(header.id);
				await descendants(file.path);
				for (const path of historicalSessionPaths(header, file)) await descendants(path);
				if ("seanceSource" in header && typeof header.seanceSource === "string") {
					const dependencyPath = resolve(header.seanceSource);
					if (!collected.has(dependencyPath)) await enqueue(await sourceSession(dependencyPath));
				}
			}
			await stageBytes(file.member, bytes);
		}
		for (const file of files) await stage(file);
		for (const hash of [...blobs].sort()) await stage({ path: join(source, "blobs", hash), root: source, member: `blobs/${hash}` });
		const warnings: string[] = [];
		let statistics: StatisticsSnapshot | undefined;
		try {
			const database = join(source, "gskd-skill-insights.sqlite");
			// SQLite sidecars obey the same no-link boundary as the database.
			for (const path of [database, `${database}-wal`, `${database}-shm`]) {
				try {
					await assertContained(source, path);
					if (!(await lstat(path)).isFile()) throw new Error(`Export source is not a regular file: ${path}`);
				} catch (error) { if (!codeIs(error, "ENOENT")) throw error; }
			}
			signal?.throwIfAborted();
			// Statistics use the host's recorded cwd identity, which may be a symlink.
			statistics = statisticsSnapshot(database, options.all ? undefined : options.cwd);
		} catch (error) {
			signal?.throwIfAborted();
			warnings.push(`Statistics omitted: ${error instanceof Error ? error.message : String(error)}`);
		}
		signal?.throwIfAborted();
		if (!inventory.length && !statistics?.events.length) {
			return { files: 0, warnings, message: "No session files or statistics available to export." };
		}
		if (statistics) await stageBytes("statistics.json", Buffer.from(JSON.stringify(statistics, null, 2) + "\n"));
		const count = inventory.length;
		const created = new Date();
		const createdAt = created.toISOString();
		const pad = (value: number) => String(value).padStart(2, "0");
		const localTime = `${created.getFullYear()}${pad(created.getMonth() + 1)}${pad(created.getDate())}-${pad(created.getHours())}${pad(created.getMinutes())}${pad(created.getSeconds())}`;
		const batchId = randomBytes(4).toString("hex");
		await writeFile(join(payload, "manifest.json"), JSON.stringify({
			version: 1, batchId, createdAt,
			sourceDir: source, sessionDir: external, scope: options.all ? "all" : "project", cwd,
			warnings,
			snapshot: (options.statsOnly ? "" : "Session logs contain complete newline-terminated persisted events; ordinary artifacts retain their original bytes. In-flight unpersisted messages are not included.")
				+ (statistics ? `${options.statsOnly ? "" : " "}Statistics contain persisted events from a logical database snapshot; no analysis was triggered.` : ""),
			files: inventory,
		}, null, 2) + "\n", { mode: 0o600 });
		for (const tool of ["tar", "zstd"]) {
			if (!Bun.which(tool, { PATH: process.env.PATH })) throw new Error(`Session export requires '${tool}' on PATH; install it before exporting.`);
		}
		const compressed = join(staging, "snapshot.tar.zst");
		await command("tar", ["--zstd", "-cf", compressed, "-C", payload, "."], signal);
		signal?.throwIfAborted();
		await chmod(compressed, 0o600);
		const filename = `omp-export_${localTime}_${batchId}.tar.zst`;
		const archive = join(output, filename);
		signal?.throwIfAborted();
		await rename(compressed, archive);
		return { archive, files: count, warnings, message: `Exported ${count} files to ${archive}` };
	} finally {
		if (staging) await rm(staging, { recursive: true, force: true });
	}
}
