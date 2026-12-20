import type { Theme } from "@earendil-works/pi-coding-agent";
import { safeTerminalLabel } from "@earendil-works/pi-tui";
import { resumeOnMessage } from "../goal/domain.js";
import { formatDuration, formatTokens } from "../goal/format.js";
import type { Goal } from "../goal/types.js";
import type { State } from "../persist/policy.ts";

const colors = {
	active: "accent",
	paused: "warning",
	blocked: "warning",
	budget_limited: "error",
	complete: "success",
} as const;

export function statusLine(goal: Goal | null, state: State | undefined, reviewing: boolean, theme: Theme) {
	if (state?.phase === "interrupted") return interrupted("persist", theme);
	if (state) return persistLine(state, reviewing, theme);
	if (!goal) return undefined;
	if (resumeOnMessage(goal)) return interrupted("goal", theme, usageText(goal));
	return theme.fg(colors[goal.status], `goal ${statusText(goal)}${usageText(goal)}`);
}

function interrupted(name: string, theme: Theme, usage = "") {
	return theme.fg("accent", name) + theme.fg("warning", " · send to resume" + usage);
}

function persistLine({ phase, wake }: State, reviewing: boolean, theme: Theme): string {
	let detail = reviewing ? "reviewing" : "";
	if (phase === "paused" || phase === "blocked") detail = phase;
	if (phase === "needs_user") detail = "needs input";
	if (phase === "waiting" && wake) {
		detail =
			wake.kind === "timer"
				? "waiting " + Math.ceil((wake.due - wake.started) / 1000) + "s"
				: "waiting " + (wake.kind === "job" ? "#" : "") + safeTerminalLabel(wake.id);
	}
	const color = phase === "paused" || phase === "needs_user" || phase === "blocked" ? "warning" : "muted";
	return theme.fg("accent", "persist") + (detail ? theme.fg(color, " · " + detail) : "");
}

function statusText(goal: Goal): string {
	if (goal.status === "active" && goal.continuationErrorAt !== undefined) return "active, provider error";
	return goal.status === "budget_limited" ? "budget" : goal.status;
}

function usageText(goal: Goal): string {
	if (goal.tokenBudget !== undefined) {
		return ` ${formatTokens(goal.tokensUsed)}/${formatTokens(goal.tokenBudget)}`;
	}
	if (goal.status === "active" || goal.status === "complete") {
		return ` ${formatDuration(goal.timeUsedMs)}`;
	}
	return "";
}
