import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import {
	FOREGROUND_WAIT_MS,
	type ExtensionToolContext,
	type ForegroundWaitOutcome,
} from "@earendil-works/pi-coding-agent";
import { errorResult, resultPage, targetSummary, toolResult } from "./results.ts";
import type { SubagentScheduler } from "./scheduler.ts";
import type { SubagentToolDetails } from "./types.ts";

interface HandoffRequest {
	operation: "start" | "wait" | "cancel";
	ids: readonly string[];
	context: ExtensionToolContext;
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback<SubagentToolDetails>;
	timeoutSeconds?: number;
	offset?: number;
}

export async function waitForHandoff(
	scheduler: SubagentScheduler,
	{
		operation,
		ids,
		context: ctx,
		signal,
		onUpdate,
		timeoutSeconds = FOREGROUND_WAIT_MS / 1000,
		offset,
	}: HandoffRequest,
): Promise<AgentToolResult<SubagentToolDetails>> {
	let release: (() => void) | undefined;
	try {
		release = scheduler.retain(ids);
		if (offset !== undefined && !scheduler.isSettled(ids))
			throw new Error("Result pages require the settled child IDs from the previous page.");
		const outcome = await ctx.foreground.wait({
			ready: () => (operation === "cancel" ? scheduler.isSettled(ids) : scheduler.hasHandoff(ids)),
			subscribe: (changed) =>
				scheduler.subscribe(() => {
					const targets = scheduler.targets(ids);
					onUpdate?.(toolResult(operation, targets, targets.map(targetSummary).join("\n")));
					changed();
				}),
			signal,
			timeoutMs: timeoutSeconds * 1000,
		});
		if (outcome === "aborted") {
			if (operation === "start") scheduler.requestCancel(ids);
			return errorResult(
				operation,
				new Error(
					operation === "start"
						? "Foreground subagent cancellation requested."
						: operation === "cancel"
							? "Stopped waiting for cancellation; cleanup continues."
							: "Subagent wait was interrupted; work remains owned by this session.",
				),
				scheduler.targets(ids),
			);
		}
		return handoff(scheduler, operation, ids, ctx, outcome, offset);
	} catch (error) {
		return errorResult(operation, error, []);
	} finally {
		release?.();
	}
}

function handoff(
	scheduler: SubagentScheduler,
	operation: "start" | "wait" | "cancel",
	ids: readonly string[],
	ctx: ExtensionToolContext,
	outcome: ForegroundWaitOutcome,
	offset?: number,
): AgentToolResult<SubagentToolDetails> {
	const targets = scheduler.targets(ids);
	let ready = targets.filter(
		(target) =>
			target.finishedAt !== undefined &&
			(operation === "cancel" ? target.state !== "completed" : !target.collected || offset !== undefined),
	);
	if (operation !== "cancel" && !ready.length && targets.every((target) => target.finishedAt !== undefined))
		ready = targets;
	const page = ready.length ? resultPage(ready, offset) : undefined;
	const lines: string[] = [];
	if (outcome !== "ready")
		lines.push(
			outcome === "released"
				? "The user chose to continue without waiting."
				: outcome === "steering"
					? "Stopped waiting to receive the user's message."
					: "Waiting allowance reached.",
		);
	let bytes = 0;
	for (const notice of scheduler.notices().filter((notice) => ids.includes(notice.child.id))) {
		const delivered: typeof notice.messages = [];
		for (const message of notice.messages) {
			const text = `${notice.child.id} (${notice.child.label}): ${message.text}`;
			if (bytes + Buffer.byteLength(text) > 16_000) break;
			bytes += Buffer.byteLength(text);
			lines.push(text);
			delivered.push(message);
		}
		if (delivered.length) ctx.onResultCommitted(() => scheduler.markNotified(notice.child.id, false, delivered));
	}
	if (page) {
		lines.push(page.text);
		if (page.nextOffset === undefined) {
			const collected = ready.filter((target) => operation !== "cancel" || target.state === "cancelled");
			ctx.onResultCommitted(() => scheduler.acknowledge(collected.map((target) => target.id)));
			for (const target of collected) target.collected = true;
		}
	}
	const active = targets.filter((target) => target.finishedAt === undefined);
	if (active.length)
		lines.push(
			active.map(targetSummary).join("\n"),
			operation === "cancel"
				? "Cancellation continues."
				: scheduler.canNotify(active.map((target) => target.id))
					? "Updates will arrive automatically."
					: "Automatic updates are paused; results remain available.",
		);
	const result = toolResult(operation, targets, lines.join("\n\n") || "No new subagent handoffs.", offset);
	result.details.waitOutcome = outcome;
	if (outcome === "timeout") result.details.timedOut = true;
	return result;
}
