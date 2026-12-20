import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GoalAccounting, type GoalUsageDelta } from "./accounting.js";
import {
	accountGoalUsage,
	blockGoal,
	budgetExhausted,
	clearGoalProviderError,
	completeGoal,
	createGoal,
	markGoalProviderError,
	markBudgetNoticeSent,
	pauseGoal,
	resumeGoal,
	resumeOnMessage,
	setGoalBudget,
} from "./domain.js";
import { completionBudgetReport, loopStatus, remainingTokens } from "./format.js";
import { budgetLimitPrompt, continuationPrompt } from "./prompts.js";
import { GoalStore } from "./store.js";
import {
	GOAL_BUDGET_MESSAGE,
	GOAL_CONTINUATION_MESSAGE,
	type Goal,
	type GoalLoopStatus,
	type GoalMutationResult,
	type GoalStateReason,
	type GoalToolResponse,
} from "./types.js";

type GoalChangeReason = "pause" | "resume" | "budget" | "complete" | "blocked";

export class GoalRuntime {
	private readonly store: GoalStore;
	private readonly accounting = new GoalAccounting();
	private continuationQueued = false;
	private settledOutcome: "error" | "success" | "interrupted" | "aborted" | undefined;

	constructor(private readonly pi: ExtensionAPI, private readonly changed: (ctx: ExtensionContext) => void = () => {}) {
		this.store = new GoalStore(pi);
	}

	restore(ctx: ExtensionContext): void {
		this.accounting.clear();
		this.resetContinuation();
		this.store.restore(ctx);
		this.changed(ctx);
	}

	goal(): Goal | null {
		return this.store.goal();
	}

	displayGoal(): Goal | null {
		const goal = this.goal();
		if (!goal) return null;
		return { ...goal, timeUsedMs: goal.timeUsedMs + this.accounting.liveElapsedMs(goal) };
	}

	response(includeCompletionReport = false): GoalToolResponse {
		const goal = this.displayGoal();
		return {
			goal,
			remainingTokens: goal ? remainingTokens(goal) : undefined,
			loop: this.loopStatus(),
			completionBudgetReport: includeCompletionReport && goal ? completionBudgetReport(goal) : undefined,
		};
	}

	loopStatus(): GoalLoopStatus {
		return loopStatus(this.goal(), this.continuationQueued);
	}

	createFromTool(objective: string, tokenBudget: number | undefined, ctx: ExtensionContext): GoalMutationResult {
		const current = this.goal();
		if (current && current.status !== "complete") {
			throw new Error("cannot create a new goal because this session has an unfinished goal; complete the existing goal first");
		}
		const next = createGoal(objective, tokenBudget);
		this.resetContinuation();
		this.commit(next, current ? "replace" : "create", ctx);
		this.accounting.startTurn(next);
		return { goal: this.displayGoal(), message: `Goal active: ${next.objective}` };
	}

	setFromUser(objective: string, tokenBudget: number | undefined, reason: "create" | "replace", ctx: ExtensionContext): GoalMutationResult {
		this.flush(ctx);
		const next = createGoal(objective, tokenBudget);
		this.resetContinuation();
		this.commit(next, reason, ctx);
		this.maybeContinue(ctx);
		return { goal: this.displayGoal(), message: `Goal active: ${next.objective}` };
	}

	pause(ctx: ExtensionContext): GoalMutationResult {
		this.changeGoal(ctx, "pause", (goal) => pauseGoal(goal, "user"));
		return { goal: this.displayGoal(), message: "Goal paused" };
	}

	// Keep accounting live until the interrupted turn's final usage has arrived.
	interrupt(ctx: ExtensionContext): void {
		if (!ctx.isIdle() && this.loopStatus().enabled) this.settledOutcome = "interrupted";
	}

	workspaceChanged(ctx: ExtensionContext): void {
		const goal = this.goal();
		if (goal && (goal.status === "active" || goal.pauseReason === "interrupted")) {
			this.changeGoal(ctx, "pause", (current) => pauseGoal(current));
		}
	}

	onUserMessage(ctx: ExtensionContext): void {
		const goal = this.goal();
		if (!goal || !resumeOnMessage(goal)) return;
		// Pi delivered this prompt after turn_start. Charge this turn without launching another.
		this.accounting.startTurn(this.changeGoal(ctx, "resume", resumeGoal));
	}

	resume(ctx: ExtensionContext): GoalMutationResult {
		this.changeGoal(ctx, "resume", resumeGoal);
		this.maybeContinue(ctx);
		return { goal: this.displayGoal(), message: "Goal resumed" };
	}

	togglePause(ctx: ExtensionContext): GoalMutationResult {
		return this.loopStatus().enabled ? this.pause(ctx) : this.resume(ctx);
	}

	clear(ctx: ExtensionContext): GoalMutationResult {
		this.flush(ctx);
		this.resetContinuation();
		this.store.commit(null, "clear");
		this.changed(ctx);
		return { goal: null, message: "Goal cleared" };
	}

	setBudget(tokenBudget: number | undefined, ctx: ExtensionContext): GoalMutationResult {
		this.changeGoal(ctx, "budget", (goal) => setGoalBudget(goal, tokenBudget));
		this.maybeContinue(ctx);
		return {
			goal: this.displayGoal(),
			message: tokenBudget === undefined ? "Goal budget cleared" : `Goal budget set: ${tokenBudget} tokens`,
		};
	}

	completeFromTool(ctx: ExtensionContext): GoalMutationResult {
		this.changeGoal(ctx, "complete", completeGoal);
		return { goal: this.displayGoal(), message: "Goal complete" };
	}

	blockFromTool(ctx: ExtensionContext): GoalMutationResult {
		this.changeGoal(ctx, "blocked", blockGoal);
		return { goal: this.displayGoal(), message: "Goal blocked" };
	}

	onTurnStart(ctx: ExtensionContext): void {
		this.continuationQueued = false;
		this.accounting.startTurn(this.goal());
		this.changed(ctx);
	}

	onMessageEnd(message: AgentMessage, ctx: ExtensionContext): void {
		if (message.role !== "assistant") return;
		this.applyUsage(this.accounting.accountAssistantMessage(message, this.goal()), ctx);
	}

	onTurnEnd(ctx: ExtensionContext): void {
		this.applyUsage(this.accounting.finish(this.goal()), ctx);
		this.changed(ctx);
	}

	onAgentEnd(messages: AgentMessage[]): void {
		if (this.settledOutcome === "interrupted") return;
		const assistant = messages.findLast((message) => message.role === "assistant");
		if (!assistant) return;
		const { stopReason } = assistant;
		this.settledOutcome = stopReason === "error" || stopReason === "aborted" ? stopReason : "success";
	}

	onAgentSettled(ctx: ExtensionContext, aborted = false): void {
		const outcome = this.settledOutcome;
		if (aborted || outcome === "aborted" || outcome === "interrupted") {
			if (this.goal()?.status !== "active") return this.resetContinuation();
			const reason = outcome === "interrupted" ? "interrupted" : undefined;
			this.changeGoal(ctx, "pause", (goal) => pauseGoal(goal, reason));
			return;
		}
		this.settledOutcome = undefined;
		if (outcome === "error") return this.markProviderError(ctx);
		if (outcome === "success") this.clearProviderError(ctx);
		this.maybeContinue(ctx);
	}

	onSessionShutdown(ctx: ExtensionContext): void {
		this.applyUsage(this.accounting.finish(this.goal()), ctx);
		this.resetContinuation();
	}

	maybeContinue(ctx: ExtensionContext): void {
		if (this.continuationQueued || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		const goal = this.goal();
		if (!goal || goal.continuationErrorAt !== undefined) return;
		if (goal.status === "budget_limited") {
			if (goal.budgetNoticeSentAt !== undefined) return;
			const noticed = markBudgetNoticeSent(goal);
			this.commit(noticed, "budget-notice", ctx);
			this.launch(ctx, GOAL_BUDGET_MESSAGE, budgetLimitPrompt(noticed));
			return;
		}
		if (goal.status !== "active" || budgetExhausted(goal)) return;
		this.launch(ctx, GOAL_CONTINUATION_MESSAGE, continuationPrompt(goal));
	}

	private launch(ctx: ExtensionContext, customType: string, content: string): void {
		this.continuationQueued = true;
		this.changed(ctx);
		this.pi.sendMessage({
			customType,
			content,
			display: false,
		}, { triggerTurn: true });
	}

	private flush(ctx: ExtensionContext): void {
		this.applyUsage(this.accounting.flush(this.goal()), ctx);
	}

	private changeGoal(
		ctx: ExtensionContext,
		reason: GoalChangeReason,
		change: (goal: Goal) => Goal,
	): Goal {
		this.flush(ctx);
		this.resetContinuation();
		const next = change(this.requireGoal());
		this.commit(next, reason, ctx);
		return next;
	}

	private applyUsage(delta: GoalUsageDelta | undefined, ctx: ExtensionContext): void {
		if (!delta) return;
		const goal = this.goal();
		if (!goal) return;
		const next = accountGoalUsage(goal, delta.timeMs, delta.tokens);
		if (next === goal) return;
		this.commit(next, "account", ctx);
	}

	private commit(goal: Goal, reason: Exclude<GoalStateReason, "clear">, ctx: ExtensionContext): void {
		this.store.commit(goal, reason);
		this.changed(ctx);
	}

	private resetContinuation(): void {
		this.continuationQueued = false;
		this.settledOutcome = undefined;
	}

	private markProviderError(ctx: ExtensionContext): void {
		const goal = this.goal();
		if (!goal) return;
		const next = markGoalProviderError(goal);
		if (next !== goal) this.commit(next, "provider-error", ctx);
	}

	private clearProviderError(ctx: ExtensionContext): void {
		const goal = this.goal();
		if (!goal) return;
		const next = clearGoalProviderError(goal);
		if (next !== goal) this.commit(next, "recovered", ctx);
	}

	private requireGoal(): Goal {
		const goal = this.goal();
		if (!goal) throw new Error("No goal is currently set.");
		return goal;
	}
}
