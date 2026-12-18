import { posix } from "node:path";

export interface WorkspaceLocation {
	cwd: string;
	home: string;
}

export function resolveWorkspacePath(path: string, location: WorkspaceLocation): string {
	if (path.startsWith("pi-output:")) throw new Error("Use read_output to retrieve a pi-output: reference");
	if (path.includes("\0")) throw new Error("Invalid workspace path");
	if (path === "~") return location.home;
	if (path.startsWith("~/")) return posix.join(location.home, path.slice(2));
	return posix.isAbsolute(path) ? posix.normalize(path) : posix.resolve(location.cwd, path);
}
