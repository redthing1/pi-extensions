import { afterEach, expect, test, vi } from "vitest";
import {
	createEventBus,
	ForegroundController,
	initTheme,
	type Theme,
	type ExtensionAPI,
	type ExtensionToolContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, type TUI } from "@earendil-works/pi-tui";
import { childIntent, resolveCommission } from "../src/commission.ts";
import { SubagentPanel } from "../src/panel.ts";
import { SubagentScheduler } from "../src/scheduler.ts";
import { registerSubagentTools } from "../src/tool.ts";
import type { ChildExecutionResult, ChildLaunchRequest, PreparedCommission } from "../src/types.ts";

afterEach(() => vi.useRealTimers());

test("the panel closes during cancellation cleanup and stays disposed", async () => {
	initTheme("dark", false);
	const f = fixture();
	let release!: () => void;
	let cleaning = false;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const child = f.prepared(0);
	const prepared = {
		...child,
		contributions: [
			{
				id: "cleanup",
				args: [],
				metadata: {},
				dispose: async () => {
					cleaning = true;
					await gate;
				},
			},
		],
	};
	let closed = 0,
		renders = 0;
	const theme = {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
	await f.scheduler.admit({ batchId: child.spec.batchId, background: true, prepared: [prepared] });
	const panel = new SubagentPanel(
		f.scheduler,
		{ terminal: { rows: 42 }, requestRender: () => renders++ } as unknown as TUI,
		theme,
		new KeybindingsManager(TUI_KEYBINDINGS),
		() => closed++,
	);
	try {
		panel.handleInput("\r");
		panel.handleInput("\r");
		panel.handleInput("\x1b[B");
		panel.handleInput("\r");
		await vi.waitFor(() => expect(cleaning).toBe(true));
		panel.handleInput("\x1b");
		panel.handleInput("\x1b");
		expect(closed).toBe(1);
		expect(f.scheduler.targets([child.spec.id])[0].finishedAt).toBeUndefined();
		panel.dispose();
		const before = renders;
		release();
		await f.scheduler.shutdown();
		expect(renders).toBe(before);
	} finally {
		panel.dispose();
		release();
		await f.scheduler.shutdown();
	}
});

function fixture() {
	const foreground = new ForegroundController();
	const tools = new Map<string, ToolDefinition>();
	const requests = new Map<string, ChildLaunchRequest>();
	const finish = new Map<string, () => void>();
	const providers = { definition: () => undefined, prepare: async () => [] };
	const api = {
		events: createEventBus(),
		on() {},
		registerCommand() {},
		registerMessageRenderer() {},
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
	} as unknown as ExtensionAPI;
	const scheduler = new SubagentScheduler(4, async (request, signal): Promise<ChildExecutionResult> => {
		requests.set(request.commission.id, request);
		await new Promise<void>((resolve) => {
			finish.set(request.commission.id, resolve);
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
		return {
			outcome: signal.aborted ? "cancelled" : "completed",
			output: `Result ${request.commission.label}`,
			stderr: "",
			toolCalls: [],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
			progress: { startedAt: 0, lastActivityAt: 0, durationMs: 0 },
		};
	});
	registerSubagentTools(api, scheduler, {
		tools: providers,
		policies: { prepare: async () => [] },
		providers: { prepare: async () => [] },
	});
	function prepared(index: number): PreparedCommission {
		const spec = resolveCommission({
			commission: { label: `work-${index}`, task: "Synthetic work", tools: [] },
			index: 0,
			batchId: `batch-${index}`,
			toolCallId: "start",
			cwd: process.cwd(),
			parentModel: { provider: "fixture", id: "model" },
			privacy: { clientZdr: true, remoteZdr: false },
			toolProviders: providers,
		});
		return { spec, intent: childIntent(spec), contributions: [] };
	}
	async function admit(index: number) {
		const child = prepared(index);
		await scheduler.admit({ batchId: child.spec.batchId, background: true, prepared: [child] });
		return child.spec.id;
	}
	async function invoke(ids: string[], signal?: AbortSignal, offset?: number) {
		const receipts: Array<() => void> = [];
		const result = await tools.get("subagent_wait")!.execute("wait", { ids, offset }, signal, undefined, {
			foreground,
			onResultCommitted: (receipt: () => void) => receipts.push(receipt),
		} as ExtensionToolContext);
		return { result, commit: () => receipts.forEach((receipt) => receipt()) };
	}
	return { scheduler, foreground, requests, finish, prepared, admit, invoke };
}

test("one completed child ends a join, and collection waits for transcript acceptance", async () => {
	const f = fixture();
	try {
		const ids = [await f.admit(0), await f.admit(1)];
		const waiting = f.invoke(ids);
		f.finish.get(ids[0])!();
		const { result, commit } = await waiting;
		expect(result.details).toMatchObject({ waitOutcome: "ready" });
		expect(f.scheduler.targets(ids).map((child) => child.collected)).toEqual([false, false]);
		commit();
		expect(f.scheduler.targets(ids).map((child) => child.collected)).toEqual([true, false]);
		expect(f.scheduler.targets(ids)[1].state).toBe("running");
	} finally {
		await f.scheduler.shutdown();
	}
});

test("a parent message ends the join and cannot announce again after delivery", async () => {
	const f = fixture();
	try {
		const id = await f.admit(0);
		const waiting = f.invoke([id]);
		f.requests.get(id)!.onMessage!("A useful finding");
		const { result, commit } = await waiting;
		expect(result.content).toEqual(
			expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("A useful finding") })]),
		);
		expect(f.scheduler.notices()[0].messages).toHaveLength(1);
		commit();
		expect(f.scheduler.notices()).toHaveLength(0);
		expect(f.scheduler.targets([id])[0].state).toBe("running");
	} finally {
		await f.scheduler.shutdown();
	}
});

test("Ctrl+B releases parallel joins and another wait cannot undo that choice", async () => {
	const f = fixture();
	try {
		const ids = [await f.admit(0), await f.admit(1)];
		const first = f.invoke([ids[0]]),
			second = f.invoke([ids[1]]);
		expect(f.foreground.release()).toBe(2);
		expect((await first).result.details).toMatchObject({ waitOutcome: "released" });
		expect((await second).result.details).toMatchObject({ waitOutcome: "released" });
		expect((await f.invoke(ids)).result).toMatchObject({ terminate: true, details: { waitOutcome: "skipped" } });
		const finding = f.invoke([ids[0]]);
		f.requests.get(ids[0])!.onMessage!("The result changed while the wait was settling.");
		const { result, commit } = await finding;
		expect(result.terminate).toBeUndefined();
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("The result changed while the wait was settling."),
		});
		commit();
		expect(f.scheduler.targets(ids).every((child) => child.state === "running")).toBe(true);
	} finally {
		await f.scheduler.shutdown();
	}
});

test("progress does not renew the shared waiting allowance", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	const f = fixture();
	try {
		const id = await f.admit(0);
		const waiting = f.invoke([id]);
		for (let i = 0; i < 3; i++) {
			await vi.advanceTimersByTimeAsync(10_000);
			f.scheduler.markNotified(id, false, []);
		}
		expect((await waiting).result.details).toMatchObject({ waitOutcome: "timeout" });
		expect((await f.invoke([id])).result).toMatchObject({ terminate: true, details: { waitOutcome: "skipped" } });
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		await f.scheduler.shutdown();
	}
});

test("retention stays bounded while preserving unread work and atomic admission", async () => {
	const f = fixture();
	try {
		for (let i = 0; i < 160; i++) {
			const id = await f.admit(i);
			f.finish.get(id)!();
			await f.scheduler.wait([id]);
			f.scheduler.acknowledge([id]);
		}
		expect(f.scheduler.runs({ includeCollected: true })).toHaveLength(64);
		expect(f.scheduler.list()).toHaveLength(64);
		expect(f.scheduler.runs()).toHaveLength(0);
		for (let i = 160; i < 224; i++) {
			const id = await f.admit(i);
			f.finish.get(id)!();
			await f.scheduler.wait([id]);
		}
		await expect(f.admit(224)).rejects.toThrow("capacity is full");
		expect(f.scheduler.runs()).toHaveLength(64);
		expect(f.requests.size).toBe(224);
	} finally {
		await f.scheduler.shutdown();
	}
});

test("interruption mutes existing handoffs without preventing explicit retrieval", async () => {
	const f = fixture();
	try {
		const id = await f.admit(0);
		f.scheduler.mute();
		f.finish.get(id)!();
		await f.scheduler.wait([id]);
		expect(f.scheduler.notices(true)).toHaveLength(0);
		const { result, commit } = await f.invoke([id]);
		expect(result.details).not.toHaveProperty("error");
		commit();
		expect(f.scheduler.runs()).toHaveLength(0);
	} finally {
		await f.scheduler.shutdown();
	}
});
