export interface Hunk {
	line: number;
	anchor?: string;
	lines: string[];
	eof: boolean;
}

export type Change =
	| { kind: "add"; path: string; content: string }
	| { kind: "delete"; path: string }
	| { kind: "update"; path: string; moveTo?: string; hunks: Hunk[] };

export function targets(change: Change): string[] {
	return change.kind === "update" && change.moveTo ? [change.path, change.moveTo] : [change.path];
}

// Providers that support grammar sampling receive the same language as the function tool.
export const patchGrammar = String.raw`start: "*** Begin Patch" LF operation+ "*** End Patch" LF?
operation: add | remove | update
add: "*** Add File: " path LF (/\+[^\n]*/ LF)+
remove: "*** Delete File: " path LF
update: "*** Update File: " path LF move? hunk+
move: "*** Move to: " path LF
hunk: "@@" (" " /[^\n]+/)? LF (/[ +\-][^\n]*/ LF)+ ("*** End of File" LF)?
path: /[^\n]+/
%import common.LF`;

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_OPERATIONS = 100;
const MAX_LINES = 250_000;

export function parsePatch(input: unknown): Change[] {
	if (typeof input !== "string") throw new Error("Expected patch text in input.");
	if (Buffer.byteLength(input) > MAX_BYTES) throw new Error("Patch exceeds 8 MiB.");
	if (input.includes("\0") || /\p{Surrogate}/u.test(input)) throw new Error("Invalid text in patch.");
	const lines = input.replace(/\r\n?/g, "\n").split("\n", MAX_LINES + 1);
	if (lines.length > MAX_LINES) throw new Error("Too many patch lines.");
	if (lines.at(-1) === "") lines.pop();
	let at = 0;
	const fail = (message: string): never => {
		throw new Error(`Patch line ${at + 1}: ${message}`);
	};
	const pathAfter = (prefix: string) => {
		const path = lines[at].slice(prefix.length);
		if (!path || path.trim() !== path || /\p{Cc}/u.test(path)) fail("Invalid file path.");
		if (/^\$(?:HOME|\{HOME\})(?:\/|$)/.test(path)) fail("Use ~/ for home-relative paths.");
		at++;
		return path;
	};
	if (lines[at] !== "*** Begin Patch") fail("Expected *** Begin Patch.");
	at++;
	const changes: Change[] = [];
	while (at < lines.length && lines[at] !== "*** End Patch") {
		if (changes.length >= MAX_OPERATIONS) fail("Too many operations (maximum 100).");
		const header = lines[at];
		if (header.startsWith("*** Add File: ")) {
			const path = pathAfter("*** Add File: ");
			const start = at;
			while (lines[at]?.startsWith("+")) at++;
			if (start === at) fail("Expected + lines for a new file.");
			const content = lines.slice(start, at).map(line => line.slice(1)).join("\n") + "\n";
			changes.push({ kind: "add", path, content });
		} else if (header.startsWith("*** Delete File: ")) {
			changes.push({ kind: "delete", path: pathAfter("*** Delete File: ") });
		} else if (header.startsWith("*** Update File: ")) {
			const path = pathAfter("*** Update File: ");
			const moveTo = lines[at]?.startsWith("*** Move to: ") ? pathAfter("*** Move to: ") : undefined;
			const hunks: Hunk[] = [];
			while (lines[at] === "@@" || lines[at]?.startsWith("@@ ")) {
				const line = at + 1;
				const anchor = lines[at++].slice(3);
				const start = at;
				while (at < lines.length && /^[ +\-]/.test(lines[at])) at++;
				const body = lines.slice(start, at);
				if (!body.some(value => value[0] !== " ")) fail(`${path}: expected + or - lines in hunk.`);
				const eof = lines[at] === "*** End of File";
				if (eof) at++;
				hunks.push({ line, anchor: anchor || undefined, lines: body, eof });
			}
			if (!hunks.length) fail(`${path}: expected an @@ hunk.`);
			changes.push({ kind: "update", path, moveTo, hunks });
		} else {
			fail("Expected an Add File, Update File or Delete File header.");
		}
	}
	if (!changes.length) fail("No file operations.");
	if (lines[at] !== "*** End Patch" || at !== lines.length - 1) fail("Expected a final *** End Patch.");
	return changes;
}
