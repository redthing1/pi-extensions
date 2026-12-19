export interface FileSnapshot {
	version: string;
	mode: number;
	content: Buffer;
}

export type FileChange =
	| { kind: "create"; mode?: number }
	| { kind: "update" | "delete"; version: string };

export type ChangeResult =
	| { status: "applied" }
	| { status: "failed" | "uncertain"; reason: string };

export function readSnapshot(path: string, maxBytes: number): Promise<FileSnapshot>;
export function changeFile(path: string, change: FileChange, content?: Buffer): Promise<ChangeResult>;
