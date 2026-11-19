import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	contentText,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type TranscriptContext,
	type JsonObject,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { observeActiveWorkspace } from "../../extensions/shared/active-workspace.ts";
import { publishChildProviderRuntime } from "../../extensions/shared/child-runtime.ts";

export default function registerFixture(pi: ExtensionAPI): void {
	const auditPath = process.env.WAIT_AUDIT;
	const cleanupPath = process.env.WAIT_CLEANUP_RELEASE;
	if (!auditPath || !cleanupPath) throw new Error("The TUI fixture requires audit and cleanup paths.");
	const child = process.env.WAIT_CHILD === "1";
	const audit = (event: string, data: Record<string, unknown> = {}) => {
		appendFileSync(auditPath, JSON.stringify({ at: Date.now(), pid: process.pid, child, event, ...data }) + "\n", {
			mode: 0o600,
		});
	};
	let mode = "";
	let retried = false;
	const call = (name: string, args: JsonObject) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

	function respond(context: TranscriptContext) {
		const last = context.messages.at(-1);
		if (!last) throw new Error("Expected a fixture message.");
		const text = contentText(last.content);
		if (child) {
			if (last.role === "user" && text.includes("MESSAGE"))
				return call("parent_message", { message: "USEFUL_FINDING" });
			if (last.role === "user" || (last.role === "toolResult" && last.toolName === "parent_message")) {
				return call("bash", {
					command: "while [ ! -e /workspace/release ]; do sleep 0.1; done; printf 'REMOTE_CHILD_OK '; id -u",
				});
			}
			return fauxAssistantMessage("CHILD_RESULT " + text);
		}

		audit("request", { role: last.role, text: text.slice(0, 500) });
		if (last.role === "user" && text.startsWith("RUN_")) {
			mode = text.trim();
			retried = false;
			if (mode === "RUN_BACKGROUND_REWAIT")
				return call("bash", {
					background: true,
					command: "while [ ! -e /workspace/release ]; do sleep 0.1; done; printf 'REMOTE_JOB_OK '; id -u",
				});
			const task = {
				label: "fixture",
				task: mode.includes("MESSAGE") ? "MESSAGE" : "SLOW",
				tools: ["bash", "parent_message"],
			};
			if (mode.includes("PARALLEL"))
				return fauxAssistantMessage(
					[
						fauxToolCall("subagent", { tasks: [task], background: false }),
						fauxToolCall("subagent", { tasks: [{ ...task, label: "sibling" }], background: false }),
					],
					{ stopReason: "toolUse" },
				);
			return call("subagent", {
				tasks: [task],
				background:
					mode.startsWith("RUN_WAIT") ||
					mode.includes("STEER") ||
					mode.includes("ESCAPE") ||
					mode.includes("CANCEL"),
			});
		}
		const ids = [...new Set(text.match(/child-[0-9a-f-]+/g) ?? [])];
		if (text.startsWith("Subagent updates:"))
			return ids.length ? call("subagent_wait", { ids }) : fauxAssistantMessage("UPDATE_RECEIVED");
		if (text.includes("REMOTE_JOB_OK 10001")) return fauxAssistantMessage("JOB_COMPLETION_RECEIVED");
		if (last.role === "user") return fauxAssistantMessage("NEW_REQUEST_RECEIVED");
		if (last.role === "toolResult") {
			if (mode === "RUN_BACKGROUND_REWAIT") {
				const id = /Job (\d+) \(/.exec(text)?.[1];
				if (id) return call("background_wait", { id });
			}
			if (last.toolName === "subagent" && text.startsWith("Started"))
				return call(mode.includes("CANCEL") ? "subagent_cancel" : "subagent_wait", { ids });
			if (mode.includes("REWAIT") && !retried && /chose to continue|Wait limit reached/.test(text)) {
				retried = true;
				return call("subagent_wait", { ids });
			}
			return fauxAssistantMessage("PARENT_CONTINUED " + text.slice(0, 250));
		}
		return fauxAssistantMessage("FIXTURE_READY");
	}

	const faux = fauxProvider({ provider: "wait-fixture", models: [{ id: "test", name: "Wait fixture" }] });
	faux.setResponses(Array.from({ length: 500 }, () => respond));
	pi.registerProvider(faux.provider);
	observeActiveWorkspace(pi, (access) => {
		if (access.kind === "ready") audit("workspace_ready");
	});
	publishChildProviderRuntime(pi, {
		id: "wait.fixture",
		providers: ["wait-fixture"],
		async prepare() {
			const hold = mode.includes("CANCEL");
			return {
				id: "wait.fixture",
				args: ["--extension", fileURLToPath(import.meta.url)],
				env: { WAIT_CHILD: "1" },
				metadata: {},
				async dispose() {
					if (!hold) return;
					audit("cleanup_started");
					while (!existsSync(cleanupPath)) await delay(25);
					audit("cleanup_finished");
				},
			};
		},
	});
	pi.on("session_start", (_event, ctx) => {
		audit("ready");
		ctx.ui.setStatus("fixture", "WAIT_FIXTURE_READY");
	});
	pi.on("agent_start", () => audit("start"));
	pi.on("agent_settled", (event) => audit("settled", { aborted: event.aborted }));
	pi.on("tool_execution_start", (event) => audit("tool_start", { name: event.toolName }));
	pi.on("tool_execution_end", (event) =>
		audit("tool_end", {
			name: event.toolName,
			outcome: event.result?.details?.waitOutcome ?? event.result?.details?.backgroundWork?.receipt,
			duration: event.durationMs,
			error: event.isError,
			text: contentText(event.result.content).slice(0, 1000),
		}),
	);
}
