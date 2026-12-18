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
	private owner?: "open" | "goal";

	constructor(private readonly pi: ExtensionAPI) {
		this.goal = new GoalRuntime(pi, () => this.goalChanged());
		this.persist = new Persist(
			pi,
			() => this.ready(),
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
				this.persist.workspaceChanged();
				if (previous.kind === "ready" && this.ctx) this.goal.pauseAfterInterrupt(this.ctx);
			}
		});
		suppressCompletionWhen(pi, () => {
			if (this.ownsGoal()) return true;
			return this.persist.store.enabled && this.persist.state.phase !== "idle";
		});
	}

	private ownsGoal() {
		const goal = this.goal.goal();
		return this.owner === "goal" || (!!goal && goal.status !== "complete");
	}

	private ready() {
		if (this.ctx?.mode !== "tui" || this.ownsGoal() || this.workspace.kind === "unavailable") return false;
		try {
			if (this.workspace.kind === "ready") this.workspace.workspace.assertActive();
			return true;
		} catch {
			return false;
		}
	}

	restore(ctx: ExtensionContext) {
		this.owner = undefined;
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
		this.owner = this.ownsGoal() ? "goal" : "open";
	}

	settled(ctx: ExtensionContext, aborted: boolean) {
		this.owner = undefined;
		this.persist.settled(aborted, ctx);
		this.goal.onAgentSettled(ctx, aborted);
		this.render();
	}

	private goalChanged() {
		if (this.ownsGoal()) {
			if (this.owner) this.owner = "goal";
			this.persist.cede();
		}
		this.render();
	}

	command(args: string, ctx: ExtensionContext) {
		if (ctx.mode !== "tui") return ctx.ui.notify("Persist requires the terminal UI.", "warning");
		if (args === "status") {
			if (!this.persist.store.enabled) return ctx.ui.notify("persist · off", "info");
			if (this.ownsGoal()) return ctx.ui.notify("persist · available after goal", "info");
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
		if (this.ownsGoal()) ctx.ui.notify(enabled ? "persist · available after goal" : "persist · off", "info");
	}

	toggle(ctx: ExtensionContext) {
		if (this.ownsGoal()) {
			try {
				ctx.ui.notify(this.goal.togglePause(ctx).message, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		} else if (this.persist.store.enabled) {
			this.persist.togglePause(ctx);
		} else {
			ctx.ui.notify("No active goal · persist off", "info");
		}
	}

	private render() {
		if (!this.ctx) return;
		const state = !this.ownsGoal() && this.persist.store.enabled ? this.persist.state : undefined;
		this.view.update(this.ctx, this.goal.displayGoal(), state, this.persist.reviewing, () => this.render());
	}
}
