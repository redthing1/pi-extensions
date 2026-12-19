import { DiffView, fitLabel, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, safeTerminalLabel, safeTerminalText, Text, visibleWidth } from "@earendil-works/pi-tui";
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

export function renderPatch(result: PatchResult, expanded: boolean, theme: Theme): Component {
	const title = (text: string) => theme.fg("toolTitle", theme.bold(text));
	const counts = (added: number, removed: number) =>
		(added ? theme.fg("success", ` +${added}`) : "") + (removed ? theme.fg("error", ` −${removed}`) : "");
	if (result.stage === "rejected") {
		const reason = safeTerminalText(result.reason);
		return new Text(`${title("Rejected")} ${reason}\n` + theme.fg("muted", "  no files changed"), 0, 0);
	}

	const { outcomes } = result;
	const stopped = outcomes.some(item => item.status !== "applied");
	const single = !stopped && outcomes.length === 1;
	const body = new Container();
	if (stopped) {
		const summary = ["applied", "failed", "uncertain", "skipped"].flatMap(status => {
			const count = outcomes.filter(item => item.status === status).length;
			return count ? [`${count} ${status}`] : [];
		});
		body.addChild(new Text(title("Stopped") + " " + summary.join(" · "), 0, 0));
	} else if (!single) {
		const added = outcomes.reduce((n, item) => n + (item.preview?.added ?? 0), 0);
		const removed = outcomes.reduce((n, item) => n + (item.preview?.removed ?? 0), 0);
		body.addChild(new Text(`${title("Edited")} ${outcomes.length} files` + counts(added, removed), 0, 0));
	}

	for (const [i, item] of outcomes.entries()) {
		const path = label(item);
		const { status, reason, preview } = item;
		let prefix = single ? title("Edited") + " " : theme.fg("muted", i ? "  " : "└ ");
		if (stopped) prefix += theme.fg(status === "failed" || status === "uncertain" ? "error" : "muted", status + " ");
		const suffix = reason ? " · " + safeTerminalLabel(reason) : preview ? counts(preview.added, preview.removed) : "";
		const row = (name: string) => prefix + theme.fg("accent", name) + suffix;
		if (single && !expanded && !item.to) {
			const text = new Text("", 0, 0);
			const reserved = visibleWidth(prefix + suffix);
			body.addChild({
				invalidate: () => text.invalidate(),
				render(width) {
					const room = width - reserved;
					text.setText(row(room >= 8 ? fitLabel(path, room) : path));
					return text.render(width);
				},
			});
		} else body.addChild(new Text(row(path), 0, 0));
		if (expanded && preview?.diff) body.addChild(new DiffView(preview.diff, { filePath: item.to ?? item.path }));
	}
	if (stopped) body.addChild(new Text(theme.fg("muted", "  re-read affected files before retrying"), 0, 0));
	return body;
}
