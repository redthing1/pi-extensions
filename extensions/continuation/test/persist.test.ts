import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { fauxAssistantMessage as answer, fauxText, fauxToolCall as tool } from "@earendil-works/pi-ai";
import { initTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { completionSuppressed, registerProducer } from "../../shared/continuation.ts";
import { createActiveWorkspacePublisher } from "../../shared/active-workspace.ts";
import notifications from "../../completion-notification.ts";
import { formatCheckpointMessages } from "../../compact-horizon/index.ts";
import continuation from "../index.ts";
import { checkpointRows, controlRenderers } from "../ui/presentation.ts";

const { createHarness, createTestUiContext, getToolResult } = await import(
	pathToFileURL(join(process.env.PI_CHECKOUT!, "packages/coding-agent/test/suite/harness.ts")).href
);
const harnesses: Awaited<ReturnType<typeof createHarness>>[] = [];
afterEach(async () => {
	for (const h of harnesses.splice(0)) {
		await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
		h.cleanup();
	}
	vi.restoreAllMocks();
});

const call = (name: string, args = {}, text = "") =>
	answer([...(text ? [fauxText(text)] : []), tool(name, args)], { stopReason: "toolUse" });
const done = (text = "") => call("yield_turn", { reason: "done" }, text);
const checkpoint = () => call("checkpoint", { progress: "Only warm improved", next: "Check cold" });
const waiting = () => call("yield_turn", { reason: "waiting", job: "1", next: "Compare cold samples" });

async function setup(options: { enabled?: boolean; mode?: string; extra?: (pi: ExtensionAPI) => void } = {}) {
	initTheme("dark", false);
	let api!: ExtensionAPI;
	const h = await createHarness({
		extensionFactories: [
			continuation,
			(pi) => {
				api = pi;
				options.extra?.(pi);
			},
		],
		settings: { compaction: { enabled: false }, retry: { enabled: false } },
	});
	harnesses.push(h);
	let line: string | undefined;
	const ui = createTestUiContext({
		setStatus(key: string, value?: string) {
			if (key === "continuation") line = value;
		},
		notify: vi.fn(),
		setWidget: vi.fn(),
	});
	const session = h.session;
	await session.bindExtensions({ mode: options.mode ?? "tui", uiContext: ui });
	if (options.enabled !== false) await session.prompt("/persist on");
	const reviews = () => session.messages.filter((m) => m.role === "custom" && m.customType === "persist.review");
	const shortcut = () =>
		session.extensionRunner.getShortcuts({}).get("f8").handler(session.extensionRunner.createContext());
	const interrupt = async () => {
		await session.extensionRunner.emit({ type: "ui_interrupt" });
		// The editor aborts without waiting for the streaming request to finish.
		void session.abort();
		return answer("");
	};
	return { h, session, api, ui, line: () => line, reviews, shortcut, interrupt };
}

test("bare /persist toggles the branch and status only changes the view", async () => {
	const { h, session, line, ui } = await setup({ enabled: false });
	await session.prompt("/persist status");
	expect(line()).toBeUndefined();
	expect(ui.setWidget).not.toHaveBeenCalled();

	await session.prompt("/persist");
	expect(line()).toContain("persist");
	await session.prompt("/persist status");
	expect(ui.setWidget).toHaveBeenLastCalledWith("persist", expect.any(Function), { placement: "aboveEditor" });
	await session.prompt("/persist status");
	expect(ui.setWidget).toHaveBeenLastCalledWith("persist", undefined);
	expect(line()).toContain("persist");

	await session.prompt("/persist status");
	await session.prompt("/persist");
	expect(line()).toBeUndefined();
	expect(ui.setWidget).toHaveBeenLastCalledWith("persist", undefined);
	await session.prompt("/persist on");
	expect(ui.setWidget).toHaveBeenLastCalledWith("persist", undefined);
	expect(h.faux.state.callCount).toBe(0);
});

test("both ways to enable Persist require yield_turn", async () => {
	const { session, ui, line } = await setup({ enabled: false });
	session.setActiveToolsByName(session.getActiveToolNames().filter((name: string) => name !== "yield_turn"));
	for (const command of ["/persist", "/persist on"]) {
		await session.prompt(command);
		expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("yield_turn"), "warning");
		expect(line()).toBeUndefined();
	}
});

test.each(["text", "done", "blocked"])("reviews a %s stop once and closes without repeating text", async (kind) => {
	const { h, session, reviews, line, api } = await setup();
	h.setResponses([
		kind === "text" ? answer("result") : call("yield_turn", { reason: kind }, "result"),
		kind === "blocked" ? call("yield_turn", { reason: kind }) : done(),
	]);
	await session.prompt("investigate");
	expect(h.faux.state.callCount).toBe(2);
	expect(reviews()).toHaveLength(1);
	expect(getToolResult(h, "yield_turn").isError).toBe(false);
	expect(line()).toContain(kind === "blocked" ? "blocked" : "persist");
	expect(completionSuppressed(api)).toBe(kind === "blocked");
	expect(h.eventsOfType("agent_settled")).toHaveLength(1);
});

test("recovers a premature stop, rechecks real work and retires next", async () => {
	const { h, session, reviews, ui } = await setup();
	h.setResponses([answer("I will check"), call("get_goal"), checkpoint(), answer("verified"), done()]);
	await session.prompt("investigate");
	expect(reviews()).toHaveLength(2);
	expect(reviews()[1].content).toContain("Only warm improved");
	await session.prompt("/persist status");
	const widget = ui.setWidget.mock.calls.at(-1)[1](null, ui.theme);
	expect(widget.render(80).join(" ")).toContain("Only warm improved");
	expect(widget.render(80).join(" ")).not.toContain("Check cold");
});

test("a second unexplained stop pauses and a checkpoint cannot buy another review", async () => {
	const { h, session, reviews, line, shortcut, api } = await setup();
	h.setResponses([answer("first"), checkpoint(), answer("stopping")]);
	await session.prompt("investigate");
	expect(line()).toContain("paused");
	expect(completionSuppressed(api)).toBe(true);
	expect(reviews()).toHaveLength(1);
	h.setResponses([answer("verified"), done()]);
	await shortcut();
	await vi.waitFor(() => expect(h.getPendingResponseCount()).toBe(0));
	expect(reviews()).toHaveLength(2);
});

test("fresh work keeps renewing review until the model confirms completion", async () => {
	const { h, session, reviews, api } = await setup();
	const rounds = Array.from({ length: 5 }, () => [call("get_goal"), answer("checked")]);
	h.setResponses([answer("first"), ...rounds.flat(), done()]);
	await session.prompt("investigate");
	expect(reviews()).toHaveLength(1 + rounds.length);
	expect(h.getPendingResponseCount()).toBe(0);
	expect(completionSuppressed(api)).toBe(false);
});

test("requires a visible handoff, takes a real question directly and never resumes on its own", async () => {
	const { h, session, reviews, line, api } = await setup();
	h.setResponses([
		call("yield_turn", { reason: "needs_user" }),
		call("yield_turn", { reason: "needs_user" }, "Which one?"),
	]);
	await session.prompt("choose");
	expect(reviews()[0].content).toContain("visible");
	expect(line()).toContain("needs input");
	expect(completionSuppressed(api)).toBe(true);
	expect(h.faux.state.callCount).toBe(2);
});

test("only delivered interactive prompts arm Persist, including steering during another run", async () => {
	const { h, session, reviews, line, interrupt } = await setup();
	h.setResponses([
		interrupt,
		answer("scheduled"),
		answer("rpc"),
		async () => {
			await session.steer("direct");
			return answer("scheduled");
		},
		answer("response"),
		done(),
	]);
	await session.prompt("start");
	await session.sendUserMessage("same");
	await session.prompt("same", { source: "rpc" });
	expect(line()).toContain("send to resume");
	await session.sendUserMessage("same");
	expect(reviews()).toHaveLength(1);
	expect(h.getPendingResponseCount()).toBe(0);
});

test("a proposal mixed with new tool work cannot close the work", async () => {
	const { h, session, reviews } = await setup();
	h.setResponses([
		answer("first"),
		answer([tool("get_goal", {}), tool("yield_turn", { reason: "done" })], { stopReason: "toolUse" }),
		answer("updated"),
		done(),
	]);
	await session.prompt("finish");
	expect(reviews()).toHaveLength(2);
	expect(h.getPendingResponseCount()).toBe(0);
});

test("an unfinished Goal owns the whole run, then the next direct request can use Persist", async () => {
	const { h, session, reviews } = await setup();
	h.setResponses([
		call("create_goal", { objective: "synthetic" }),
		call("update_goal", { status: "complete" }),
		answer("complete"),
	]);
	await session.prompt("create goal");
	expect(reviews()).toHaveLength(0);
	h.setResponses([answer("ok"), done()]);
	await session.prompt("next");
	expect(reviews()).toHaveLength(1);
});

test("a direct message resumes Goal and charges its first response before continuing", async () => {
	const { h, session, line, interrupt, reviews } = await setup();
	h.setResponses([call("create_goal", { objective: "measure", token_budget: 50000 }), interrupt]);
	await session.prompt("set a goal");
	await session.prompt("/goal status");
	h.setResponses([call("get_goal"), answer("scheduled")]);
	await session.sendUserMessage("scheduled");
	const before = getToolResult(h, "get_goal").details.goal;
	expect(before.status).toBe("paused");
	expect(line()).toContain("send to resume");

	h.setResponses([call("get_goal"), answer("partial"), call("update_goal", { status: "complete" }), answer("done")]);
	await session.prompt("measure memory first");
	const after = getToolResult(h, "get_goal").details.goal;
	expect(after.status).toBe("active");
	expect(after.tokensUsed).toBeGreaterThan(before.tokensUsed);
	expect(session.messages.filter((m) => m.role === "custom" && m.customType === "goal.continuation")).toHaveLength(1);
	expect(reviews()).toHaveLength(0);
});

test.each(["/goal pause", "/goal budget 1", "restore", "abort"])("Goal stays paused after %s", async (cause) => {
	const { h, session, line, interrupt } = await setup();
	const stop = cause === "abort" ? answer("", { stopReason: "aborted" }) : interrupt;
	h.setResponses([call("create_goal", { objective: "inspect" }), stop, call("get_goal"), answer("ordinary")]);
	await session.prompt("set a goal");
	if (cause.startsWith("/")) await session.prompt(cause);
	if (cause === "restore") await session.extensionRunner.emit({ type: "session_start", reason: "resume" });
	await session.prompt("side question");
	expect(line()).toContain("paused");
	expect(getToolResult(h, "get_goal").details.goal.status).toBe("paused");
});

test("a scheduled message, a question and a different result leave a valid wait intact", async () => {
	const { h, session, api, line, reviews } = await setup();
	const job = registerProducer(api, "job", (id) => id === "1");
	h.setResponses([checkpoint(), waiting(), answer("scheduled"), answer("side"), done(), answer("complete"), done()]);
	await session.prompt("start");
	expect(line()).toContain("waiting #1");
	expect(completionSuppressed(api)).toBe(true);
	job.received("2");
	await session.sendUserMessage("scheduled");
	await session.prompt("why p95?");
	expect(line()).toContain("waiting #1");
	api.sendMessage(
		{ customType: "test", display: true, content: "result" },
		{ triggerTurn: true, onDelivered: () => job.received("1") },
	);
	await vi.waitFor(() => expect(h.getPendingResponseCount()).toBe(0));
	expect(reviews()).toHaveLength(2);
	expect(completionSuppressed(api)).toBe(false);
});

test("an undeliverable wait is rejected, and a muted wait pauses", async () => {
	const { h, session, api, line, reviews } = await setup();
	h.setResponses([waiting(), done("could not wait")]);
	await session.prompt("wait");
	expect(reviews()).toHaveLength(1);
	const job = registerProducer(api, "job", () => true);
	h.setResponses([waiting()]);
	await session.prompt("start");
	job.muted();
	expect(line()).toContain("paused");
});

test("workspace loss during review disables continuation", async () => {
	const { h, session, api, line } = await setup();
	const workspace = createActiveWorkspacePublisher(api, { phase: "ready", workspace: { assertActive() {} } });
	h.setResponses([
		answer("first"),
		async () => {
			workspace.publish({ phase: "failed", label: "fixture", reason: "lost" });
			return answer("no local retry");
		},
	]);
	await session.prompt("inspect");
	expect(h.faux.state.callCount).toBe(2);
	expect(line()).toContain("paused");
});

test("mode switches preserve the prefix and the first post-compaction request", async () => {
	const { h, session } = await setup({ enabled: false });
	const requests: unknown[][] = [];
	const capture = (response: ReturnType<typeof answer>) => (context: { messages: unknown[] }) => {
		requests.push(structuredClone(context.messages));
		return response;
	};
	h.setResponses([
		capture(answer("off")),
		capture(answer("first")),
		done(),
		capture(answer("after")),
		done(),
		capture(answer("off again")),
	]);
	await session.prompt("one");
	await session.prompt("/persist on");
	await session.prompt("/persist on");
	await session.prompt("two");
	h.sessionManager.appendCompaction("synthetic summary", null, 800);
	session.refreshContext();
	await session.prompt("three");
	await session.prompt("/persist off");
	await session.prompt("four");
	expect(requests).toHaveLength(4);
	expect(requests[1].slice(0, requests[0].length)).toEqual(requests[0]);
	expect(requests[3].slice(0, requests[2].length)).toEqual(requests[2]);
	for (const messages of requests.slice(1))
		expect(JSON.stringify(messages).match(/has chosen Persist/g)).toHaveLength(1);
});

test.each(["print", "rpc"])("leaves %s requests alone", async (mode) => {
	const { h, session, reviews } = await setup({ mode });
	h.setResponses([answer("ordinary")]);
	await session.prompt("one");
	expect(reviews()).toHaveLength(0);
	expect(session.getActiveToolNames()).not.toContain("yield_turn");
});

test("control rendering is quiet by default, exposes errors and respects terminal width", () => {
	initTheme("dark", false);
	const { theme } = createTestUiContext();
	const render = controlRenderers("Checkpoint");
	const content = [{ type: "text", text: "Invalid source" }];
	const context = { args: { progress: "sample" } };
	expect(render.renderCall({}, theme, context).render(60)).toEqual([]);
	expect(render.renderResult({ content }, { expanded: false }, theme, context).render(60)).toEqual([]);
	expect(render.renderResult({ content }, { expanded: true }, theme, context).render(60).join("")).toContain("sample");
	expect(
		render
			.renderResult({ content }, { expanded: false }, theme, { ...context, isError: true })
			.render(60)
			.join(""),
	).toContain("Invalid source");
	for (const width of [8, 23, 24, 52, 88]) {
		const rows = checkpointRows({ progress: "界🚀".repeat(60), next: "check\nagain" }, theme, width);
		expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
	}
});

test("a redundant next field on done is harmless and cannot schedule work", async () => {
	const { h, session, reviews, line } = await setup();
	h.setResponses([answer("answer"), call("yield_turn", { reason: "done", next: "unused" })]);
	await session.prompt("check");
	expect(reviews()).toHaveLength(1);
	expect(getToolResult(h, "yield_turn").isError).toBe(false);
	expect(line()).not.toContain("paused");
});

test("abort after a review draft prevents recovery even if the draft commits", async () => {
	const seen = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { h, session, line } = await setup({
		extra(pi) {
			pi.on("agent_before_settle", async () => {
				seen.resolve();
				await release.promise;
			});
		},
	});
	h.setResponses([answer("first"), answer("never")]);
	const prompt = session.prompt("start");
	await seen.promise;
	const abort = session.abort();
	release.resolve();
	await Promise.all([prompt, abort]);
	expect(h.faux.state.callCount).toBe(1);
	expect(line()).toContain("paused");
});

test("the first request after Esc has the correction, checkpoint and active Persist tools", async () => {
	const { h, session, line, reviews, api, interrupt } = await setup();
	h.setResponses([checkpoint(), interrupt]);
	await session.prompt("investigate");
	expect(line()).toContain("send to resume");
	expect(completionSuppressed(api)).toBe(true);
	await session.prompt("/persist status");
	expect(h.faux.state.callCount).toBe(2);

	let request = "";
	h.setResponses([
		(context) => {
			request = JSON.stringify(context.messages);
			return done("verified");
		},
		done(),
	]);
	await session.prompt("check memory first");
	expect(request).toContain("check memory first");
	expect(request).toContain("Only warm improved");
	expect(request).not.toContain("Persist is paused");
	expect(reviews()[0].content).toContain("Only warm improved");
	expect(getToolResult(h, "yield_turn").isError).toBe(false);
	expect(completionSuppressed(api)).toBe(false);
});

test("F8 pauses during work and off cancels an idle timer", async () => {
	const { h, session, line, shortcut } = await setup();
	h.setResponses([
		async () => {
			await shortcut();
			return answer("finishing current response");
		},
	]);
	await session.prompt("first");
	expect(line()).toContain("paused");
	await session.extensionRunner.emit({ type: "ui_interrupt" });
	h.setResponses([answer("ordinary")]);
	await session.prompt("side question");
	expect(line()).toContain("paused");
	await session.prompt("/persist off");
	await session.prompt("/persist on");
	h.setResponses([call("yield_turn", { reason: "waiting", seconds: 1, next: "check" })]);
	await session.prompt("recheck in one second");
	expect(line()).toContain("waiting");
	await session.prompt("/persist off");
	await new Promise((resolve) => setTimeout(resolve, 1100));
	expect(h.faux.state.callCount).toBe(3);
	expect(line()).toBeUndefined();
});

test("timed recheck fires once after a nonmodal pause in work", async () => {
	const { h, session, line, reviews } = await setup();
	h.setResponses([call("yield_turn", { reason: "waiting", seconds: 1, next: "check" }), answer("verified"), done()]);
	await session.prompt("recheck in one second");
	expect(line()).toContain("waiting");
	await session.prompt("/persist status");
	await vi.waitFor(() => expect(h.getPendingResponseCount()).toBe(0), { timeout: 2500 });
	expect(reviews()).toHaveLength(1);
	expect(h.eventsOfType("agent_settled")).toHaveLength(2);
});

test("branch restoration restores a checkpoint without resurrecting a live wait", async () => {
	const { h, session, api, line, ui } = await setup();
	registerProducer(api, "job", () => true);
	h.setResponses([checkpoint(), waiting()]);
	await session.prompt("measure");
	const leaf = h.sessionManager.getLeafId();
	await session.prompt("/persist off");
	const oldLeafId = h.sessionManager.getLeafId();
	h.sessionManager.branch(leaf);
	session.refreshContext();
	await session.extensionRunner.emit({ type: "session_tree", oldLeafId, newLeafId: leaf });
	expect(line()).toContain("paused");
	await session.prompt("/persist status");
	const widget = ui.setWidget.mock.calls.at(-1)[1](null, ui.theme);
	expect(widget.render(80).join(" ")).toContain("Compare cold samples");
	expect(h.faux.state.callCount).toBe(2);
});

test("provider errors and hard limits never get a review", async () => {
	const { h, session, reviews, line } = await setup();
	h.setResponses([
		answer("out", { stopReason: "length" }),
		answer("", { stopReason: "error", errorMessage: "failure" }),
	]);
	await session.prompt("one");
	expect(line()).toContain("paused");
	await session.prompt("/persist off");
	await session.prompt("/persist on");
	await session.prompt("two");
	expect(line()).toContain("paused");
	expect(reviews()).toHaveLength(0);
});

test("carries a working checkpoint into the first automatic Horizon request and freezes the prefix", async () => {
	let compact = true;
	const { h, session } = await setup({
		extra(pi) {
			pi.on("context", (event) => {
				const messages = formatCheckpointMessages(event.messages);
				if (messages) return { messages };
			});
			pi.on("session_compaction_check", (event) => {
				if (!compact || !event.context.messages.some((m) => m.role === "toolResult")) return { action: "send" };
				compact = false;
				return { action: "compact" };
			});
			pi.on("session_before_compact", (event) => ({
				compaction: {
					summary: "[compact-horizon]\n\nsynthetic handoff",
					firstKeptEntryId: null,
					placement: "after-retained",
					tokensBefore: event.preparation.tokensBefore,
				},
			}));
		},
	});
	h.settingsManager.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 1 } });
	h.sessionManager.appendMessage({ role: "user", content: "earlier context", timestamp: 1 });
	h.sessionManager.appendMessage(answer("earlier response"));
	session.refreshContext();
	const requests: string[] = [];
	h.setResponses([
		checkpoint(),
		(context) => {
			requests.push(JSON.stringify(context.messages));
			return call("checkpoint", { progress: "New finding", next: "Report" });
		},
		(context) => {
			requests.push(JSON.stringify(context.messages));
			return answer("updated");
		},
		done(),
	]);
	await session.prompt("check");
	expect(requests).toHaveLength(2);
	for (const request of requests) {
		expect(request).toContain("synthetic handoff");
		expect(request).toContain("Another language model");
		expect(request.match(/has chosen Persist/g)).toHaveLength(1);
		expect(request).toContain("Only warm improved");
	}
	const prefix = JSON.parse(requests[0]);
	expect(JSON.parse(requests[1]).slice(0, prefix.length)).toEqual(prefix);
});

async function interruptedWork(owner: string) {
	const fixture = await setup();
	const { h, session, interrupt, line } = fixture;
	h.setResponses(owner === "Goal" ? [call("create_goal", { objective: "verify" }), interrupt] : [interrupt]);
	await session.prompt("verify");
	expect(line()).toContain("send to resume");
	return fixture;
}

test.each(["Goal", "Persist"])("F8 resumes %s immediately after Esc", async (owner) => {
	const { h, shortcut, line } = await interruptedWork(owner);
	h.setResponses(owner === "Goal" ? [call("update_goal", { status: "complete" }), answer("done")] : [answer("done"), done()]);
	await shortcut();
	await vi.waitFor(() => expect(h.getPendingResponseCount()).toBe(0));
	expect(line()).not.toContain("send to resume");
});

test.each(["Goal", "Persist"])("changing workspace cancels automatic %s resumption", async (owner) => {
	const { h, session, api, line } = await interruptedWork(owner);
	createActiveWorkspacePublisher(api, { phase: "ready", workspace: { assertActive() {} } });
	h.setResponses([answer("ordinary")]);
	await session.prompt("where am I?");
	expect(line()).toContain("paused");
});

test("new steering during review invalidates the old confirmation", async () => {
	const { h, session, reviews } = await setup();
	h.setResponses([
		answer("old result"),
		async () => {
			await session.steer("also check memory");
			return done();
		},
		answer("new result"),
		done(),
	]);
	await session.prompt("check cold start");
	expect(h.getPendingResponseCount()).toBe(0);
	expect(reviews()).toHaveLength(2);
	expect(h.eventsOfType("agent_settled")).toHaveLength(1);
});

test("off during a request prevents review and does not start a new request", async () => {
	const { h, session, reviews, line } = await setup();
	h.setResponses([
		async () => {
			await session.prompt("/persist off");
			return answer("answer");
		},
	]);
	await session.prompt("check");
	expect(h.faux.state.callCount).toBe(1);
	expect(reviews()).toHaveLength(0);
	expect(line()).toBeUndefined();
});

test("a timer cannot rearm itself indefinitely without a check", async () => {
	const { h, session, reviews, line } = await setup();
	const timed = () => call("yield_turn", { reason: "waiting", next: "check", seconds: 1 });
	h.setResponses([timed(), timed(), timed()]);
	await session.prompt("monitor");
	await vi.waitFor(() => expect(line()).toContain("paused"), { timeout: 2500 });
	expect(reviews()).toHaveLength(1);
	expect(h.faux.state.callCount).toBe(3);
});

test("a fresh Goal claims a paused request and clearing it does not resume old work", async () => {
	const { h, session, shortcut, line } = await setup();
	h.setResponses([answer("early"), answer("again")]);
	await session.prompt("first");
	expect(line()).toContain("paused");
	h.setResponses([
		call("create_goal", { objective: "temporary" }),
		call("update_goal", { status: "complete" }),
		answer("finished"),
	]);
	await session.prompt("create a temporary goal");
	await session.prompt("/goal clear");
	await shortcut();
	expect(h.faux.state.callCount).toBe(5);
	expect(line()).not.toContain("paused");
});

test("rings once for confirmed completion and stays quiet while waiting or paused", async () => {
	const { h, session, api, shortcut } = await setup({ extra: notifications });
	const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	const rings = () => output.mock.calls.filter(([text]) => String(text).includes("\x07")).length;
	registerProducer(api, "job", () => true);
	h.setResponses([waiting(), answer("answer"), done()]);
	await session.prompt("start");
	await new Promise((resolve) => setTimeout(resolve, 140));
	expect(rings()).toBe(0);
	await shortcut();
	await session.prompt("side question");
	await new Promise((resolve) => setTimeout(resolve, 140));
	expect(rings()).toBe(0);
	await session.prompt("/persist off");
	await session.prompt("/persist on");
	h.setResponses([answer("answer"), done()]);
	await session.prompt("finish");
	await vi.waitFor(() => expect(rings()).toBe(1));
});

test("interrupting a wait and resuming does not turn a reserved choice into permission", async () => {
	const { h, session, shortcut, line, api } = await setup();
	registerProducer(api, "job", () => true);
	h.setResponses([waiting(), call("yield_turn", { reason: "needs_user" }, "Approve the dependency?")]);
	await session.prompt("measure");
	await session.prompt("ask first");
	await session.extensionRunner.emit({ type: "ui_interrupt" });
	await shortcut();
	await shortcut();
	expect(line()).toContain("needs input");
	expect(h.faux.state.callCount).toBe(2);
});
