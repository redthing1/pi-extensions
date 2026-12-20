import type { TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { Delivery } from "../../shared/continuation.ts";

export type Wake = Delivery | { kind: "timer"; started: number; due: number };
export type Proposal =
	| { reason: "done" | "blocked" | "needs_user"; cancelWait?: boolean }
	| { reason: "waiting"; wake: Wake; next: string };

export interface Checkpoint {
	progress?: string;
	next?: string;
}

export const phases = ["idle", "working", "interrupted", "paused", "needs_user", "blocked", "waiting"] as const;
export type Phase = (typeof phases)[number];
export interface State extends Checkpoint {
	phase: Phase;
	wake?: Wake;
}

export function canResumeWork(phase?: Phase) {
	return phase === "working" || phase === "waiting" || phase === "interrupted";
}

type Decision =
	| { action: "review"; issue?: string }
	| { action: "pause"; reason: string }
	| { action: "accept"; state: State }
	| { action: "defer" };

const MAX_REVIEWS = 3;

// One outer request, including Pi's retries, queue drains and review passes.
export class Run {
	private reviews = 0;
	private stop?: Proposal | "ordinary" | "invalid";
	private answered = false;
	reviewing = false;
	private controlTurns = 0;
	timedRecheck = false;

	get checkpointLimitReached() {
		return this.controlTurns >= 2;
	}

	freshWork(timedRecheck = false) {
		this.timedRecheck = timedRecheck;
		this.stop = undefined;
		this.reviewing = false;
		this.answered = false;
		this.controlTurns = 0;
	}

	turn({ message, toolResults }: TurnEndEvent) {
		this.stop = undefined;
		if (
			message.role !== "assistant" ||
			message.stopReason === "error" ||
			message.stopReason === "aborted" ||
			message.stopReason === "length"
		)
			return;

		if (toolResults.some((r) => r.toolName !== "checkpoint" && r.toolName !== "yield_turn")) {
			this.freshWork();
			return;
		}
		if (message.content.some((part) => part.type === "text" && part.text.trim())) this.answered = true;
		if (!toolResults.length) {
			if (message.stopReason === "stop") this.stop = "ordinary";
			return;
		}
		this.controlTurns++;
		const yields = toolResults.filter((r) => r.toolName === "yield_turn");
		if (yields.length === 1 && !yields[0].isError && yields[0].details) {
			this.stop = yields[0].details as Proposal;
		} else {
			this.stop = "invalid";
		}
	}

	reviewCommitted() {
		this.reviews++;
		this.reviewing = true;
		this.stop = undefined;
	}

	proposedWake() {
		return typeof this.stop === "object" && this.stop.reason === "waiting" ? this.stop.wake : undefined;
	}

	decide(state: State, available: (wake: Wake) => boolean): Decision {
		const stop = this.stop;
		if (!stop) return { action: "defer" };
		let issue: string | undefined;
		if (stop === "invalid") {
			issue = "Use a single valid yield_turn to hand back control.";
		} else if (stop !== "ordinary") {
			if (stop.reason === "waiting") {
				if (available(stop.wake)) {
					return { action: "accept", state: { ...state, phase: "waiting", wake: stop.wake, next: stop.next } };
				}
				issue = "That wake source cannot deliver. Check the result or choose a live source.";
			} else if (!this.answered) {
				issue = "The user still needs a visible answer or question.";
			} else if (stop.reason === "needs_user") {
				return {
					action: "accept",
					state: { ...state, phase: "needs_user", wake: stop.cancelWait ? undefined : state.wake },
				};
			} else if (this.reviewing) {
				if (state.wake && !stop.cancelWait) {
					if (available(state.wake)) return { action: "accept", state: { ...state, phase: "waiting" } };
					issue = "The previous wait is unavailable. Verify its result before closing.";
				} else {
					return {
						action: "accept",
						state:
							stop.reason === "done"
								? { phase: "idle", progress: state.progress }
								: { ...state, phase: "blocked", wake: undefined },
					};
				}
			}
		}
		if (this.reviewing || this.reviews >= MAX_REVIEWS) {
			return {
				action: "pause",
				reason: issue ?? (this.reviewing ? "No confirmation after review" : "Review limit reached"),
			};
		}
		return { action: "review", issue };
	}
}
