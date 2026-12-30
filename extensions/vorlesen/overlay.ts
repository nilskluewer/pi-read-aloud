import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { pcmRmsLevel, startMacAudio, type NativeAudio } from "./audio-macos.ts";
import { formatTranscript, type TranscriptTurn } from "./discussion.ts";
import { connectLive, type DiscussionMaterial, type LiveConnection } from "./live.ts";
import { liveModel, type LiveProfile } from "./settings.ts";

const maxDurationMs = 10 * 60_000;
const speakingHoldMs = 450;

export interface OverlayDiscussionOptions {
	profile: LiveProfile;
	reply: DiscussionMaterial;
	connect?: typeof connectLive;
	startAudio?: typeof startMacAudio;
}

export interface OverlayDiscussionResult {
	transcript?: string;
	seconds: number;
	usd: number;
	error?: string;
}

function isKey(data: string, char: string): boolean {
	if (data === char || data === char.toUpperCase()) return true;
	const code = char.charCodeAt(0);
	// Kitty keyboard protocol CSI u forms for unmodified letter/space (e.g. \x1b[109u or \x1b[109;1u)
	return data === `\x1b[${code}u` || data === `\x1b[${code};1u`;
}

function cleanText(text: string): string {
	return text.replace(/[\r\t]+/g, " ").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function fitPlain(text: string, maxCols: number): string {
	if (maxCols <= 0) return "";
	const chars = Array.from(cleanText(text));
	if (chars.length <= maxCols) return chars.join("");
	if (maxCols === 1) return "…";
	return chars.slice(0, maxCols - 1).join("") + "…";
}

function padRight(text: string, targetCols: number): string {
	const len = Array.from(text).length;
	return len >= targetCols ? text : text + " ".repeat(targetCols - len);
}

export function wrapPlain(text: string, maxCols: number): string[] {
	if (maxCols <= 1) return [fitPlain(text, Math.max(1, maxCols))];
	const result: string[] = [];
	for (const paragraph of cleanText(text).split("\n")) {
		const words = paragraph.trim().split(/\s+/).filter(Boolean);
		if (words.length === 0) continue;
		let line = "";
		for (const word of words) {
			const wordChars = Array.from(word);
			if (!line) {
				if (wordChars.length <= maxCols) {
					line = word;
				} else {
					for (let i = 0; i < wordChars.length; i += maxCols) {
						const slice = wordChars.slice(i, i + maxCols).join("");
						if (i + maxCols < wordChars.length) result.push(slice);
						else line = slice;
					}
				}
			} else if (Array.from(line).length + 1 + wordChars.length <= maxCols) {
				line += " " + word;
			} else {
				result.push(line);
				if (wordChars.length <= maxCols) {
					line = word;
				} else {
					line = "";
					for (let i = 0; i < wordChars.length; i += maxCols) {
						const slice = wordChars.slice(i, i + maxCols).join("");
						if (i + maxCols < wordChars.length) result.push(slice);
						else line = slice;
					}
				}
			}
		}
		if (line) result.push(line);
	}
	return result.length > 0 ? result : [""];
}

const waveChars = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const waveWidth = 16;

export function waveMeter(samples: readonly number[], muted: boolean): string {
	if (muted) return "─".repeat(samples.length);
	return samples.map(value => {
		const curved = value <= 0 ? 0 : Math.pow(Math.min(1, value), 0.65);
		const index = Math.min(waveChars.length - 1, Math.round(curved * (waveChars.length - 1)));
		return waveChars[index]!;
	}).join("");
}

function formatDuration(seconds: number): string {
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export async function runOverlayDiscussion(
	ctx: ExtensionContext,
	{ profile, reply, connect = connectLive, startAudio = startMacAudio }: OverlayDiscussionOptions,
): Promise<OverlayDiscussionResult> {
	return ctx.ui.custom<OverlayDiscussionResult>(
		(tui, theme, keybindings, done) => {
			let phase: "starting" | "connecting" | "live" | "error" = "starting";
			let errorText: string | undefined;
			let deviceName = "Default microphone";
			let aecActive = false;
			let aecSupported = false;
			let headphones = false;
			let muted = false;
			const wave = new Array<number>(waveWidth).fill(0);
			let usd = 0;
			let startedAt = 0;
			let speakingUntil = 0;
			let closed = false;
			let scrollOffset = 0; // 0 = follow bottom
			const turns: TranscriptTurn[] = [];
			let audio: NativeAudio | undefined;
			let live: LiveConnection | undefined;
			let tick: NodeJS.Timeout | undefined;
			let limit: NodeJS.Timeout | undefined;

			const recordTranscript = (role: "user" | "model", text: string) => {
				if (!text) return;
				const speaker: TranscriptTurn["role"] = role === "user" ? "user" : "assistant";
				const last = turns.at(-1);
				if (last?.role === speaker) {
					last.text += text;
				} else if (text.trim()) {
					turns.push({ role: speaker, text: text.trimStart() });
				}
			};

			const redraw = () => {
				if (!closed) tui.requestRender();
			};

			const finish = (deliver: boolean, error?: string) => {
				if (closed) return;
				closed = true;
				clearInterval(tick);
				clearTimeout(limit);
				audio?.close();
				live?.close();
				const seconds = startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0;
				const transcript = deliver && turns.some(turn => turn.role === "user")
					? formatTranscript(turns) || undefined
					: undefined;
				done({ transcript, seconds, usd, error });
			};

			const fail = (message: string) => {
				if (closed) return;
				phase = "error";
				errorText = message;
				audio?.close();
				live?.close();
				clearTimeout(limit);
				redraw();
			};

			tick = setInterval(() => {
				if (!closed && (startedAt > 0 || speakingUntil > 0)) redraw();
			}, 250);

			void (async () => {
				try {
					const nativeAudio = await startAudio({
						ready: info => {
							if (closed) return;
							deviceName = info.device;
							aecActive = info.aec;
							if (info.aec) aecSupported = true;
							if (phase === "starting") phase = "connecting";
							redraw();
						},
						mic: pcm => {
							if (closed) return;
							const half = Math.floor(pcm.length / 4) * 2;
							const slices = muted ? [0, 0] : [
								pcmRmsLevel(pcm.subarray(0, half)),
								pcmRmsLevel(pcm.subarray(half)),
							];
							for (const sample of slices) {
								wave.shift();
								wave.push(sample);
							}
							if (!muted) live?.sendAudio(pcm);
							redraw();
						},
						error: message => fail(message),
						closed: error => {
							if (closed) return;
							fail(error || "Audio helper stopped.");
						},
					}, { headphones });
					if (closed) {
						nativeAudio.close();
						return;
					}
					audio = nativeAudio;
					if (phase === "starting") {
						phase = "connecting";
						redraw();
					}
					const connection = await connect(profile, reply, {
						ready: () => {
							if (closed) return;
							phase = "live";
							startedAt = Date.now();
							limit = setTimeout(() => fail("The 10-minute limit was reached."), maxDurationMs);
							redraw();
						},
						audio: pcm => {
							if (closed) return;
							speakingUntil = Date.now() + speakingHoldMs;
							audio?.sendAudio(pcm);
							redraw();
						},
						turnComplete: () => {
							if (closed) return;
							audio?.flush();
						},
						interrupted: () => {
							if (closed) return;
							speakingUntil = 0;
							audio?.clear();
							redraw();
						},
						transcript: (role, text) => {
							if (closed) return;
							recordTranscript(role, text);
							redraw();
						},
						cost: value => {
							if (closed) return;
							usd += value;
							redraw();
						},
						closed: error => {
							if (closed) return;
							fail(error || "Gemini Live disconnected.");
						},
					});
					if (closed) {
						connection.close();
						return;
					}
					live = connection;
				} catch (error) {
					fail(error instanceof Error ? error.message : "Could not start voice discussion.");
				}
			})();

			return {
				render(width: number): string[] {
					const boxWidth = Math.max(32, width);
					const inner = boxWidth - 4; // "│ " + content + " │"
					const border = (s: string) => theme.fg("border", s);

					const elapsed = startedAt ? formatDuration(Math.floor((Date.now() - startedAt) / 1000)) : "0:00";
					const metaPlain = ` ${elapsed} · ~$${usd.toFixed(3)} `;
					const metaLen = Array.from(metaPlain).length;
					const titleFit = fitPlain(` Pi Voice Discuss · ${"project" in profile ? "Cloud" : "Developer API"} · ${liveModel(profile)} `, Math.max(1, boxWidth - 3 - metaLen));
					const ruleLen = Math.max(0, boxWidth - 3 - Array.from(titleFit).length - metaLen);
					const topLine = border("╭─")
						+ theme.fg("accent", titleFit)
						+ border("─".repeat(ruleLen))
						+ theme.fg("dim", metaPlain)
						+ border("╮");

					const row = (plainLen: number, styled: string) => {
						const pad = Math.max(0, inner - plainLen);
						return border("│ ") + styled + " ".repeat(pad) + border(" │");
					};
					const divider = border("├" + "─".repeat(boxWidth - 2) + "┤");
					const bottomLine = border("╰" + "─".repeat(boxWidth - 2) + "╯");

					// Status row
					const speaking = phase === "live" && Date.now() < speakingUntil;
					const statusLabel = phase === "starting" ? "Starting audio…"
						: phase === "connecting" ? "Connecting to Gemini Live…"
							: phase === "error" ? "Error"
								: muted ? "Muted"
									: speaking ? "Speaking"
										: "Listening";
					const dot = phase === "error" ? "▲"
						: phase === "live" ? (muted ? "◯" : speaking ? "◉" : "●")
							: "◌";
					const statusColor = phase === "error" ? "error"
						: phase === "live" ? (muted ? "warning" : speaking ? "accent" : "success")
							: "dim";

					const meterPlain = waveMeter(wave, muted || phase !== "live");
					const leftStatusPlain = fitPlain(`${dot} ${statusLabel}`, Math.max(8, inner - meterPlain.length - 1));
					const gap1 = Math.max(1, inner - Array.from(leftStatusPlain).length - meterPlain.length);
					const waveActive = !muted && phase === "live" && wave.some(v => v > 0.02);
					const statusRow = row(
						Array.from(leftStatusPlain).length + gap1 + meterPlain.length,
						theme.fg(statusColor, leftStatusPlain) + " ".repeat(gap1) + theme.fg(waveActive ? "accent" : "dim", meterPlain),
					);

					const modeLabel = aecActive ? "Speakers (AEC)" : "Direct audio";
					const ctxLabel = typeof reply !== "string" && reply.turnCount
						? ` · Context: ${reply.turnCount} ${reply.turnCount === 1 ? "turn" : "turns"} (${((reply.chars ?? reply.latest.length) / 1000).toFixed(1)}k)`
						: "";
					const infoPlain = fitPlain(`Mic: ${deviceName} · ${modeLabel}${ctxLabel}`, inner);
					const infoRow = row(Array.from(infoPlain).length, theme.fg("dim", infoPlain));

					// Transcript area
					const transcriptLines: Array<{ plainLen: number; styled: string }> = [];
					if (errorText) {
						for (const l of wrapPlain(errorText, inner)) {
							const f = fitPlain(l, inner);
							transcriptLines.push({ plainLen: Array.from(f).length, styled: theme.fg("error", f) });
						}
					} else if (turns.length === 0) {
						const hint = phase === "live"
							? "Listening… speak naturally, or press Enter to finish."
							: "Opening native macOS audio and connecting to Gemini Live…";
						for (const l of wrapPlain(hint, inner)) {
							const f = fitPlain(l, inner);
							transcriptLines.push({ plainLen: Array.from(f).length, styled: theme.fg("muted", f) });
						}
					} else {
						for (let idx = 0; idx < turns.length; idx++) {
							const turn = turns[idx]!;
							const label = `${turn.role}:`;
							transcriptLines.push({
								plainLen: label.length,
								styled: theme.fg(turn.role === "user" ? "accent" : "muted", label),
							});
							for (const l of wrapPlain(turn.text, Math.max(8, inner - 2))) {
								const indented = fitPlain(`  ${l}`, inner);
								transcriptLines.push({
									plainLen: Array.from(indented).length,
									styled: indented,
								});
							}
							if (idx < turns.length - 1) {
								transcriptLines.push({ plainLen: 0, styled: "" });
							}
						}
					}

					const bodyHeight = 12;
					const maxScroll = Math.max(0, transcriptLines.length - bodyHeight);
					if (scrollOffset > maxScroll) scrollOffset = maxScroll;
					const endIdx = Math.max(0, transcriptLines.length - scrollOffset);
					const startIdx = Math.max(0, endIdx - bodyHeight);
					const visible = transcriptLines.slice(startIdx, endIdx);
					const bodyRows: string[] = [];
					for (const item of visible) bodyRows.push(row(item.plainLen, item.styled));
					while (bodyRows.length < bodyHeight) bodyRows.push(row(0, ""));

					// Footer hint row
					const aecHint = aecSupported ? `   h AEC: ${aecActive ? "on" : "off"}` : "";
					const footerText = phase === "error"
						? (turns.some(t => t.role === "user")
							? "Enter Send transcript so far   Esc Close"
							: "Enter / Esc Close")
						: `Enter End & send   Esc Discard   m ${muted ? "Unmute" : "Mute"}${aecHint}`;
					const footerPlain = fitPlain(footerText, inner);
					const footerRow = row(Array.from(footerPlain).length, theme.fg("dim", padRight(footerPlain, 0)));

					return [topLine, statusRow, infoRow, divider, ...bodyRows, divider, footerRow, bottomLine];
				},

				handleInput(data: string): void {
					if (keybindings.matches(data, "tui.select.confirm")) {
						finish(true, errorText);
						return;
					}
					if (keybindings.matches(data, "tui.select.cancel")) {
						finish(false, errorText);
						return;
					}
					if (keybindings.matches(data, "tui.select.up")) {
						scrollOffset += 1;
						redraw();
						return;
					}
					if (keybindings.matches(data, "tui.select.down")) {
						scrollOffset = Math.max(0, scrollOffset - 1);
						redraw();
						return;
					}
					if (keybindings.matches(data, "tui.select.pageUp")) {
						scrollOffset += 6;
						redraw();
						return;
					}
					if (keybindings.matches(data, "tui.select.pageDown")) {
						scrollOffset = Math.max(0, scrollOffset - 6);
						redraw();
						return;
					}
					if (phase === "live" && (isKey(data, "m") || isKey(data, " "))) {
						muted = !muted;
						if (muted) wave.fill(0);
						audio?.setMuted(muted);
						redraw();
						return;
					}
					if (phase === "live" && aecSupported && isKey(data, "h")) {
						headphones = !headphones;
						audio?.setHeadphones(headphones);
						redraw();
					}
				},

				invalidate(): void {},
			};
		},
		{
			overlay: true,
			overlayOptions: {
				anchor: "center",
				width: "78%",
				minWidth: 48,
				maxHeight: "75%",
			},
			blocked: { kind: "question", message: "Voice discussion" },
		},
	);
}
