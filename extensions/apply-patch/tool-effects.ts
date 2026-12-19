import type { ToolEffectAnalyzer } from "../shared/tool-effects.ts";
import { parsePatch, targets } from "./patch.ts";

export const APPLY_PATCH_EFFECTS = ["write_files"] as const;

export function createApplyPatchEffectAnalyzer(toolName: string): ToolEffectAnalyzer {
	return {
		toolName,
		analyze(input) {
			const paths = input ? parsePatch(input.input).flatMap(targets) : [];
			return {
				toolName,
				effects: [...APPLY_PATCH_EFFECTS],
				risk: "mutating",
				pathInputs: [],
				pathReferences: paths.map(path => ({ path, operation: "write" })),
				known: true,
				reason: "apply_patch writes requested files",
			};
		},
	};
}
