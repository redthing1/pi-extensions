import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Checkpoint, State } from "./policy.ts";

const MODE = "persist.mode";
const STATE = "persist.state";
const paused = "Persist is paused. Return ordinary answers without using checkpoint or yield_turn.";
const standing = `The user has chosen Persist. Follow active requests through to a verified result within the scope given. A design discussion is done when you have given a supported recommendation. Implement only with agreement. Respect pauses, time limits and reserved decisions. An explicit Goal takes precedence until it ends. Scheduled and unrelated automated requests do not start Persist work.

Share useful work early. Answer questions as they arrive, incorporate corrections and resume unfinished work. Test the most important weakness in your first good result. Take another approach if it could materially improve the outcome.

Use checkpoint when a finding changes your next action. Continue independent work while choices are open. Give the user one self-contained answer in ordinary text. Then call yield_turn alone. The call is internal and never displays your answer.
- done: the requested outcome is complete, including a short answer or recommendation.
- needs_user: a concrete question or permission request is already visible and only the user can unblock you.
- blocked: explain the obstacle and what would resolve it.
- waiting: only for a pending job or child with automatic delivery, or a timed recheck requested by the user. Reassess on return.`;

export const review = `Compare the user's active requests and latest feedback with what you actually verified. What would you do if they said “keep going”? Take the next worthwhile authorized step now. If the request is satisfied, call yield_turn with reason "done" now. A recommendation completes a discussion. Supply any missing answer in plain text before the call. If the user already has the answer, call the tool with no text. Never repeat an answer. Use needs_user for a decision, blocked for a genuine obstacle, and waiting only for a live wake source.`;

export function reminder({ progress, next }: Checkpoint): string {
	if (!progress && !next) return "";
	return "\nAdvisory checkpoint (superseded by user direction): " + JSON.stringify({ progress, next });
}

function mode(details: unknown): boolean | undefined {
	if (details && typeof details === "object" && "enabled" in details && typeof details.enabled === "boolean") {
		return details.enabled;
	}
	return undefined;
}

export class PersistStore {
	enabled = false;
	state: State = { phase: "idle" };
	private committed = false;
	private cut?: { timestamp: number; enabled: boolean; note: string };

	constructor(private readonly pi: ExtensionAPI) {}

	restore(ctx: ExtensionContext) {
		this.committed = this.enabled = false;
		this.cut = undefined;
		this.state = { phase: "idle" };
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "compaction") this.compacted(Date.parse(entry.timestamp));
			if (entry.type === "custom_message" && entry.customType === MODE) {
				this.committed = this.enabled = mode(entry.details) === true;
				this.state = { phase: "idle" };
			}
			if (!this.enabled || entry.type !== "custom" || entry.customType !== STATE) continue;
			const data = entry.data as Partial<State> | undefined;
			if (!data?.phase || !["idle", "working", "waiting", "paused", "blocked", "needs_user"].includes(data.phase))
				continue;
			this.state = {
				phase: data.phase,
				progress: typeof data.progress === "string" ? data.progress : undefined,
				next: typeof data.next === "string" ? data.next : undefined,
			};
		}
		// A branch never restores live producer handles, timers or an in-flight run.
		if (this.state.phase === "working" || this.state.phase === "waiting") this.state.phase = "paused";
	}

	setEnabled(enabled: boolean) {
		if (enabled === this.enabled) return;
		this.enabled = enabled;
		this.state = { phase: "idle" };
		this.pi.sendMessage(
			{
				customType: MODE,
				content: enabled ? standing : "Persist is off. Stop using checkpoint and yield_turn.",
				details: { enabled },
				display: false,
			},
			{
				triggerTurn: false,
				onDelivered: () => {
					this.committed = enabled;
				},
			},
		);
	}

	save(state: State) {
		const wasPaused = this.state.phase === "paused";
		this.state = state;
		this.pi.appendEntry(STATE, state);
		if (wasPaused !== (state.phase === "paused")) {
			this.pi.sendMessage(
				{
					customType: "persist.pause",
					display: false,
					content: wasPaused ? "Persist has resumed. Follow the user's latest direction." : paused,
				},
				{ triggerTurn: false },
			);
		}
	}

	compacted(timestamp: number) {
		if (this.cut?.timestamp === timestamp) return;
		this.cut = {
			timestamp,
			enabled: this.committed,
			note: this.state.phase === "paused" ? "\n" + paused : this.state.phase === "idle" ? "" : reminder(this.state),
		};
	}

	project(messages: AgentMessage[]): AgentMessage[] | undefined {
		const summary = messages.findIndex((m) => m.role === "compactionSummary");
		if (summary < 0) return;
		// Automatic compaction prepares its first request before session_compact.
		// Freeze the projection here so subsequent progress cannot change the prefix.
		const timestamp = messages[summary].timestamp;
		this.compacted(timestamp);
		if (!this.cut?.enabled) return;
		const first = messages.find((m) => m.role === "custom" && m.customType === MODE);
		const retained = first?.role === "custom" && mode(first.details);
		const content = ((retained ? "" : standing) + this.cut.note).trim();
		if (!content) return;
		const projected = [...messages];
		projected.splice(summary + 1, 0, {
			role: "custom",
			customType: "persist.handoff",
			content,
			display: false,
			timestamp,
		});
		return projected;
	}
}
