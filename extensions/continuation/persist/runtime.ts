import type {
	AgentBeforeSettleEvent,
	BoundaryResult,
	ExtensionAPI,
	ExtensionContext,
	TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { canDeliver, observeDelivery } from "../../shared/continuation.ts";
import { Run, type Checkpoint, type State, type Wake } from "./policy.ts";
import { PersistStore, reminder, review } from "./store.ts";

export class Persist {
	readonly store: PersistStore;
	private run?: Run;
	private timer?: ReturnType<typeof setTimeout>;
	private prompting = false;
	private pausedFrom?: State["phase"];

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly ready: () => boolean,
		private readonly changed: () => void,
		private readonly warn: (reason: string) => void,
	) {
		this.store = new PersistStore(pi);
		observeDelivery(
			pi,
			(delivery) => {
				const wake = this.state.wake ?? this.run?.proposedWake();
				if (wake && wake.kind !== "timer" && wake.kind === delivery.kind && wake.id === delivery.id) {
					this.begin(true);
				}
			},
			(kind) => {
				if (this.state.wake?.kind === kind) this.pause("Automatic updates disabled");
			},
		);
	}

	get state() {
		return this.store.state;
	}
	get reviewing() {
		return !!this.run?.reviewing;
	}

	requireRun(): Run {
		if (!this.run || !this.ready()) throw new Error("Persist is inactive for this request. Return a normal response.");
		return this.run;
	}

	available(wake: Wake) {
		if (wake.kind === "timer") return !this.run?.timedRecheck;
		return canDeliver(this.pi, wake);
	}

	reset() {
		this.run = undefined;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.prompting = false;
		this.pausedFrom = undefined;
	}

	setEnabled(enabled: boolean) {
		if (enabled === this.store.enabled) return;
		this.reset();
		this.store.setEnabled(enabled);
		this.changed();
	}

	// A direct question may interrupt a wait without consuming the result.
	begin(delivered = false) {
		if (!this.store.enabled || this.state.phase === "paused" || !this.ready()) return;
		this.run ??= new Run();
		this.run.freshWork(delivered && this.state.wake?.kind === "timer");
		const state = this.state.phase === "idle" ? {} : this.state;
		this.save({ ...state, phase: "working", wake: delivered ? undefined : this.state.wake });
	}

	pause(reason?: string) {
		if (!this.store.enabled || this.state.phase === "paused") return;
		this.reset();
		this.pausedFrom = this.state.phase;
		this.save({ ...this.state, phase: "paused", wake: undefined });
		if (reason) this.warn(reason);
	}

	workspaceChanged() {
		this.interrupt("Workspace changed");
		this.pausedFrom = undefined;
	}

	cede() {
		this.pausedFrom = undefined;
		if (!this.run && !this.state.wake) return;
		this.reset();
		this.save({ phase: "idle" });
	}

	interrupt(reason?: string) {
		if (this.run || this.state.wake) this.pause(reason);
	}

	togglePause(ctx: ExtensionContext) {
		if (this.state.phase !== "paused") {
			this.pause();
			return;
		}
		if (!this.ready()) return this.warn("Workspace unavailable");
		const previous = this.pausedFrom;
		this.pausedFrom = undefined;
		const resume = previous === "working" || previous === "waiting";
		this.save({ ...this.state, phase: resume ? "working" : (previous ?? "idle") });
		if (resume && ctx.isIdle() && !ctx.hasPendingMessages()) {
			this.launch("Resume unfinished work within the user's latest instructions. Ask for any outstanding permission.");
		} else if (resume) {
			this.begin();
		}
	}

	turn(event: TurnEndEvent) {
		if (!this.run) return;
		this.run.turn(event);
		const checkpoint = event.toolResults.findLast((r) => r.toolName === "checkpoint" && !r.isError);
		if (checkpoint?.details) {
			const { progress, next } = checkpoint.details as Checkpoint;
			this.save({ ...this.state, progress, next });
		} else this.changed();
	}

	beforeSettle(event: AgentBeforeSettleEvent, ctx: ExtensionContext): BoundaryResult | undefined {
		const run = this.run;
		if (
			!run ||
			event.continue ||
			event.context.pendingMessages.length ||
			event.outcome !== "completed" ||
			ctx.signal?.aborted ||
			!this.ready()
		)
			return;
		const decision = run.decide(this.state, (wake) => this.available(wake));
		switch (decision.action) {
			case "review":
				return {
					continue: true,
					entries: [
						...event.entries,
						{
							type: "custom_message",
							customType: "persist.review",
							display: false,
							content: [decision.issue, review].filter(Boolean).join("\n") + reminder(this.state),
						},
					],
					onCommitted: () => {
						if (this.run !== run) return;
						run.reviewCommitted();
						this.changed();
					},
				};
			case "pause":
				this.pause(decision.reason);
				return;
			case "defer":
				return;
			case "accept":
				this.save(decision.state);
				return;
		}
	}

	settled(aborted: boolean, ctx: ExtensionContext) {
		if (aborted || (this.run && this.state.phase === "working")) this.interrupt();
		this.run = undefined;
		this.schedule(ctx);
	}

	prompt(active: boolean, ctx: ExtensionContext) {
		this.prompting = active;
		this.schedule(ctx);
	}

	private save(state: State) {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.store.save(state);
		this.changed();
	}

	private schedule(ctx: ExtensionContext) {
		const wake = this.state.wake;
		if (!wake || this.run || this.prompting || this.timer) return;
		if (!this.available(wake)) return this.pause("Automatic result unavailable");
		if (wake.kind !== "timer") return;
		this.timer = setTimeout(
			() => {
				this.timer = undefined;
				if (this.state.wake !== wake || this.prompting || !ctx.isIdle() || ctx.hasPendingMessages()) return;
				if (!this.ready()) return this.workspaceChanged();
				this.launch(
					"Timed recheck after " +
						Math.round((Date.now() - wake.started) / 1000) +
						"s. Reassess the request and stopping conditions.",
				);
			},
			Math.max(0, wake.due - Date.now()),
		);
	}

	private launch(content: string) {
		this.pi.sendMessage(
			{
				customType: "persist.resume",
				display: false,
				content: content + reminder(this.state),
			},
			{ triggerTurn: true, deliverAs: "followUp", onDelivered: () => this.begin(true) },
		);
	}
}
