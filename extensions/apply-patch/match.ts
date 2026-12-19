import type { Hunk } from "./patch.ts";

export interface Preview {
	added: number;
	removed: number;
	diff: string;
}

const MAX_PREVIEW = 16_384;
const MAX_LINES = 250_000;

// Keep only bounded, numbered rows for Pi's diff renderer. Matching already
// identifies the exact edits, so even a large rewrite needs no second diff.
class Rows {
	private text = "";
	private added = 0;
	private removed = 0;

	line(prefix: string, number: number, text: string) {
		if (prefix === "+") this.added++;
		if (prefix === "-") this.removed++;
		if (this.text.length >= MAX_PREVIEW) return;
		const display = text.length > 1000 ? text.slice(0, 1000) + "…" : text;
		this.text += `${prefix}${number} ${display}\n`;
	}

	preview(): Preview {
		const diff = this.text.length >= MAX_PREVIEW ? this.text + "… more lines omitted" : this.text.slice(0, -1);
		return { added: this.added, removed: this.removed, diff };
	}
}

function* sourceLines(text: string) {
	let number = 0;
	for (const match of text.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)) {
		if (!match[0]) break;
		if (++number > MAX_LINES) throw new Error("File has too many lines.");
		yield { text: match[1], ending: match[2] };
	}
}

export function wholeFilePreview(text: string, prefix: "+" | "-"): Preview {
	const rows = new Rows();
	let number = 0;
	for (const line of sourceLines(text)) rows.line(prefix, ++number, line.text);
	return rows.preview();
}

export function applyHunks(original: string, hunks: Hunk[]): { content: string; preview: Preview } {
	const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
	const source = Array.from(sourceLines(original.slice(bom.length)));
	const positions = new Map<string, number[]>();
	for (const [i, line] of source.entries()) {
		const indices = positions.get(line.text);
		if (indices) indices.push(i);
		else positions.set(line.text, [i]);
	}

	const output: typeof source = [];
	const rows = new Rows();
	let cursor = 0;
	let comparisons = 0;
	for (const [number, hunk] of hunks.entries()) {
		const error = (message: string) => new Error(`hunk ${number + 1} (patch line ${hunk.line}) ${message}`);
		const locate = (pattern: string[], eof: boolean, what: string): number => {
			if (!pattern.length) return source.length;
			const candidates = eof ? [source.length - pattern.length] : positions.get(pattern[0]) ?? [];
			let found = -1;
			for (const start of candidates) {
				if (++comparisons > 10_000_000) throw error("needs more distinctive context.");
				if (start < cursor || start + pattern.length > source.length) continue;
				let i = 0;
				while (i < pattern.length && source[start + i].text === pattern[i]) i++;
				comparisons += i;
				if (i !== pattern.length) continue;
				if (found !== -1) throw error(`${what} matched multiple times. Include adjacent distinguishing lines.`);
				found = start;
			}
			if (found < 0) throw error(`${what} did not match${eof ? " at end of file" : ""}. Re-read the file.`);
			return found;
		};
		const copyUntil = (end: number) => {
			while (cursor < end) output.push(source[cursor++]);
		};
		if (hunk.anchor) copyUntil(locate([hunk.anchor], false, "anchor") + 1);
		const old = hunk.lines.filter(line => line[0] !== "+").map(line => line.slice(1));
		copyUntil(locate(old, hunk.eof, "context"));
		for (const line of hunk.lines) {
			const text = line.slice(1);
			if (line[0] === "+") {
				const ending = source[cursor - 1]?.ending || source[cursor]?.ending || source[0]?.ending || "\n";
				output.push({ text, ending });
				rows.line("+", output.length, text);
			} else {
				if (line[0] === " ") output.push(source[cursor]);
				rows.line(line[0], ++cursor, text);
			}
		}
		if (hunk.eof && number !== hunks.length - 1) throw error("must be last after an EOF marker.");
	}
	while (cursor < source.length) output.push(source[cursor++]);
	const unterminated = source.at(-1)?.ending === "";
	const content = bom + output.map((line, i) => {
		const ending = unterminated && i === output.length - 1 ? "" : line.ending || source[0]?.ending || "\n";
		return line.text + ending;
	}).join("");
	if (original === content) throw new Error("Update makes no change.");
	return { content, preview: rows.preview() };
}
