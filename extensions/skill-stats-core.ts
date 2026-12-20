import { Database } from "bun:sqlite";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

export type StatsEvent = {
	id: string;
	kind: "read" | "availability" | "feedback" | "analysis";
	at: number;
	cwd: string;
	session: string;
	agent: string;
	branch: string | null;
	data: Record<string, unknown>;
};

type EventRow = Omit<StatsEvent, "data"> & { data: string };
export interface StatisticsSnapshot { version: 1; events: StatsEvent[] }

const eventColumns = "id, kind, at, cwd, session, agent, branch, data";

// Existing events tables already persist insertion order in SQLite's rowid.
// Retain that order for timestamp ties in both live reads and exported snapshots.
function readEvents(db: Database, cwd?: string): StatsEvent[] {
	const rows = cwd === undefined
		? db.query<EventRow, []>(`SELECT ${eventColumns} FROM events ORDER BY at, rowid`).all()
		: db.query<EventRow, [string]>(`SELECT ${eventColumns} FROM events WHERE cwd = ? ORDER BY at, rowid`).all(cwd);
	return rows.map(row => ({ ...row, data: JSON.parse(row.data) as Record<string, unknown> }));
}

/** A shared durable log: deduplication belongs to SQLite, not a process-local cache. */
export class StatsStore {
	private readonly db: Database;

	constructor(path: string) {
		const directory = dirname(path);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		// Create privately before SQLite can open the database or its WAL sidecars.
		const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
		try {
			if (!fstatSync(fd).isFile()) throw new Error(`Statistics database is not a regular file: ${path}`);
			fchmodSync(fd, 0o600);
		} finally { closeSync(fd); }
		const db = new Database(path, { readwrite: true, create: false });
		try {
			db.exec("PRAGMA busy_timeout = 0;");
			// Concurrent first opens can fail the WAL lock upgrade without invoking busy_timeout.
			const deadline = performance.now() + 5000;
			for (;;) {
				try { db.exec("PRAGMA journal_mode = WAL"); break; }
				catch (error) {
					const remaining = deadline - performance.now();
					if (remaining <= 0 || !(error instanceof Error && "code" in error &&
						(error.code === "SQLITE_BUSY" || error.code === "SQLITE_BUSY_RECOVERY"))) throw error;
					Bun.sleepSync(Math.min(10, remaining));
				}
			}
			db.exec(`
				PRAGMA busy_timeout = 5000;
				PRAGMA synchronous = FULL;
				CREATE TABLE IF NOT EXISTS events (
					id TEXT PRIMARY KEY NOT NULL,
					kind TEXT NOT NULL CHECK (kind IN ('read', 'availability', 'feedback', 'analysis')),
					at REAL NOT NULL,
					cwd TEXT NOT NULL,
					session TEXT NOT NULL,
					agent TEXT NOT NULL,
					branch TEXT,
					data TEXT NOT NULL
				);
				CREATE INDEX IF NOT EXISTS events_cwd_at ON events (cwd, at, id);
				CREATE INDEX IF NOT EXISTS reads_by_session ON events (cwd, session, at) WHERE kind = 'read';
			`);
			// SQLite inherits database permissions for newly created WAL/SHM files;
			// also tighten sidecars left by an older, less-private writer.
			for (const suffix of ["-wal", "-shm"]) {
				try { chmodSync(path + suffix, 0o600); }
				catch (error) {
					if (!(error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
				}
			}
			this.db = db;
		} catch (error) { db.close(); throw error; }
	}

	close(): void { this.db.close(); }

	record(event: StatsEvent): void {
		this.db.query(`INSERT INTO events (${eventColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO NOTHING`).run(event.id, event.kind, event.at, event.cwd,
			event.session, event.agent, event.branch, JSON.stringify(event.data));
	}

	events(cwd?: string): StatsEvent[] { return readEvents(this.db, cwd); }

	observations(cwd: string | undefined, since: number, skill?: string, feedbackOnly = false): StatsEvent[] {
		const filters = ["at >= ?", "(kind != 'feedback' OR json_extract(data, '$.origin') = 'explicit')",
			feedbackOnly ? "kind = 'feedback'" : "kind != 'analysis'"];
		const args: (string | number)[] = [since];
		if (cwd !== undefined) { filters.push("cwd = ?"); args.push(cwd); }
		if (skill) { filters.push("json_extract(data, '$.skill') = ?"); args.push(skill); }
		return this.db.query<EventRow, (string | number)[]>(`SELECT ${eventColumns} FROM events WHERE ${filters.join(" AND ")} ORDER BY at, rowid`)
			.all(...args).map(row => ({ ...row, data: JSON.parse(row.data) }));
	}

	summary(cwd?: string, since = 0, skill?: string): string {
		return summarize(this.observations(cwd, since, skill));
	}

	nearbyReads(cwd: string, session: string, branches: Set<string>) {
		const rows = this.db.query<Pick<EventRow, "id" | "branch" | "data">, [string, string]>(
			`SELECT id, branch, data FROM events WHERE cwd = ? AND session = ? AND kind = 'read' ORDER BY at DESC, rowid DESC`);
		const recent = [];
		for (const row of rows.iterate(cwd, session)) {
			if (row.branch !== null && !branches.has(row.branch)) continue;
			const { skill, source, version } = JSON.parse(row.data);
			recent.push({ id: row.id, skill, source, version });
			if (recent.length === 5) break;
		}
		return recent.reverse();
	}
}

/** Query the live WAL through SQLite; never create a missing source or copy DB files. */
export function statisticsSnapshot(path: string, cwd?: string): StatisticsSnapshot {
	try {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Statistics database is not a regular file: ${path}`);
	} catch (error) {
		if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return { version: 1, events: [] };
		throw error;
	}
	const db = new Database(path, { readonly: true, create: false });
	try {
		db.exec("PRAGMA busy_timeout = 5000;");
		return { version: 1, events: readEvents(db, cwd) };
	} finally { db.close(); }
}

type SkillGroup = {
	skill: string;
	source: string;
	entries: number;
	references: number;
	sessions: Map<string, number>;
	files: Map<string, { file: string; version: string; section: string; reads: number; bytes: number }>;
	lastRead?: number;
	explicit: string[];
};

/** Observed reads and attributed feedback only; read counts are not success scores. */
function summarize(events: StatsEvent[]): string {
	const groups = new Map<string, SkillGroup>();
	const sessions = new Set<string>();
	let availability = 0;
	function group(data: Record<string, unknown>): SkillGroup | undefined {
		if (typeof data.skill !== "string" || !data.skill) return undefined;
		const source = typeof data.source === "string" ? data.source : "unknown source";
		const key = JSON.stringify([data.skill, source]);
		let value = groups.get(key);
		if (!value) {
			value = { skill: data.skill, source, entries: 0, references: 0, sessions: new Map(), files: new Map(), explicit: [] };
			groups.set(key, value);
		}
		return value;
	}
	for (const event of events) {
		sessions.add(event.session);
		if (event.kind === "read") {
			const target = group(event.data);
			if (!target) continue;
			if (event.data.section === "entry") target.entries++;
			else if (event.data.section === "reference") target.references++;
			target.sessions.set(event.session, (target.sessions.get(event.session) ?? 0) + 1);
			if (typeof event.data.file === "string") {
				const version = typeof event.data.version === "string" ? event.data.version : "unknown version";
				const section = event.data.section === "reference" ? "Reference" : "Entry";
				const key = JSON.stringify([event.data.file, version, section]);
				let file = target.files.get(key);
				if (!file) {
					file = { file: event.data.file, version, section, reads: 0, bytes: 0 };
					target.files.set(key, file);
				}
				file.reads++;
				if (typeof event.data.bytes === "number" && Number.isFinite(event.data.bytes) && event.data.bytes >= 0) file.bytes += event.data.bytes;
			}
			target.lastRead = Math.max(target.lastRead ?? -Infinity, event.at);
		} else if (event.kind === "feedback") {
			if (typeof event.data.text === "string") group(event.data)?.explicit.push(event.data.text);
		} else availability++;
	}
	const lines = ["Skill insights", `Events: ${events.length}; unique sessions: ${sessions.size}; availability observations: ${availability}`];
	if (!groups.size) lines.push("No skill reads or attributed feedback recorded.");
	for (const item of [...groups.values()].sort((a, b) => a.skill.localeCompare(b.skill) || a.source.localeCompare(b.source))) {
		let repeatedSessions = 0;
		let repeatReads = 0;
		for (const count of item.sessions.values()) {
			if (count > 1) { repeatedSessions++; repeatReads += count - 1; }
		}
		lines.push("", `${item.skill} [${item.source}]`,
			`  Reads: ${item.entries} entry, ${item.references} reference; unique sessions: ${item.sessions.size}`,
			`  Last read: ${item.lastRead === undefined ? "never" : new Date(item.lastRead).toISOString()}`,
			`  Explicit feedback: ${item.explicit.length}`,
			`  Repeated sessions: ${repeatedSessions}; repeat reads: ${repeatReads}`);
		for (const file of [...item.files.values()].sort((a, b) => a.file.localeCompare(b.file) || a.version.localeCompare(b.version))) {
			lines.push(`  ${file.section}: ${file.file}; version: ${file.version}; reads: ${file.reads}; returned bytes: ${file.bytes}`);
		}
		for (const text of item.explicit) lines.push(`  Explicit: ${text}`);
	}
	lines.push("", "Reads are observations, not evidence of skill success.");
	return lines.join("\n");
}
