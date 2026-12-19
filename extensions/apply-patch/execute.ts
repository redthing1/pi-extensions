import type { WorkspaceFileOperations } from "../shared/active-workspace.ts";
import type { ChangeResult, FileChange } from "../shared/checked-files.mjs";
import { applyHunks, type Preview, wholeFilePreview } from "./match.ts";
import { type Change, targets } from "./patch.ts";

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PLAN_BYTES = 32 * 1024 * 1024;

interface PlannedChange {
	path: string;
	to?: string;
	change: FileChange;
	content?: Buffer;
	mode?: number;
	preview: Preview;
}

export interface Outcome {
	path: string;
	to?: string;
	status: "applied" | "failed" | "uncertain" | "skipped";
	reason?: string;
	preview?: Preview;
}

export type PatchResult =
	| { stage: "rejected"; reason: string }
	| { stage: "done"; outcomes: Outcome[] };

export function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function planChanges(changes: Change[], files: WorkspaceFileOperations, check: () => void) {
	const used = new Set<string>();
	const plan: PlannedChange[] = [];
	let remaining = MAX_PLAN_BYTES;
	for (const change of changes) {
		check();
		try {
			const [path, to] = await Promise.all(targets(change).map(name => files.resolveEntry(name)));
			for (const target of to ? [path, to] : [path]) {
				// A remote volume may fold case and Unicode even when the client does not.
				const key = target.replaceAll("\\", "/").normalize("NFC").toLowerCase();
				for (const prior of used) {
					if (key === prior || key.startsWith(prior + "/") || prior.startsWith(key + "/"))
						throw new Error("Conflicting targets. Group all hunks for a file under one header.");
				}
				used.add(key);
			}

			if ((change.kind === "add" || to) && await files.exists(to ?? path))
				throw new Error(`${change.kind === "update" ? change.moveTo : change.path} already exists.`);
			if (change.kind === "add") {
				const content = Buffer.from(change.content);
				remaining -= content.length;
				plan.push({ path, change: { kind: "create" }, content, preview: wholeFilePreview(change.content, "+") });
			} else {
				const { content, version, mode } = await files.readSnapshot(path, remaining);
				remaining -= content.length;
				const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
				if (text.includes("\0")) throw new Error("Binary files cannot be patched.");
				if (change.kind === "delete") {
					plan.push({ path, change: { kind: "delete", version }, preview: wholeFilePreview(text, "-") });
				} else {
					const update = applyHunks(text, change.hunks);
					const output = Buffer.from(update.content);
					if (output.length > MAX_FILE_BYTES) throw new Error("Result exceeds 8 MiB.");
					remaining -= output.length;
					plan.push({ path, to, mode, change: { kind: "update", version }, content: output, preview: update.preview });
				}
			}
			if (remaining < 0) throw new Error("Patch working set exceeds 32 MiB.");
		} catch (error) {
			throw new Error(`${change.path}: ${message(error)}`);
		}
	}
	return plan;
}

// A lost acknowledgement cannot establish whether the host wrote the file.
async function commit(item: PlannedChange, files: WorkspaceFileOperations, check: () => void): Promise<ChangeResult> {
	const mutate = async (path: string, change: FileChange, content?: Buffer): Promise<ChangeResult> => {
		check();
		try {
			return await files.changeFile(path, change, content);
		} catch (error) {
			return { status: "uncertain", reason: message(error) };
		}
	};
	const { path, to, change, content } = item;
	if (!to || change.kind !== "update") return files.runExclusive(path, () => mutate(path, change, content));

	// Lock both ends in a consistent order. Create exclusively before deleting
	// the source, and check the original version again at deletion.
	const move = async (): Promise<ChangeResult> => {
		check();
		if ((await files.readSnapshot(path, MAX_FILE_BYTES)).version !== change.version)
			throw new Error("Source changed before move.");
		const created = await mutate(to, { kind: "create", mode: item.mode }, content);
		if (created.status !== "applied") return created;
		try {
			const removed = await mutate(path, { kind: "delete", version: change.version });
			if (removed.status === "applied") return removed;
			return { status: removed.status, reason: `Destination created. Source removal: ${removed.reason}` };
		} catch (error) {
			return { status: "failed", reason: `Destination created. Source retained: ${message(error)}` };
		}
	};
	const [first, second] = [path, to].sort();
	return files.runExclusive(first, async () => {
		check();
		// A late symlink can make both paths point to the same mutation queue.
		if (await files.exists(to)) throw new Error("Move destination already exists.");
		return files.runExclusive(second, move);
	});
}

export async function executePatch(
	changes: Change[],
	files: WorkspaceFileOperations,
	check: () => void,
): Promise<PatchResult> {
	let plan: PlannedChange[];
	try {
		plan = await planChanges(changes, files, check);
		check();
	} catch (error) {
		return { stage: "rejected", reason: message(error) };
	}
	const outcomes: Outcome[] = changes.map(change => ({
		path: change.path,
		to: change.kind === "update" ? change.moveTo : undefined,
		status: "skipped",
	}));
	for (const [i, item] of plan.entries()) {
		let result: ChangeResult;
		try {
			check();
			result = await commit(item, files, check);
		} catch (error) {
			result = { status: "failed", reason: message(error) };
		}
		Object.assign(outcomes[i], result);
		if (result.status !== "applied") break;
		outcomes[i].preview = item.preview;
	}
	return { stage: "done", outcomes };
}
