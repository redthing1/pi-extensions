import { Type, type Static } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { controlRenderers } from "../ui/presentation.ts";
import type { Proposal } from "./policy.ts";
import type { Persist } from "./runtime.ts";

const line = Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" });
const yieldParams = Type.Object(
	{
		reason: Type.Union([
			Type.Literal("done"),
			Type.Literal("blocked"),
			Type.Literal("needs_user"),
			Type.Literal("waiting"),
		]),
		next: Type.Optional(Type.String({ maxLength: 500, description: "Next action on wake. Omit unless waiting." })),
		job: Type.Optional(Type.String({ minLength: 1 })),
		child: Type.Optional(Type.String({ minLength: 1 })),
		seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86400 })),
		cancelWait: Type.Optional(Type.Boolean({ description: "Only when the user has made a previous wait irrelevant." })),
	},
	{ additionalProperties: false },
);

function proposal(args: Static<typeof yieldParams>): Proposal {
	const { reason, next, job, child, seconds, cancelWait } = args;
	const sources = [job, child, seconds].filter((source) => source !== undefined).length;
	if (reason !== "waiting") {
		if (sources) throw new Error("Wake sources apply only to waiting.");
		return { reason, cancelWait };
	}
	if (sources !== 1 || !next?.trim() || cancelWait)
		throw new Error("Waiting requires next and exactly one of job, child or seconds.");
	const started = Date.now();
	const wake = job
		? { kind: "job" as const, id: job }
		: child
			? { kind: "child" as const, id: child }
			: { kind: "timer" as const, started, due: started + seconds! * 1000 };
	return { reason, next: next.trim(), wake };
}

export function registerPersistTools(pi: ExtensionAPI, persist: Persist) {
	pi.registerTool({
		name: "checkpoint",
		label: "Checkpoint",
		exposure: "model-only",
		description: "Persist only. Save a material finding and the next useful action. Continue working.",
		parameters: Type.Object({ progress: line, next: line }, { additionalProperties: false }),
		...controlRenderers("Checkpoint"),
		async execute(_id, args) {
			const run = persist.requireRun();
			return {
				content: [{ type: "text", text: "Checkpoint recorded." }],
				details: { progress: args.progress.trim(), next: args.next.trim() },
				terminate: run.checkpointLimitReached,
			};
		},
	});
	pi.registerTool({
		name: "yield_turn",
		label: "Yield",
		exposure: "model-only",
		description:
			"Persist only. Internal control after a visible reply. For done send only reason. Waiting requires next and exactly one job, child or user-requested delay in seconds.",
		parameters: yieldParams,
		...controlRenderers("Yield"),
		async execute(_id, args) {
			persist.requireRun();
			try {
				const details = proposal(args);
				if (details.reason === "waiting" && !persist.available(details.wake)) {
					throw new Error(
						details.wake.kind === "timer"
							? "Perform the scheduled check before setting another timer."
							: "No pending automatic delivery for this source.",
					);
				}
				return { content: [{ type: "text", text: "Handoff proposed." }], details, terminate: true };
			} catch (error) {
				return { content: [{ type: "text", text: String(error) }], details: undefined, isError: true, terminate: true };
			}
		},
	});
}
