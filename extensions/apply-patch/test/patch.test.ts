import { mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import type { TUI } from "@earendil-works/pi-tui";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initTheme, ToolExecutionComponent, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { executePatch, type PatchResult } from "../execute.ts";
import patchExtension from "../index.ts";
import { applyHunks } from "../match.ts";
import { parsePatch } from "../patch.ts";
import { summarize } from "../render.ts";
import { createApplyPatchEffectAnalyzer } from "../tool-effects.ts";
import type { WorkspaceAccess } from "../../shared/active-workspace.ts";
import { bindWorkspace, localFiles } from "../workspace.ts";

const patch = (...body: string[]) => ["*** Begin Patch", ...body, "*** End Patch"].join("\n");
const update = (path: string, old: string, text: string) => `*** Update File: ${path}\n@@\n-${old}\n+${text}`;
function apply(source: string, ...lines: string[]) {
	const [change] = parsePatch(patch("*** Update File: test", ...lines));
	if (change.kind !== "update") throw new Error("expected update");
	return applyHunks(source, change.hunks).content;
}

describe("patch language", () => {
	it.each([
		patch(), patch("*** Add File: a"), patch("*** Update File: a"), patch("*** Update File: a", "@@", " a"),
		patch("*** Delete File: "), patch("*** Delete File: $HOME/a"), patch("*** Delete File: a", "+wrong"), patch("*** Unknown: a"),
		patch("*** Update File: a", "@@", "bad"), patch("*** Add File: a", "+x") + "\nmore",
		patch("*** Add File: a", "+\0"), patch(...Array(101).fill("*** Delete File: a")),
	])("rejects malformed or excessive inputs", input => {
		expect(() => parsePatch(input)).toThrow();
	});
	it("uses a context-only block to narrow later matches without skipping stale or ambiguous context", () => {
		const source = "[alpha]\nlimit=8\n[beta]\nother\nlimit=8\n";
		const edit = ["@@", "-limit=8", "+limit=16"];
		expect(apply(source, "@@", " [beta]", ...edit)).toBe("[alpha]\nlimit=8\n[beta]\nother\nlimit=16\n");
		expect(() => apply(source, "@@", " [gone]", ...edit)).toThrow(/did not match/);
		expect(() => apply(source, " limit=8", ...edit)).toThrow(/multiple/);
		expect(() => apply(source, ...edit, "@@", " [beta]")).toThrow(/multiple/);
	});
	it("treats a bare blank as exact empty context and permits an implicit first hunk", () => {
		const source = "before\r\n\r\nold\nend";
		for (const blank of ["", " "]) {
			expect(apply(source, " before", blank, "-old", "+new", "@@", "-end", "+last"))
				.toBe("before\r\n\r\nnew\nlast");
		}
		expect(() => apply("before\nold\n", "@@", " before", "", "-old", "+new")).toThrow(/did not match/);
		expect(apply("before\n \nold\n", "@@", " before", "  ", "-old", "+new")).toBe("before\n \nnew\n");
	});
	it("distinguishes bad prefixes, empty blocks, misplaced EOF and updates without edits", () => {
		const parse = (...lines: string[]) => parsePatch(patch("*** Update File: a", ...lines));
		expect(() => parse("@@", "bad", "-x", "+y")).toThrow(/line 4: a: .*prefix/i);
		expect(() => parse("@@", "@@ title", "-x")).toThrow(/line 3: a: .*empty/i);
		expect(() => parse("-x", "*** End of File", "@@", "+y")).toThrow(/line 5: a: .*end of file/i);
		expect(() => parse("@@", " context", "@@", " still context")).toThrow(/a: .*no edits/i);
		expect(() => apply("same\n", "-same", "+same")).toThrow(/no change/);
	});
	it("reports only real targets to Safety, including moves", () => {
		const input = patch("*** Add File: file with spaces", "+*** Delete File: not-a-path",
			"*** Update File: a", "*** Move to: b", " *** Delete File: context", "", "@@", "-one", "+two", "*** Delete File: c");
		const analyzer = createApplyPatchEffectAnalyzer("apply_patch");
		const paths = analyzer.analyze({ input }, { cwd: "/" }).pathReferences;
		expect(paths).toEqual(["file with spaces", "a", "b", "c"].map(path => ({ path, operation: "write" })));
		expect(() => analyzer.analyze({ input: input.slice(0, -3) }, { cwd: "/" })).toThrow();
	});
	it("matches original lines in order and retains context, BOM and mixed terminators", () => {
		expect(apply("\uFEFFone\r\ntwo\rthree\nfour\r\nlast", "@@", " one", "-two", "+TWO", " three", "@@", "-last", "+end"))
			.toBe("\uFEFFone\r\nTWO\rthree\nfour\r\nend");
		expect(apply("α\r\nβ\r\n", "@@", "-β", "+雪", "+")).toBe("α\r\n雪\r\n\r\n");
		expect(apply("a\nb\n", "@@", "-a", "+b", "@@", "-b", "+c")).toBe("b\nc\n");
		expect(apply("a\n", "@@", "-a")).toBe("");
	});
	it("requires unique, exact, nonoverlapping context and a real anchor", () => {
		const source = "[alpha]\nlimit=8\n[beta]\nlimit=8\n";
		expect(() => apply(source, "@@", "-limit=8", "+limit=16")).toThrow(/multiple/);
		expect(() => apply(source, "@@ [gamma]", "-limit=8", "+limit=16")).toThrow(/anchor/);
		expect(() => apply(source, "@@", "- limit=8", "+other")).toThrow(/match/);
		expect(() => apply(source, "@@", "-[beta]", "+b", "@@", "-[alpha]", "+a")).toThrow(/match/);
		expect(apply(source, "@@ [beta]", "-limit=8", "+limit=16")).toBe("[alpha]\nlimit=8\n[beta]\nlimit=16\n");
		expect(apply(source, "@@", " [alpha]", "-limit=8", "+limit=16")).toBe(source.replace("8", "16"));
	});
	it("honors EOF and appends insertions with the existing final newline convention", () => {
		expect(apply("x\nx\n", "@@", "-x", "+y", "*** End of File")).toBe("x\ny\n");
		expect(() => apply("x\ny\n", "@@", "-x", "+y", "*** End of File")).toThrow(/end of file/);
		expect(apply("a", "@@", "+b")).toBe("a\nb");
		expect(apply("a\r\n", "@@", "+b")).toBe("a\r\nb\r\n");
		expect(apply("", "@@", "+b")).toBe("b\n");
	});
});

describe("workspace edits", () => {
	let cwd: string;
	let files: ReturnType<typeof localFiles>;
	const file = (path: string) => join(cwd, path);
	const read = (path: string) => readFile(file(path), "utf8");
	const execute = (...lines: string[]) => executePatch(parsePatch(patch(...lines)), files, () => {});
	beforeEach(async () => {
		cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-patch-")));
		files = localFiles(cwd);
		await writeFile(file("a"), "one\n", { mode: 0o755 });
		await writeFile(file("b"), "two\n");
	});
	afterEach(async () => rm(cwd, { recursive: true, force: true }));
	it("creates, moves with edits, and removes after checking all three", async () => {
		const result = await execute("*** Add File: sub/file", "+new", "*** Update File: a", "*** Move to: bin/run",
			"@@", "-one", "+three", "*** Delete File: b");
		expect(result).toMatchObject({ stage: "done", outcomes: Array(3).fill({ status: "applied" }) });
		expect(await read("sub/file")).toBe("new\n");
		expect(await read("bin/run")).toBe("three\n");
		expect((await stat(file("bin/run"))).mode & 0o777).toBe(0o755);
		expect((await readdir(cwd)).sort()).toEqual(["bin", "sub"]);
	});
	it("rejects whole patches without creating directories or modifying earlier files", async () => {
		await symlink(file("a"), file("alias"));
		await writeFile(file("binary"), Buffer.from([0xff]));
		for (const bad of [
			update("b", "miss", "new"), "*** Update File: b\n@@\n stale\n@@\n-two\n+new",
			update("./a", "one", "second"), update("alias", "one", "new"),
			"*** Delete File: binary", "*** Delete File: missing", "*** Add File: b\n+bad",
			"*** Update File: b\n*** Move to: a\n@@\n-two\n+three", "*** Add File: sub\n+bad",
		]) {
			expect((await execute("*** Add File: sub/file", "+x", update("a", "one", "changed"), bad)).stage).toBe("rejected");
			expect(await read("a")).toBe("one\n");
			expect(await read("b")).toBe("two\n");
			expect(await files.exists(file("sub"))).toBe(false);
		}
	});
	it("checks versions at commit and stops before the next operation", async () => {
		const commit = files.changeFile;
		files.changeFile = async (...args) => {
			if (args[0] === file("b")) await writeFile(file("b"), "concurrent\n");
			return commit(...args);
		};
		const result = await execute(update("a", "one", "new"), update("b", "two", "new"), "*** Add File: c", "+three");
		expect(result).toMatchObject({ outcomes: [{ status: "applied" }, { status: "failed" }, { status: "skipped" }] });
		expect(await read("a")).toBe("new\n");
		expect(await read("b")).toBe("concurrent\n");
		expect(await files.exists(file("c"))).toBe(false);
	});
	it("does not clobber a destination that appeared after planning", async () => {
		const commit = files.changeFile;
		files.changeFile = async (...args) => {
			await writeFile(file("late"), "theirs");
			return commit(...args);
		};
		expect(await execute("*** Add File: late", "+mine")).toMatchObject({ outcomes: [{ status: "failed" }] });
		expect(await read("late")).toBe("theirs");
	});
	it("refuses a substituted directory before creating nested parents", async () => {
		const commit = files.changeFile;
		files.changeFile = async (...args) => {
			await symlink(cwd, file("sub"));
			return commit(...args);
		};
		expect(await execute("*** Add File: sub/nested/file", "+mine")).toMatchObject({ outcomes: [{ status: "failed" }] });
		expect(await files.exists(file("nested"))).toBe(false);
	});
	it("stops when the workspace changes and never retries on the client", async () => {
		let access: WorkspaceAccess = {
			kind: "ready",
			workspace: { identity: { label: "remote", root: cwd, cwd }, files, registerCompatibleTool() {}, assertActive() {} },
		};
		const workspace = bindWorkspace({ current: () => access }, cwd);
		const commit = files.changeFile;
		files.changeFile = async (...args) => {
			const result = await commit(...args);
			access = { kind: "local" };
			return result;
		};
		const changes = parsePatch(patch(update("a", "one", "new"), "*** Delete File: b", "*** Add File: c", "+x"));
		const result = await executePatch(changes, workspace.files, workspace.check);
		expect(result).toMatchObject({ outcomes: [{ status: "applied" }, { status: "failed" }, { status: "skipped" }] });
		expect(await read("b")).toBe("two\n");
		expect(await files.exists(file("c"))).toBe(false);
	});
	it("reports a partially completed move and stops", async () => {
		const commit = files.changeFile;
		files.changeFile = async (path, change, bytes) => change.kind === "delete"
			? { status: "failed", reason: "changed" } : commit(path, change, bytes);
		const result = await execute("*** Update File: a", "*** Move to: next", "@@", "-one", "+new", "*** Delete File: b");
		expect(summarize(result)).toContain("Destination created");
		expect(await read("a")).toBe("one\n");
		expect(await read("next")).toBe("new\n");
		expect(await read("b")).toBe("two\n");
	});
	it("reports lost acknowledgements without replaying the write", async () => {
		const commit = files.changeFile;
		files.changeFile = async (...args) => { await commit(...args); throw new Error("disconnected"); };
		const result = await execute(update("a", "one", "new"), "*** Delete File: b");
		expect(result).toMatchObject({ outcomes: [{ status: "uncertain" }, { status: "skipped" }] });
		expect(await read("a")).toBe("new\n");
		expect(await read("b")).toBe("two\n");
	});
	it("registers a direct tool, reports rejection as an error, and renders retained changes", async () => {
		let definition!: ToolDefinition;
		const pi = { registerTool: (tool: ToolDefinition) => { definition = tool; }, events: { on() {}, emit() {} } };
		patchExtension(pi as unknown as ExtensionAPI);
		expect(definition.defaultActive).not.toBe(false);
		expect(definition.constrainedSampling).toMatchObject({ type: "grammar" });
		const run = (input: string) => definition.execute("patch", { input }, undefined, undefined, { cwd } as never);
		const rejected = await run(patch(update("a", "wrong", "new")));
		expect(rejected.isError).toBe(true);
		const result = await run(patch(update("a", "one", "new")));
		expect(result.isError).toBe(false);
		await writeFile(file("a"), "later\n");
		initTheme("dark");
		const row = new ToolExecutionComponent("apply_patch", "patch", {}, {}, definition, { requestRender() {} } as TUI, cwd);
		const render = (width = 80) => row.render(width).map(line => stripVTControlCharacters(line).trimEnd()).join("\n").trim();
		row.updateResult({ ...rejected, isError: true });
		expect(render()).toMatch(/^✗ Rejected .*no files changed/s);
		row.updateResult({ ...result, isError: false });
		expect(render()).toBe("• Edited a +1 −1");
		row.setExpanded(true);
		expect(render()).toContain("new");
		expect(render()).not.toContain("later");
		row.setExpanded(false);
		const path = "/work/project/scripts/test_mt3.sh";
		const details: PatchResult = { stage: "done", outcomes: [
			{ status: "applied", path, preview: { added: 23, removed: 20, diff: "" } },
		] };
		row.updateResult({ content: [], details, isError: false });
		expect(render(38)).toMatch(/^• Edited .*….*test_mt3\.sh \+23 −20$/);
		expect(render()).toBe(`• Edited ${path} +23 −20`);
		const multi = await run(patch("*** Add File: c", "+added", "*** Delete File: b"));
		row.updateResult({ ...multi, isError: false });
		expect(render()).toBe("• Edited 2 files +1 −1\n   └ c +1\n     b −1");
	});
});
