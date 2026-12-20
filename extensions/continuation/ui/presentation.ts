import type { ExtensionContext, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { safeTerminalLabel, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Goal } from "../goal/types.ts";
import type { Checkpoint, State } from "../persist/policy.ts";
import { statusLine } from "./status.ts";

const hidden = { render: () => [], invalidate() {} };

export function controlRenderers(title: string): ToolRenderers {
	return {
		renderShell: "self",
		renderCall: () => hidden,
		renderResult(result, { expanded }, theme, context) {
			if (!expanded && !context.isError) return hidden;
			const heading = theme.fg(context.isError ? "error" : "toolTitle", "• " + theme.bold(title));
			const args = context.args as Record<string, unknown>;
			const text = context.isError
				? result.content.map((part) => (part.type === "text" ? part.text : "")).join(" ")
				: [
						args.reason,
						args.job && "#" + args.job,
						args.child,
						args.seconds && args.seconds + "s",
						args.progress,
						args.reason && args.reason !== "waiting" ? undefined : args.next,
					]
						.filter(Boolean)
						.join(" · ");
			return new Text(heading + theme.fg("muted", "  " + safeTerminalLabel(text)), 0, 0);
		},
	};
}

export function checkpointRows(state: Checkpoint, theme: Theme, width: number): string[] {
	const rows: string[] = [];
	for (const key of ["progress", "next"] as const) {
		const value = state[key];
		if (!value) continue;
		const indent = width >= 24 ? 10 : 0;
		const lines = wrapTextWithAnsi(safeTerminalLabel(value), Math.max(1, width - indent));
		if (!indent) rows.push(truncateToWidth(theme.fg("muted", key), width));
		for (const [i, line] of lines.slice(0, 2).entries()) {
			const label = indent ? theme.fg("muted", (i ? "" : key).padEnd(indent)) : "";
			const clipped = i === 1 && lines.length > 2;
			const text = clipped ? truncateToWidth(line, Math.max(0, width - indent - 1)) + "…" : line;
			rows.push(truncateToWidth(label + text, width));
		}
	}
	return rows.length ? rows : [truncateToWidth(theme.fg("muted", "persist · no checkpoint yet"), width)];
}

export class Presentation {
	private timer?: ReturnType<typeof setInterval>;
	private widget = false;
	expanded = false;
	inTurn = false;

	update(ctx: ExtensionContext, goal: Goal | null, state: State | undefined, reviewing: boolean, refresh: () => void) {
		if (ctx.mode !== "tui") return;
		const running = this.inTurn && goal?.status === "active";
		if (running && !this.timer) this.timer = setInterval(refresh, 1000);
		if (!running) this.stopTimer();
		ctx.ui.setStatus("continuation", statusLine(goal, state, reviewing, ctx.ui.theme));
		if (this.expanded && state) {
			ctx.ui.setWidget(
				"persist",
				(_tui, theme) => ({
					invalidate() {},
					render: (width) => checkpointRows(state, theme, width),
				}),
				{ placement: "aboveEditor" },
			);
			this.widget = true;
		} else if (this.widget) {
			ctx.ui.setWidget("persist", undefined);
			this.widget = false;
		}
	}

	clear(ctx: ExtensionContext) {
		this.stopTimer();
		this.expanded = this.inTurn = false;
		if (this.widget) ctx.ui.setWidget("persist", undefined);
		this.widget = false;
		if (ctx.mode === "tui") ctx.ui.setStatus("continuation", undefined);
	}

	private stopTimer() {
		clearInterval(this.timer);
		this.timer = undefined;
	}
}
