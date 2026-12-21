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

// Sampling constrains the syntax. The parser also checks for an edit in each update.
export const patchGrammar = String.raw`start: "*** Begin Patch" LF operation+ "*** End Patch" LF?
operation: add | remove | update
add: "*** Add File: " path LF (/\+[^\n]*/ LF)+
remove: "*** Delete File: " path LF
update: "*** Update File: " path LF move? marker? body (marker body)* ("*** End of File" LF)?
move: "*** Move to: " path LF
marker: "@@" (" " /[^\n]+/)? LF
body: (/[ +\-][^\n]*/ LF | LF)+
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
	const fail = (message: string, line = at + 1): never => {
		throw new Error(`Patch line ${line}: ${message}`);
	};
	const pathAfter = (prefix: string) => {
		const path = lines[at].slice(prefix.length);
		if (!path || path.trim() !== path || /\p{Cc}/u.test(path)) fail("Invalid file path.");
		if (/^\$(?:HOME|\{HOME\})(?:\/|$)/.test(path)) fail("Use ~/ for home-relative paths.");
		at++;
		return path;
	};
	const readHunks = (path: string): Hunk[] => {
		const inUpdate = () => at < lines.length && !lines[at].startsWith("*** ");
		const atMarker = () => /^@@(?: |$)/.test(lines[at]);
		const hunks: Hunk[] = [];
		let edited = false;
		while (inUpdate()) {
			const line = at + 1;
			const anchor = atMarker() ? lines[at++].slice(3) : undefined;
			const body: string[] = [];
			while (inUpdate() && !atMarker()) {
				const value = lines[at];
				if (value.startsWith("+") || value.startsWith("-")) edited = true;
				else if (value && !value.startsWith(" ")) {
					fail(`${path}: prefix context with a space, additions with + and removals with -.`);
				}
				body.push(value || " ");
				at++;
			}
			if (!body.length) fail(`${path}: empty @@ block. Include context or changes before the next marker.`, line);
			const eof = lines[at] === "*** End of File";
			hunks.push({ line, anchor: anchor || undefined, lines: body, eof });
			if (eof) {
				at++;
				if (inUpdate()) fail(`${path}: *** End of File must follow the last hunk.`);
				break;
			}
		}
		if (!edited) fail(`${path}: update has no edits. Include a + or - in column one.`, hunks[0]?.line);
		return hunks;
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
			changes.push({ kind: "update", path, moveTo, hunks: readHunks(path) });
		} else {
			fail("Expected an Add File, Update File or Delete File header.");
		}
	}
	if (!changes.length) fail("No file operations.");
	if (lines[at] !== "*** End Patch" || at !== lines.length - 1) fail("Expected a final *** End Patch.");
	return changes;
}
