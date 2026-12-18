import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { loadWorkspaceResources, type WorkspaceResources } from "../controller.ts";
import { createResourceOperations } from "../worker/resources.mjs";
import { WorkspaceClient } from "../workspace/client.ts";

afterEach(() => vi.useRealTimers());

test("startup resources preserve all discovered documents", async () => {
	vi.useFakeTimers();
	const resources: WorkspaceResources = {
		contextFiles: [{ path: "/workspace/AGENTS.md", content: "Project instructions" }],
		appendSystemPrompt: "",
		skillDocuments: [{ path: "/workspace/.pi/skills/example/SKILL.md", content: "Skill", scope: "project" }],
		promptDocuments: [{ path: "/workspace/.pi/prompts/example.md", content: "Prompt", scope: "project" }],
	};
	const client = {
		context: async () => resources.contextFiles,
		readAppendSystem: vi.fn(async () => "Remote addendum"),
		skills: async () => resources.skillDocuments,
		prompts: async () => resources.promptDocuments,
	};
	expect(await loadWorkspaceResources(client)).toEqual(resources);
	expect(client.readAppendSystem).not.toHaveBeenCalled();
	expect(await loadWorkspaceResources(client, { appendSystem: true })).toEqual({
		...resources,
		appendSystemPrompt: "Remote addendum",
	});
	expect(vi.getTimerCount()).toBe(0);
});

test("the worker only reads a bounded regular project addendum from the remote cwd", async ({ onTestFinished }) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-teleport-append-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "child");
	const project = join(cwd, ".pi");
	const file = join(project, "APPEND_SYSTEM.md");
	const other = join(root, ".pi");
	await mkdir(other);
	await writeFile(join(other, "APPEND_SYSTEM.md"), "ancestor");
	await mkdir(project, { recursive: true });
	await writeFile(join(project, "SYSTEM.md"), "replacement");
	const remote = createResourceOperations({ cwd, gitRoot: root });
	expect(await remote.readAppendSystem()).toHaveLength(0);
	await writeFile(file, "project ✓");
	expect((await remote.readAppendSystem()).toString()).toBe("project ✓");
	await writeFile(file, Buffer.alloc(256 * 1024 + 1));
	await expect(remote.readAppendSystem()).rejects.toThrow();
	await rm(file);
	await symlink(join(other, "APPEND_SYSTEM.md"), file);
	await expect(remote.readAppendSystem()).rejects.toThrow();
	await rm(project, { recursive: true });
	await symlink(other, project);
	await expect(remote.readAppendSystem()).rejects.toThrow();
});

test.each([
	["invalid UTF-8", Buffer.from([0xff])],
	["an oversized file", Buffer.alloc(256 * 1024 + 1)],
] as const)("the client rejects %s", async (_, payload) => {
	const client = new WorkspaceClient({
		request: () => ({ id: "r1", promise: Promise.resolve({ result: {}, payload }) }),
		invalidate: vi.fn(),
	});
	await expect(client.readAppendSystem()).rejects.toThrow();
});

test.each([
	["unreadable", async () => { throw new Error("read failed"); }],
	["over budget", async () => "over budget"],
] as const)("the workspace retains its context when the addendum is %s", async (_, readAppendSystem) => {
	const contextFiles = Array.from({ length: 4 }, (_, i) => ({ path: `/${i}/AGENTS.md`, content: "x".repeat(256 * 1024) }));
	const resources = {
		context: async () => contextFiles,
		readAppendSystem,
		skills: async () => [],
		prompts: async () => [],
	};
	const warn = vi.fn();
	const result = await loadWorkspaceResources(resources, { appendSystem: true, warn });
	expect(result.appendSystemPrompt).toBe("");
	expect(result.contextFiles).toBe(contextFiles);
	expect(warn).toHaveBeenCalledOnce();
});

test("a stalled resource scan rejects startup instead of leaving it pending", async () => {
	vi.useFakeTimers();
	const client = {
		context: () => new Promise<never>(() => {}),
		readAppendSystem: async () => "",
		skills: async () => [],
		prompts: async () => [],
	};
	const rejected = expect(loadWorkspaceResources(client)).rejects.toThrow("Teleport resource discovery timed out");
	await vi.advanceTimersByTimeAsync(15_000);
	await rejected;
	expect(vi.getTimerCount()).toBe(0);
});
