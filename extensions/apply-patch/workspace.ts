import { lstat, readFile, realpath, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { WorkspaceFileOperations, WorkspaceObserver } from "../shared/active-workspace.ts";
import { changeFile, readSnapshot } from "../shared/checked-files.mjs";

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function localFiles(cwd: string): WorkspaceFileOperations {
	// Resolve existing parents even for creates. Preserve the last component
	// so a symlink is inspected as an entry and never silently followed.
	async function resolveEntry(value: string) {
		const path = value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : resolve(cwd, value);
		const suffix = [basename(path)];
		let parent = dirname(path);
		for (;;) {
			try {
				return join(await realpath(parent), ...suffix);
			} catch (error) {
				if (!missing(error) || dirname(parent) === parent) throw error;
			}
			suffix.unshift(basename(parent));
			parent = dirname(parent);
		}
	}
	return {
		resolveEntry,
		canonicalize: realpath,
		async exists(path) {
			try {
				await lstat(path);
				return true;
			} catch (error) {
				if (missing(error)) return false;
				throw error;
			}
		},
		read: readFile,
		remove: unlink,
		runExclusive: withFileMutationQueue,
		readSnapshot,
		changeFile,
	};
}

export function bindWorkspace(observer: WorkspaceObserver, cwd: string) {
	const access = observer.current();
	if (access.kind === "unavailable") throw new Error("Workspace unavailable.");
	const files = access.kind === "local" ? localFiles(cwd) : access.workspace.files;
	if (!files) throw new Error("Workspace does not support file changes.");
	const check = () => {
		const current = observer.current();
		if (access.kind === "local" ? current.kind !== "local" :
			current.kind !== "ready" || current.workspace !== access.workspace)
			throw new Error("Workspace changed.");
		if (access.kind === "ready") access.workspace.assertActive();
	};
	check();
	return { files, check };
}
