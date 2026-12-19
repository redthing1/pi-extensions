import { renderDiff, type Theme } from "@earendil-works/pi-coding-agent";
import { safeTerminalLabel, safeTerminalText } from "@earendil-works/pi-tui";
import type { Outcome, PatchResult } from "./execute.ts";

function label(item: Outcome) {
	return safeTerminalLabel(item.to ? `${item.path} → ${item.to}` : item.path);
}

export function summarize(result: PatchResult): string {
	if (result.stage === "rejected") return `Rejected: ${result.reason}\nNo files changed.`;
	const stopped = result.outcomes.some(item => item.status !== "applied");
	const lines = result.outcomes.map(item => {
		const reason = item.reason ? ` · ${item.reason}` : "";
		return `${item.status} ${label(item)}${reason}`;
	});
	if (stopped) lines.push("Re-read affected files before retrying. Do not repeat applied changes.");
	return lines.join("\n");
}

export function renderPatch(result: PatchResult, expanded: boolean, theme: Theme): string {
	if (result.stage === "rejected")
		return theme.fg("error", "Rejected") + "  " + safeTerminalText(result.reason) + theme.fg("muted", "\n  no files changed");

	const { outcomes } = result;
	const stopped = outcomes.some(item => item.status !== "applied");
	const counts = (added: number, removed: number) =>
		theme.fg("toolDiffAdded", `+${added}`) + " " + theme.fg("toolDiffRemoved", `−${removed}`);
	const heading = theme.bold(stopped ? theme.fg("error", "Stopped") : theme.fg("toolTitle", "Edited"));
	const summary = stopped
		? ["applied", "failed", "uncertain", "skipped"].flatMap(status => {
			const count = outcomes.filter(item => item.status === status).length;
			return count ? [`${count} ${status}`] : [];
		}).join(" · ")
		: `${outcomes.length} file${outcomes.length === 1 ? "" : "s"}  ` + counts(
			outcomes.reduce((n, item) => n + (item.preview?.added ?? 0), 0),
			outcomes.reduce((n, item) => n + (item.preview?.removed ?? 0), 0),
		);
	const rows = [`${heading}  ${summary}`];
	for (const item of outcomes) {
		const status = stopped ? theme.fg(item.status === "failed" || item.status === "uncertain" ? "error" : "muted", item.status + "  ") : "";
		const diff = item.preview;
		const info = item.reason ? " · " + safeTerminalLabel(item.reason)
			: diff && outcomes.length > 1 ? "  " + counts(diff.added, diff.removed) : "";
		rows.push(`  ${status}${label(item)}${info}`);
		if (expanded && diff?.diff) rows.push(renderDiff(diff.diff));
	}
	if (stopped) rows.push(theme.fg("muted", "  re-read affected files before retrying"));
	return rows.join("\n");
}
