import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { safeTerminalText, Text } from "@earendil-works/pi-tui";
import { observeActiveWorkspace } from "../shared/active-workspace.ts";
import { publishChildToolProvider } from "../shared/child-runtime.ts";
import { publishToolEffectAnalyzer } from "../shared/tool-effects.ts";
import { executePatch, message, type PatchResult } from "./execute.ts";
import { parsePatch, patchGrammar } from "./patch.ts";
import { renderPatch, summarize } from "./render.ts";
import { APPLY_PATCH_EFFECTS, createApplyPatchEffectAnalyzer } from "./tool-effects.ts";
import { bindWorkspace } from "./workspace.ts";

const name = "apply_patch";
const parameters = Type.Object({ input: Type.String({ description: "Complete patch text" }) }, { additionalProperties: false });

export default function (pi: ExtensionAPI) {
	publishToolEffectAnalyzer(pi, createApplyPatchEffectAnalyzer(name));
	publishChildToolProvider(pi, {
		id: "apply-patch",
		tools: [{ name, effects: APPLY_PATCH_EFFECTS }],
		async prepare(_intent, tools) {
			return {
				id: "apply-patch",
				args: ["--extension", fileURLToPath(new URL(".", import.meta.url))],
				metadata: { tools: [...tools] },
				dispose: async () => undefined,
			};
		},
	});
	const workspaces = observeActiveWorkspace(pi, access => {
		if (access.kind === "ready" && access.workspace.files) access.workspace.registerCompatibleTool(name);
	});

	pi.registerTool(defineTool<typeof parameters, PatchResult>({
		name,
		label: name,
		description: [
			"Apply coordinated text changes. Start with *** Begin Patch and finish with *** End Patch, each on its own line.",
			"Use *** Add File: path with + lines, *** Delete File: path, or *** Update File: path with optional *** Move to: path followed by @@ hunks.",
			"Prefix each hunk line with a space for unchanged context, - to remove or + to add. Match exact, unique original lines in file order.",
			"@@ text searches after that exact line. *** End of File anchors the final hunk. A hunk containing only additions appends.",
			"Group hunks under one header per file. New paths must be absent. All changes are checked before writing. A write failure stops subsequent changes without rolling back earlier ones.",
		].join(" "),
		promptSnippet: "Check and apply related changes across files together",
		promptGuidelines: ["Use apply_patch for coordinated changes. Include enough adjacent context to identify each hunk uniquely."],
		parameters,
		constrainedSampling: { type: "grammar", variants: { openai_lark: patchGrammar } },
		executionMode: "sequential",
		async execute(_id, args, signal, _update, ctx) {
			let details: PatchResult;
			try {
				const changes = parsePatch(args.input);
				const workspace = bindWorkspace(workspaces, ctx.cwd);
				details = await executePatch(changes, workspace.files, () => {
					signal?.throwIfAborted();
					workspace.check();
				});
			} catch (error) {
				details = { stage: "rejected", reason: message(error) };
			}
			return {
				content: [{ type: "text", text: summarize(details) }],
				isError: details.stage === "rejected" || details.outcomes.some(item => item.status !== "applied"),
				details,
			};
		},
		renderCall(_args, theme, context) {
			return new Text(context.isPartial ? theme.fg("toolTitle", context.argsComplete ? "Checking patch…" : "Patching…") : "", 0, 0);
		},
		renderResult(result, options, theme) {
			const details = result.details;
			if (!details || (details.stage === "done" && !Array.isArray(details.outcomes))) {
				const text = result.content.map(part => part.type === "text" ? part.text : "").join("\n");
				return new Text(safeTerminalText(text), 0, 0);
			}
			return new Text(renderPatch(details, options.expanded, theme), 0, 0);
		},
	}));
}
