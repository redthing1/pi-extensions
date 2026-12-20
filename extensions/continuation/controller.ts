import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { observeActiveWorkspace, type WorkspaceAccess } from "../shared/active-workspace.ts";
import { suppressCompletionWhen } from "../shared/continuation.ts";
import { GoalRuntime } from "./goal/runtime.ts";
import { Persist } from "./persist/runtime.ts";
import { Presentation } from "./ui/presentation.ts";

export class Controller {
	readonly goal: GoalRuntime;
	readonly persist: Persist;
	readonly view = new Presentation();
	private ctx?: ExtensionContext;
	private workspace: WorkspaceAccess = { kind: "local" };
	// Once claimed, the tail of this run stays with Goal even after completion.
	private run?: "open" | "goal";

	constructor(private readonly pi: ExtensionAPI) {
		this.goal = new GoalRuntime(pi, () => this.goalChanged());
		this.persist = new Persist(
			pi,
			() => this.owner === this.persist && this.ready(),
			() => this.render(),
			(reason) => {
				this.ctx?.ui.notify("persist · " + reason, "warning");
			},
		);
		observeActiveWorkspace(pi, (access) => {
			const previous = this.workspace;
			this.workspace = access;
			if (
				previous.kind !== access.kind ||
				(previous.kind === "ready" && access.kind === "ready" && previous.workspace !== access.workspace)
			) {
				if (this.ctx) this.owner?.workspaceChanged(this.ctx);
			}
		});
		suppressCompletionWhen(pi, () => {
			const owner = this.owner;
			return owner === this.goal || (owner === this.persist && owner.state.phase !== "idle");
		});
	}

	private get owner() {
		const goal = this.goal.goal();
		if (this.run === "goal" || (goal && goal.status !== "complete")) return this.goal;
		return this.persist.store.enabled ? this.persist : undefined;
	}

	private ready() {
		if (this.ctx?.mode !== "tui" || this.workspace.kind === "unavailable") return false;
		try {
			if (this.workspace.kind === "ready") this.workspace.workspace.assertActive();
			return true;
		} catch {
			return false;
		}
	}

	restore(ctx: ExtensionContext) {
		this.run = undefined;
		this.ctx = ctx;
		this.view.clear(ctx);
		this.persist.reset();
		if (ctx.mode === "tui") this.persist.store.restore(ctx);
		this.goal.restore(ctx);
		this.goal.maybeContinue(ctx);
	}

	shutdown(ctx: ExtensionContext) {
		this.ctx = undefined;
		this.persist.reset();
		this.goal.onSessionShutdown(ctx);
		this.view.clear(ctx);
	}

	start(ctx: ExtensionContext) {
		this.ctx = ctx;
		this.run = this.owner === this.goal ? "goal" : "open";
	}

	interrupt(ctx: ExtensionContext) {
		this.owner?.interrupt(ctx);
	}

	userMessage(ctx: ExtensionContext) {
		if (!ctx.signal?.aborted && this.ready()) this.owner?.onUserMessage(ctx);
	}

	settled(ctx: ExtensionContext, aborted: boolean) {
		this.run = undefined;
		this.persist.settled(aborted, ctx);
		this.goal.onAgentSettled(ctx, aborted);
		this.render();
	}

	private goalChanged() {
		if (this.owner === this.goal) {
			if (this.run) this.run = "goal";
			this.persist.cede();
		}
		this.render();
	}

	command(args: string, ctx: ExtensionContext) {
		if (ctx.mode !== "tui") return ctx.ui.notify("Persist requires the terminal UI.", "warning");
		if (args === "status") {
			if (!this.persist.store.enabled) return ctx.ui.notify("persist · off", "info");
			if (this.owner === this.goal) return ctx.ui.notify("persist · available after goal", "info");
			this.view.expanded = !this.view.expanded;
			return this.render();
		}
		if (args && args !== "on" && args !== "off") return ctx.ui.notify("Usage: /persist [on|off|status]", "warning");

		const enabled = args ? args === "on" : !this.persist.store.enabled;
		if (enabled && !this.pi.getActiveTools().includes("yield_turn")) {
			return ctx.ui.notify("persist · enable yield_turn in the active tools first", "warning");
		}
		if (!enabled) this.view.expanded = false;
		this.persist.setEnabled(enabled);
		if (this.owner === this.goal) ctx.ui.notify(enabled ? "persist · available after goal" : "persist · off", "info");
	}

	toggle(ctx: ExtensionContext) {
		const owner = this.owner;
		if (!owner) return ctx.ui.notify("No active goal · persist off", "info");
		try {
			const result = owner.togglePause(ctx);
			if (result) ctx.ui.notify(result.message, "info");
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
		}
	}

	private render() {
		if (!this.ctx) return;
		const state = this.owner === this.persist ? this.persist.state : undefined;
		this.view.update(this.ctx, this.goal.displayGoal(), state, this.persist.reviewing, () => this.render());
	}
}
