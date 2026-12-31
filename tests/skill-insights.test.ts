import { describe, expect, test } from "bun:test";
import { identifySkillRead } from "../extensions/skill-insights";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

describe("skill read ownership", () => {
	test("checkout reads retain the linked registration without guessing between aliases or copies", async () => {
		const root = await mkdtemp(join(tmpdir(), "gskd-linked-"));
		try {
			const checkout = join(root, "checkout");
			const entry = join(checkout, "SKILL.md");
			const reference = join(checkout, "references", "example.md");
			await mkdir(dirname(reference), { recursive: true });
			await writeFile(entry, "# Review");
			await writeFile(reference, "# Example");
			await symlink(checkout, join(root, "plugin"));
			const source = join(root, "plugin", "SKILL.md");
			const commands = [{ name: "skill:review", path: source }];
			const read = (file: string) => identifySkillRead(file, { resolvedPath: file }, commands);
			expect(await read(entry)).toMatchObject({ skill: "review", source, section: "entry" });
			expect(await read(reference)).toMatchObject({ skill: "review", source, section: "reference" });
			const copy = join(root, "SKILL.md");
			await writeFile(copy, "# Review");
			expect(await read(copy)).toBeUndefined();
			await symlink(checkout, join(root, "other"));
			commands.push({ name: "skill:other", path: join(root, "other", "SKILL.md") });
			expect(await read(entry)).toBeUndefined();
			expect(await read(reference)).toBeUndefined();
			expect(await read(source)).toMatchObject({ skill: "review", source, section: "entry" });
		} finally { await rm(root, { recursive: true, force: true }); }
	});

	test("raw and reference reads retain one owner even without slash commands or matching directory names", async () => {
		const root = await mkdtemp(join(tmpdir(), "gskd-insights-provenance-"));
		try {
			const directory = join(root, "different-directory-name");
			await mkdir(join(directory, "references"), { recursive: true });
			const source = join(directory, "SKILL.md");
			await writeFile(source, "# Instructions");
			const file = join(directory, "references", "examples.md");
			await writeFile(file, "# Examples");
			const details = (resolvedPath: string, uri: string) => ({ resolvedPath, meta: { source: { type: "internal", value: uri } } });
			expect(await identifySkillRead("skill://review:raw", details(source, "skill://review:raw"), [])).toEqual({ skill: "review", source, file: "skill://review:raw", section: "entry" });
			expect(await identifySkillRead("skill://review/references/examples.md:-5", details(file, "skill://review/references/examples.md:-5"), [])).toEqual({ skill: "review", source, file: "skill://review/references/examples.md:-5", section: "reference" });
			expect(await identifySkillRead("skill://plugin/review/references/examples.md:raw", details(file, "skill://plugin/review/references/examples.md:raw"), [])).toMatchObject({ skill: "plugin/review", source, section: "reference" });
			expect(await identifySkillRead("skill://plugin/review", details(source, "skill://plugin/review"), [
				{ name: "skill:plugin", path: join(root, "other", "SKILL.md") }, { name: "skill:plugin/review", path: source },
			])).toMatchObject({ skill: "plugin/review", source, section: "entry" });
			const stale = [{ name: "skill:review", path: join(root, "old", "SKILL.md") }];
			expect(await identifySkillRead("skill://review", details(source, "skill://review"), stale))
				.toMatchObject({ skill: "review", source, section: "entry" });
			const uri = "skill://review/references/examples.md";
			expect(await identifySkillRead(uri, details(file, uri), stale))
				.toMatchObject({ skill: "review", source, section: "reference" });
			expect(await identifySkillRead(uri, details(join(root, "unrelated.md"), uri), stale)).toBeUndefined();
			await writeFile(join(directory, "references", "SKILL.md"), "# Nested");
			expect(await identifySkillRead(uri, details(file, uri), stale)).toBeUndefined();
			expect(await identifySkillRead("fake.txt", { resolvedPath: join(root, "fake.txt"), meta: { source: { type: "path", value: join(root, "fake.txt") } } }, [])).toBeUndefined();
			expect(await identifySkillRead("skill://review/references", { ...details(join(directory, "references"), "skill://review/references"), isDirectory: true }, [])).toBeUndefined();
		} finally { await rm(root, { recursive: true, force: true }); }
	});

	test("filesystem ownership follows the exact entry or deepest directory, not command-name length", async () => {
		const root = await mkdtemp(join(tmpdir(), "gskd-insights-nested-"));
		try {
			const parent = join(root, "SKILL.md");
			const child = join(root, "nested", "SKILL.md");
			const reference = join(root, "nested", "references", "example.md");
			await mkdir(join(root, "nested", "references"), { recursive: true });
			await writeFile(parent, "# Parent");
			await writeFile(child, "# Child");
			await writeFile(reference, "# Reference");
			const commands = [{ name: "skill:very-long-parent-name", path: parent }, { name: "skill:x", path: child }];
			for (const registered of [commands, commands.toReversed()]) {
				for (const [file, skill, source, section] of [
					[parent, "very-long-parent-name", parent, "entry"],
					[child, "x", child, "entry"],
					[reference, "x", child, "reference"],
				]) {
					expect(await identifySkillRead(file!, { resolvedPath: file, meta: { source: { type: "path", value: file } } }, registered))
						.toEqual({ skill, source, file, section });
				}
			}
			// Internal URIs own their registered namespace, independently of the filesystem nesting.
			expect(await identifySkillRead("skill://very-long-parent-name/nested/SKILL.md", {
				resolvedPath: child, meta: { source: { type: "internal", value: "skill://very-long-parent-name/nested/SKILL.md" } },
			}, commands)).toMatchObject({ skill: "very-long-parent-name", source: parent, section: "reference" });
		} finally { await rm(root, { recursive: true, force: true }); }
	});
});
