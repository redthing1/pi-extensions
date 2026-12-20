import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Controller } from "./controller.ts";
import { registerGoalCommand } from "./goal/commands.ts";
import { registerGoalTools } from "./goal/tools.ts";
import { registerPersistTools } from "./persist/tools.ts";

export default function continuation(pi: ExtensionAPI) {
	const controller = new Controller(pi);
	const { goal, persist, view } = controller;
	registerGoalTools(pi, goal);
	registerGoalCommand(pi, goal);
	pi.registerCommand("persist", {
		description: "Toggle persistent work · /persist status for progress",
		getArgumentCompletions: (prefix) =>
			["on", "off", "status"]
				.filter((value) => prefix && value !== prefix && value.startsWith(prefix))
				.map((value) => ({ value, label: value })),
		handler: async (args, ctx) => controller.command(args.trim(), ctx),
	});
	pi.registerShortcut("f8", {
		id: "continuation.pause",
		description: "Pause or resume Goal or Persist",
		handler: (ctx) => controller.toggle(ctx),
	});

	let registered = false;
	pi.on("session_start", (_event, ctx) => {
		if (!registered && ctx.mode === "tui") {
			registerPersistTools(pi, persist);
			registered = true;
		}
		controller.restore(ctx);
	});
	pi.on("session_tree", (event, ctx) => {
		if (event.newLeafId !== event.oldLeafId) controller.restore(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => controller.shutdown(ctx));
	pi.on("ui_interrupt", (_event, ctx) => controller.interrupt(ctx));
	pi.on("ui_prompt_start", (_event, ctx) => persist.prompt(true, ctx));
	pi.on("ui_prompt_end", (_event, ctx) => persist.prompt(false, ctx));
	pi.on("session_compact", ({ compactionEntry }) => persist.store.compacted(Date.parse(compactionEntry.timestamp)));
	pi.on("context", (event) => {
		const messages = persist.store.project(event.messages);
		return messages && { messages };
	});
	pi.on("before_agent_start", (_event, ctx) => controller.start(ctx));
	pi.on("message_start", (event, ctx) => {
		if (event.source === "interactive") controller.userMessage(ctx);
	});
	pi.on("turn_start", (_event, ctx) => {
		view.inTurn = true;
		goal.onTurnStart(ctx);
	});
	pi.on("message_end", (event, ctx) => goal.onMessageEnd(event.message, ctx));
	pi.on("turn_end", (event, ctx) => {
		view.inTurn = false;
		goal.onTurnEnd(ctx);
		persist.turn(event);
	});
	pi.on("agent_end", (event) => goal.onAgentEnd(event.messages));
	pi.on("agent_before_settle", (event, ctx) => persist.beforeSettle(event, ctx));
	pi.on("agent_settled", (event, ctx) => controller.settled(ctx, event.aborted));
}
