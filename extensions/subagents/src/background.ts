import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerProducer } from "../../shared/continuation.ts";
import type { SubagentScheduler } from "./scheduler.ts";
import { renderSubagentUpdates } from "./render.ts";
import type { SubagentUpdate } from "./types.ts";

/** Announce handoffs at a legal boundary; final results remain explicitly collectible. */
export function registerBackgroundRuns(pi: ExtensionAPI, scheduler: SubagentScheduler) {
	pi.registerMessageRenderer<readonly SubagentUpdate[]>("subagent-update", renderSubagentUpdates);
	let context: ExtensionContext | undefined;
	let prompting = false;
	let closed = false;
	let scheduled = false;
	let status: string | undefined;
	let generation = 0;
	const delivery = registerProducer(pi, "child", (id) => {
		if (closed) return false;
		const child = scheduler.runs().find((run) => run.id === id);
		if (!child) return false;
		if (child.finishedAt === undefined) return scheduler.canNotify([id]);
		return scheduler.notices(true).some((notice) => notice.child.id === id && notice.completion);
	});

	function prepare() {
		const delivered: Array<{
			id: string;
			completion: boolean;
			messages: ReturnType<typeof scheduler.notices>[number]["messages"];
		}> = [];
		const lines: string[] = [];
		const updates: SubagentUpdate[] = [];
		let bytes = 0;
		for (const notice of scheduler.notices(true)) {
			const messages: typeof notice.messages = [];
			for (const message of notice.messages) {
				const line = `${notice.child.id} (${notice.child.label}): ${message.text}`;
				if (bytes + Buffer.byteLength(line) > 32_000) break;
				lines.push(line);
				bytes += Buffer.byteLength(line);
				messages.push(message);
			}
			const completion = notice.completion && bytes < 30_000;
			if (completion) {
				const line = `${notice.child.id} (${notice.child.label}): ${notice.child.state}. Collect with subagent_wait.`;
				lines.push(line);
				bytes += Buffer.byteLength(line);
			}
			if (completion || messages.length) {
				delivered.push({ id: notice.child.id, completion, messages });
				updates.push({
					id: notice.child.id,
					label: notice.child.label,
					messages: messages.map((message) => message.text),
					state: completion ? notice.child.state : undefined,
					error: completion ? notice.error : undefined,
				});
			}
		}
		if (!lines.length) return undefined;
		const current = generation;
		return {
			message: {
				customType: "subagent-update",
				content: `Subagent updates:\n${lines.join("\n\n")}`,
				display: true,
				details: updates,
			},
			commit() {
				if (current !== generation) return;
				for (const notice of delivered) {
					scheduler.markNotified(notice.id, notice.completion, notice.messages);
					if (notice.completion) delivery.received(notice.id);
				}
			},
		};
	}

	function refresh() {
		if (closed || !context) return;
		const children = scheduler.runs();
		const running = children.filter((child) => child.state === "running").length;
		const queued = children.filter((child) => child.state === "queued").length;
		const ready = children.filter((child) => child.finishedAt !== undefined && !child.collected).length;
		const pending = scheduler.notices().reduce((count, notice) => count + notice.messages.length, 0);
		const next = [
			running && `${running} running`,
			queued && `${queued} queued`,
			ready && `${ready} ready`,
			pending && `${pending} pending message${pending === 1 ? "" : "s"}`,
		]
			.filter(Boolean)
			.join(" · ");
		if (next !== status) {
			status = next;
			context.ui.setStatus("subagents", next ? `Subagents: ${next}` : undefined);
		}
		if (prompting || context.signal?.aborted || !context.isIdle() || context.hasPendingMessages()) return;
		const handoff = prepare();
		if (handoff)
			pi.sendMessage(handoff.message, { triggerTurn: true, deliverAs: "followUp", onDelivered: handoff.commit });
	}

	function schedule() {
		if (scheduled || closed) return;
		scheduled = true;
		queueMicrotask(() => {
			scheduled = false;
			refresh();
		});
	}
	function mute(source?: "ui_interrupt") {
		generation++;
		scheduler.mute();
		delivery.muted(source);
	}

	const unsubscribe = scheduler.subscribe(schedule);
	pi.on("session_start", async (event, ctx) => {
		context = undefined;
		if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
			generation++;
			await scheduler.reset();
		}
		context = ctx;
		schedule();
	});
	pi.on("agent_start", (_event, ctx) => {
		context = ctx;
	});
	pi.on("turn_end", (event) => {
		if (
			closed ||
			prompting ||
			context?.signal?.aborted ||
			event.outcome !== "completed" ||
			event.context.pendingMessages.length
		)
			return;
		const handoff = prepare();
		if (!handoff) return;
		return {
			entries: [...event.entries, { type: "custom_message", ...handoff.message }],
			continue: true,
			onCommitted: handoff.commit,
		};
	});
	pi.on("ui_interrupt", (event) => mute(event.type));
	pi.on("agent_end", (event) => {
		const last = [...event.messages].reverse().find((message) => message.role === "assistant");
		if (last?.role === "assistant" && (last.stopReason === "aborted" || last.stopReason === "error")) mute();
	});
	pi.on("agent_settled", (event) => {
		if (event.aborted) mute();
		schedule();
	});
	pi.on("session_tree", (event) => {
		if (event.newLeafId !== event.oldLeafId) mute();
	});
	pi.on("session_compact", schedule);
	pi.on("session_compact_failed", (event) => {
		if (event.aborted) mute();
		schedule();
	});
	pi.on("ui_prompt_start", () => {
		prompting = true;
	});
	pi.on("ui_prompt_end", () => {
		prompting = false;
		schedule();
	});
	pi.on("session_shutdown", () => {
		closed = true;
		generation++;
		unsubscribe();
		context?.ui.setStatus("subagents", undefined);
	});
}
