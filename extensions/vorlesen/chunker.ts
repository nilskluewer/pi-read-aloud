export const maxText = 3500;
const truncationSuffix = " … Der Rest steht im Chat.";

const abbreviationPattern = /(?:^|[\s([{"'„«])(?:bzw|usw|etc|ca|vs|nr|dr|prof|mr|mrs|ms|st|vgl|ggf|inkl|exkl|evtl|max|min|tel|str|abs|fig|no)$/iu;
const singleLetterPattern = /(?:^|[\s([{"'„«])\p{L}$/u;

export interface ChunkerOptions {
	minFirstChunk?: number;
	minNextChunk?: number;
	maxChunk?: number;
	maxTotal?: number;
}

export function cleanMarkdown(markdown: string) {
	return markdown
		.replace(/^[ \t]*(```+|~~~+)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, "")
		.replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, "")
		.replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, "$1")
		.replace(/https?:\/\/\S+/gi, "")
		.replace(/<[^<>\n]*>/g, "")
		.replace(/^[ \t]{0,3}#{1,6}\s+/gm, "")
		.replace(/^[ \t]*[-*+]\s+/gm, "")
		.replace(/^[ \t]*\|[ :|–-]+\|[ \t]*$/gm, "")
		.replace(/\s*\|\s*/g, ". ")
		.replace(/[`*_]/g, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function speechText(markdown: string) {
	const text = cleanMarkdown(markdown);
	if (text.length <= maxText) return text;
	const end = text.slice(0, maxText).search(/\s+\S*$/);
	return text.slice(0, end > 0 ? end : maxText).trimEnd() + truncationSuffix;
}

function isSafeSplitPrefix(prefix: string) {
	const lastNewline = prefix.lastIndexOf("\n");
	const line = lastNewline === -1 ? prefix : prefix.slice(lastNewline + 1);
	if (!line) return true;
	if (/^[ \t]*\|/.test(line)) return false;
	let brackets = 0;
	let linkParens = 0;
	let angle = 0;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === "[") brackets++;
		else if (ch === "]" && brackets > 0) {
			brackets--;
			if (line[i + 1] === "(") {
				linkParens++;
				i++;
			}
		} else if (ch === ")" && linkParens > 0) linkParens--;
		else if (ch === "<") angle++;
		else if (ch === ">" && angle > 0) angle--;
	}
	return brackets === 0 && linkParens === 0 && angle === 0;
}

function isAbbreviationPeriod(text: string, periodIndex: number) {
	const before = text.slice(0, periodIndex);
	if (/\d$/.test(before)) return true;
	if (singleLetterPattern.test(before)) return true;
	return abbreviationPattern.test(before);
}

function findPrimarySplitPoints(text: string) {
	const points = new Set<number>();
	for (const match of text.matchAll(/\n[ \t]*\n+/g)) {
		const cut = match.index + match[0].length;
		if (isSafeSplitPrefix(text.slice(0, cut))) points.add(cut);
	}
	for (const match of text.matchAll(/(\.\.\.|[.!?…])["'»”’)\]]*(?:\s+|\n)/g)) {
		const token = match[1];
		if (token === "." && isAbbreviationPeriod(text, match.index)) continue;
		const cut = match.index + match[0].length;
		if (isSafeSplitPrefix(text.slice(0, cut))) points.add(cut);
	}
	return [...points].sort((a, b) => a - b);
}

function findFallbackCut(text: string, maxChunk: number) {
	for (const pattern of [/\n/g, /[,;:]\s+/g, /\s+/g]) {
		let best = 0;
		for (const match of text.matchAll(pattern)) {
			const cut = match.index + match[0].length;
			const prefix = text.slice(0, cut);
			if (!isSafeSplitPrefix(prefix)) continue;
			const cleaned = cleanMarkdown(prefix);
			if (cleaned.length === 0) continue;
			if (cleaned.length <= maxChunk) best = cut;
			else break;
		}
		if (best > 0) return best;
	}
	return Math.min(text.length, maxChunk);
}

interface FenceState {
	char: "`" | "~";
	len: number;
	openingLineDone: boolean;
	line: string;
}

const fenceProbePattern = /^[ \t]*(?:`+|~+)?$/;
const fenceOpenPattern = /^[ \t]*(`{3,}|~{3,})$/;
const fenceClosePattern = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

export class StreamChunker {
	private readonly minFirstChunk: number;
	private readonly minNextChunk: number;
	private readonly maxChunk: number;
	private readonly maxTotal: number;
	private atLineStart = true;
	private fenceProbe = "";
	private inFence: FenceState | null = null;
	private pending = "";
	private chunksEmitted = 0;
	private emittedChars = 0;
	private truncated = false;

	constructor(options: ChunkerOptions = {}) {
		this.minFirstChunk = options.minFirstChunk ?? 100;
		this.minNextChunk = options.minNextChunk ?? 320;
		this.maxChunk = options.maxChunk ?? 700;
		this.maxTotal = options.maxTotal ?? maxText;
	}

	push(delta: string): string[] {
		if (!delta || this.truncated) return [];
		this.consumeMarkdown(delta);
		return this.drain(false);
	}

	flush(): string[] {
		if (this.truncated) return [];
		if (this.inFence) {
			this.inFence = null;
		} else if (this.fenceProbe) {
			if (!fenceOpenPattern.test(this.fenceProbe)) {
				this.pending += this.fenceProbe;
			}
			this.fenceProbe = "";
		}
		return this.drain(true);
	}

	private consumeMarkdown(input: string) {
		let i = 0;
		while (i < input.length) {
			if (this.inFence) {
				const nl = input.indexOf("\n", i);
				if (nl === -1) {
					if (this.inFence.openingLineDone) this.inFence.line += input.slice(i);
					return;
				}
				if (!this.inFence.openingLineDone) {
					this.inFence.openingLineDone = true;
					this.inFence.line = "";
				} else {
					const line = (this.inFence.line + input.slice(i, nl)).replace(/\r$/, "");
					this.inFence.line = "";
					const closeMatch = line.match(fenceClosePattern);
					if (closeMatch && closeMatch[1][0] === this.inFence.char && closeMatch[1].length >= this.inFence.len) {
						this.inFence = null;
						this.atLineStart = true;
					}
				}
				i = nl + 1;
				continue;
			}

			if (this.atLineStart) {
				const ch = input[i];
				const candidate = this.fenceProbe + ch;
				if (ch !== "\n" && ch !== "\r" && fenceProbePattern.test(candidate)) {
					this.fenceProbe = candidate;
					i++;
					continue;
				}
				const openMatch = this.fenceProbe.match(fenceOpenPattern);
				if (openMatch) {
					this.inFence = {
						char: openMatch[1][0] as "`" | "~",
						len: openMatch[1].length,
						openingLineDone: ch === "\n",
						line: "",
					};
					this.fenceProbe = "";
					this.atLineStart = false;
					i++;
					continue;
				}
				if (this.fenceProbe) {
					this.pending += this.fenceProbe;
					this.fenceProbe = "";
				}
				this.pending += ch;
				this.atLineStart = ch === "\n";
				i++;
				continue;
			}

			const nl = input.indexOf("\n", i);
			if (nl === -1) {
				this.pending += input.slice(i);
				return;
			}
			this.pending += input.slice(i, nl + 1);
			this.atLineStart = true;
			i = nl + 1;
		}
	}

	private drain(final: boolean): string[] {
		const emitted: string[] = [];
		while (!this.truncated && this.pending) {
			const cut = this.nextCut(final);
			if (cut <= 0) break;
			const raw = this.pending.slice(0, cut);
			this.pending = this.pending.slice(cut);
			const cleaned = cleanMarkdown(raw);
			if (!cleaned) continue;
			const chunk = this.applyBudget(cleaned);
			if (chunk) emitted.push(chunk);
		}
		if (final) this.pending = "";
		return emitted;
	}

	private nextCut(final: boolean) {
		const fullCleaned = cleanMarkdown(this.pending);
		if (!fullCleaned) {
			if (final) this.pending = "";
			return 0;
		}

		const minLen = this.chunksEmitted === 0 ? this.minFirstChunk : this.minNextChunk;

		if (final) {
			const singleLimit = this.chunksEmitted === 0 ? Math.max(this.minNextChunk, 350) : this.maxChunk;
			if (fullCleaned.length <= Math.min(singleLimit, this.maxChunk)) {
				return this.pending.length;
			}
		}

		const points = findPrimarySplitPoints(this.pending);
		let lastUnderMax = 0;
		for (const cut of points) {
			const cleaned = cleanMarkdown(this.pending.slice(0, cut));
			if (!cleaned) continue;
			if (cleaned.length <= this.maxChunk) {
				lastUnderMax = cut;
				if (cleaned.length >= minLen) {
					if (!final || this.chunksEmitted === 0) return cut;
				}
			} else {
				break;
			}
		}

		if (final) {
			if (lastUnderMax > 0) return lastUnderMax;
			return findFallbackCut(this.pending, this.maxChunk);
		}

		if (fullCleaned.length > this.maxChunk) {
			if (lastUnderMax > 0) return lastUnderMax;
			return findFallbackCut(this.pending, this.maxChunk);
		}

		return 0;
	}

	private applyBudget(chunk: string) {
		const separator = this.chunksEmitted > 0 ? 1 : 0;
		const remaining = this.maxTotal - this.emittedChars - separator;
		if (remaining <= 0) {
			this.truncated = true;
			return truncationSuffix.trimStart();
		}
		if (chunk.length <= remaining) {
			this.emittedChars += separator + chunk.length;
			this.chunksEmitted++;
			return chunk;
		}
		this.truncated = true;
		const end = chunk.slice(0, remaining).search(/\s+\S*$/);
		const prefix = chunk.slice(0, end > 0 ? end : remaining).trimEnd();
		this.emittedChars = this.maxTotal;
		this.chunksEmitted++;
		return (prefix + truncationSuffix).trimStart();
	}
}

export function splitSpeechChunks(markdown: string, options?: ChunkerOptions): string[] {
	const chunker = new StreamChunker(options);
	return [...chunker.push(markdown), ...chunker.flush()];
}
