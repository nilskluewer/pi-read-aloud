import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StreamChunker, speechText, splitSpeechChunks } from "./chunker.ts";
import { openUrl, startDiscussion, type Discussion } from "./discussion.ts";
import { buildDiscussionContext } from "./live.ts";
import { runOverlayDiscussion } from "./overlay.ts";
import { providerLabel, showSettings } from "./pane.ts";
import { ensureSupportedPlatform, playStream } from "./player.ts";
import { loadSettings, saveSettings, type Settings } from "./settings.ts";
import { readApiKey, synthesize, synthesizeCloud } from "./speech.ts";

export { speechText };

const sample = "Hello, this is a preview of Pi Voice Discuss. This is how the selected voice sounds.";
const maxConcurrentTts = 2;

export interface VorlesenDeps {
	readApiKey: typeof readApiKey;
	synthesize: typeof synthesize;
	synthesizeCloud: typeof synthesizeCloud;
	loadSettings: typeof loadSettings;
	saveSettings: typeof saveSettings;
	ensureSupportedPlatform: typeof ensureSupportedPlatform;
	playStream: typeof playStream;
	startDiscussion: typeof startDiscussion;
	openUrl: typeof openUrl;
	runOverlayDiscussion: typeof runOverlayDiscussion;
	supportsNativeOverlay: () => boolean;
}

const defaultDeps: VorlesenDeps = {
	readApiKey,
	synthesize,
	synthesizeCloud,
	loadSettings,
	saveSettings,
	ensureSupportedPlatform,
	playStream,
	startDiscussion,
	openUrl,
	runOverlayDiscussion,
	supportsNativeOverlay: () => process.platform === "darwin",
};

type ChunkResult = { ok: true; wav: Buffer } | { ok: false; error: unknown };

interface PendingJob {
	text: string;
	resolve: (result: ChunkResult) => void;
}

interface SpeechPipeline {
	push(text: string): void;
	finish(): void;
	abort(): void;
	done: Promise<void>;
}

interface StreamSession {
	chunker: StreamChunker;
	pipeline?: SpeechPipeline;
	hasTextBlock: boolean;
	hadStreamEvents: boolean;
	discarded: boolean;
	completed: boolean;
}

function lastAssistant(ctx: ExtensionContext) {
	return ctx.sessionManager.getBranch().findLast((entry) =>
		entry.type === "message" && entry.message.role === "assistant");
}

function assistantMarkdown(message: { content: Array<{ type: string; text?: string }> }) {
	return message.content.flatMap(part => part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n\n");
}

function readAloudProfile(settings: Settings) {
	const profile = settings[settings.provider]!;
	return JSON.stringify(profile, (key, value) => key === "liveModel" || key === "liveVoices" ? undefined : value);
}

function isIdle(ctx: ExtensionContext) {
	return typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
}

export default function vorlesen(pi: ExtensionAPI, overrides: Partial<VorlesenDeps> = {}) {
	const deps: VorlesenDeps = { ...defaultDeps, ...overrides };
	let enabled = false;
	let loaded = false;
	let settings: Settings | undefined;
	let previousAnswerId: string | undefined;
	let active: SpeechPipeline | undefined;
	let streamSession: StreamSession | undefined;
	let discussion: Discussion | undefined;

	function status(ctx: ExtensionContext) {
		ctx.ui.setStatus("vorlesen", enabled && settings
			? `Read Aloud: ${providerLabel(settings)} · ${settings.speed}×` : undefined);
	}

	function cancelStream() {
		if (!streamSession) return;
		streamSession.discarded = true;
		streamSession.pipeline?.abort();
		streamSession.pipeline = undefined;
	}

	function stop(ctx: ExtensionContext) {
		enabled = false;
		cancelStream();
		streamSession = undefined;
		active?.abort();
		status(ctx);
	}

	function startPipeline(ctx: ExtensionContext, target: Settings, preview = false): SpeechPipeline {
		deps.ensureSupportedPlatform();
		const previous = active;
		previous?.abort();

		const controller = new AbortController();
		const signal = controller.signal;
		const warn = (message: string) => ctx.ui.notify(message, "warning");
		const pendingJobs: PendingJob[] = [];
		const slots: Array<Promise<ChunkResult>> = [];
		let inFlight = 0;
		let finished = false;
		let cancelled = false;
		let notifySlot: (() => void) | undefined;
		let apiKeyPromise: Promise<string> | undefined;

		const wake = () => {
			const resolve = notifySlot;
			notifySlot = undefined;
			resolve?.();
		};

		const synthesizeChunk = async (text: string) => {
			signal.throwIfAborted();
			if (target.provider === "api") {
				const profile = target.api!;
				if (!apiKeyPromise) apiKeyPromise = deps.readApiKey(profile.auth);
				const key = await apiKeyPromise;
				signal.throwIfAborted();
				const safeText = preview ? text : text.replaceAll(key, "[key removed]");
				return deps.synthesize(safeText, key, profile, signal);
			}
			return deps.synthesizeCloud(text, target.cloud!, signal);
		};

		const pump = () => {
			while (inFlight < maxConcurrentTts && pendingJobs.length > 0 && !signal.aborted) {
				const job = pendingJobs.shift()!;
				inFlight++;
				synthesizeChunk(job.text)
					.then(
						wav => job.resolve({ ok: true, wav }),
						error => job.resolve({ ok: false, error }),
					)
					.finally(() => {
						inFlight--;
						pump();
					});
			}
		};

		const abort = () => {
			if (cancelled) return;
			cancelled = true;
			controller.abort();
			while (pendingJobs.length > 0) {
				pendingJobs.shift()!.resolve({ ok: false, error: signal.reason });
			}
			wake();
		};

		const push = (text: string) => {
			if (finished || cancelled || signal.aborted || !text.trim()) return;
			const slot = new Promise<ChunkResult>(resolve => {
				pendingJobs.push({ text, resolve });
			});
			slots.push(slot);
			pump();
			wake();
		};

		const finish = () => {
			if (finished) return;
			finished = true;
			wake();
		};

		async function* audioChunks() {
			let cursor = 0;
			for (;;) {
				while (cursor === slots.length && !finished && !signal.aborted) {
					await new Promise<void>(resolve => { notifySlot = resolve; });
				}
				signal.throwIfAborted();
				if (cursor === slots.length && finished) return;
				const result = await slots[cursor++];
				signal.throwIfAborted();
				if (!result.ok) {
					controller.abort(result.error);
					while (pendingJobs.length > 0) {
						pendingJobs.shift()!.resolve({ ok: false, error: result.error });
					}
					throw result.error;
				}
				yield result.wav;
			}
		}

		const done = (async () => {
			await previous?.done;
			signal.throwIfAborted();
			await deps.playStream(audioChunks(), target.speed, signal, warn);
		})().catch(error => {
			if (!cancelled) warn(error instanceof Error ? error.message : "Read Aloud failed.");
		}).finally(() => {
			if (active === pipeline) active = undefined;
		});

		const pipeline: SpeechPipeline = { push, finish, abort, done };
		active = pipeline;
		return pipeline;
	}

	function queueChunks(ctx: ExtensionContext, target: Settings, chunks: string[], preview = false) {
		if (chunks.length === 0) return;
		const pipeline = startPipeline(ctx, target, preview);
		for (const chunk of chunks) pipeline.push(chunk);
		pipeline.finish();
	}

	function queueSpeech(ctx: ExtensionContext, target: Settings, source: string, preview = false) {
		if (preview) {
			queueChunks(ctx, target, [source], true);
			return;
		}
		const chunks = splitSpeechChunks(source);
		queueChunks(ctx, target, chunks, false);
	}

	function dispatchStreamChunks(ctx: ExtensionContext, session: StreamSession, chunks: string[]) {
		if (!settings || chunks.length === 0) return;
		if (!session.pipeline) session.pipeline = startPipeline(ctx, settings);
		for (const chunk of chunks) session.pipeline.push(chunk);
	}

	function finalizeStream(ctx: ExtensionContext, session: StreamSession) {
		if (session.completed || session.discarded) return;
		const remaining = session.chunker.flush();
		dispatchStreamChunks(ctx, session, remaining);
		session.pipeline?.finish();
		session.completed = true;
	}

	const command = {
		description: "Open Pi Voice Discuss settings, or use /read-aloud toggle",
		handler: async (args: string, ctx: ExtensionContext) => {
			try {
				if (!loaded) {
					settings = await deps.loadSettings();
					loaded = true;
				}
				const toggle = async () => {
					if (enabled) {
						stop(ctx);
						ctx.ui.notify("Read Aloud is off.", "info");
						return;
					}
					deps.ensureSupportedPlatform();
					if (!settings) throw new Error("Run /read-aloud to choose a provider first.");
					let apiKey: string | undefined;
					if (settings.provider === "api") apiKey = await deps.readApiKey(settings.api!.auth);
					enabled = true;
					status(ctx);
					if (isIdle(ctx)) {
						const entry = lastAssistant(ctx);
						if (entry && entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop") {
							const markdown = assistantMarkdown(entry.message);
							const source = apiKey ? markdown.replaceAll(apiKey, "[key removed]") : markdown;
							const chunks = splitSpeechChunks(source);
							if (chunks.length > 0) {
								previousAnswerId = entry.id;
								queueChunks(ctx, settings, chunks);
								ctx.ui.notify(`Read Aloud is on. Reading the last reply via ${providerLabel(settings)}.`, "info");
								return;
							}
						}
					}
					ctx.ui.notify(`Read Aloud is on. Reply text will be sent to ${providerLabel(settings)}.`, "info");
				};
				const save = async (next: Settings) => {
					const profileChanged = !settings || settings.provider !== next.provider
						|| JSON.stringify(settings[settings.provider]) !== JSON.stringify(next[next.provider]);
					if (profileChanged && (discussion || overlayActive)) {
						throw new Error("End or discard the current discussion before changing the voice profile.");
					}
					const speechChanged = !settings || settings.provider !== next.provider
						|| readAloudProfile(settings) !== readAloudProfile(next);
					await deps.saveSettings(next);
					settings = next;
					if (speechChanged && enabled) {
						stop(ctx);
						ctx.ui.notify("Read Aloud is off after the provider or profile change. Turn it back on when ready.", "info");
					} else {
						if (speechChanged) {
							cancelStream();
							active?.abort();
						}
						status(ctx);
					}
				};

				const argument = args.trim();
				if (argument === "toggle") return await toggle();
				if (argument === "tempo" && settings) {
					ctx.ui.notify(`Playback speed: ${settings.speed}×`, "info");
					return;
				}
				const speed = argument.replace(/^tempo\s+/i, "").replace(/^[x×]\s*|\s*[x×]$/i, "").replace(",", ".");
				if (settings && /^\d+(?:\.\d+)?$/.test(speed)) {
					const value = Number(speed);
					await save({ ...settings, speed: value });
					ctx.ui.notify(`Playback speed: ${value}×`, "info");
					return;
				}
				if (argument) throw new Error("Use /read-aloud for settings or /read-aloud toggle.");
				if (!ctx.hasUI) throw new Error("Pi Voice Discuss settings require the interactive Pi UI.");
				await showSettings(ctx.ui, {
					load: () => settings,
					save,
					enabled: () => enabled,
					toggle,
					preview: target => queueSpeech(ctx, target, sample, true),
				}, ctx.mode === "tui");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "Read Aloud failed.", "warning");
			}
		},
	};
	pi.registerCommand("read-aloud", command);
	pi.registerCommand("vorlesen", { ...command, description: "Vorlese-Einstellungen öffnen, oder /vorlesen toggle" });

	let overlayActive = false;
	async function startVoiceDiscussion(ctx: ExtensionContext, forceBrowser = false) {
		if (overlayActive) return;
		try {
			if (!loaded) {
				settings = await deps.loadSettings();
				loaded = true;
			}
			if (!settings) return await command.handler("", ctx);
			const profile = settings[settings.provider]!;
			const material = buildDiscussionContext(ctx.sessionManager.getBranch());
			if (!material) throw new Error("There is no reply to discuss yet. Wait for Pi to finish a reply.");
			if (!isIdle(ctx)) ctx.ui.notify("Discussing the last completed reply. New Pi replies won’t be added to this discussion.", "info");
			discussion?.close();
			cancelStream();
			active?.abort();

			let queued = false;
			const send = (transcript: string) => {
				queued = !isIdle(ctx);
				pi.sendUserMessage(`[Voice discussion]\n${transcript}`, queued ? { deliverAs: "followUp" } : undefined);
			};
			const report = (seconds: number, usd: number, sent: boolean, error?: string) => {
				if (!seconds && !error && !sent) return;
				const suffix = !sent ? "" : queued ? " Transcript queued as a follow-up." : " Transcript sent.";
				ctx.ui.notify(`Discussion ended after ${seconds} s, about $${usd.toFixed(3)}.${suffix}${error ? ` ${error}` : ""}`, error ? "warning" : "info");
			};

			if (!forceBrowser && ctx.hasUI && typeof ctx.ui.custom === "function" && deps.supportsNativeOverlay()) {
				overlayActive = true;
				try {
					const result = await deps.runOverlayDiscussion(ctx, { profile, reply: material });
					if (result.transcript) send(result.transcript);
					report(result.seconds, result.usd, Boolean(result.transcript), result.error);
				} finally {
					overlayActive = false;
				}
				return;
			}

			const current = await deps.startDiscussion({
				profile,
				reply: material,
				send,
				ended: ({ seconds, usd, sent, error }) => {
					if (discussion === current) discussion = undefined;
					report(seconds, usd, sent, error);
				},
			});
			discussion = current;
			deps.openUrl(current.url);
			ctx.ui.notify(`Discussion page: ${current.url}`, "info");
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : "The discussion could not start.", "warning");
		}
	}

	const discuss = {
		description: "Discuss the last reply by voice with Gemini Live",
		handler: async (args: string, ctx: ExtensionContext) => {
			if (args.trim()) {
				ctx.ui.notify("Use /discuss, /discuss-browser or /discuss-settings.", "warning");
				return;
			}
			return startVoiceDiscussion(ctx);
		},
	};
	pi.registerCommand("discuss", discuss);
	pi.registerCommand("discuss-settings", {
		description: "Choose a voice provider, discussion model, voice and read-aloud preferences",
		handler: (_args, ctx) => command.handler("", ctx),
	});
	pi.registerCommand("discuss-browser", {
		description: "Discuss the last reply by voice in a browser",
		handler: (_args, ctx) => startVoiceDiscussion(ctx, true),
	});
	pi.registerCommand("besprechen", { ...discuss, description: "Letzte Antwort per Sprache besprechen und das Transkript an Pi senden" });
	pi.registerShortcut?.("ctrl+shift+v", {
		description: "Discuss the last reply by voice",
		handler: ctx => startVoiceDiscussion(ctx),
	});

	pi.on("agent_start", (_event, ctx) => {
		cancelStream();
		streamSession = undefined;
		active?.abort();
		previousAnswerId = lastAssistant(ctx)?.id;
	});

	pi.on("message_start", (event) => {
		if (!enabled || !settings || discussion || overlayActive || event.message.role !== "assistant") return;
		cancelStream();
		streamSession = {
			chunker: new StreamChunker(),
			hasTextBlock: false,
			hadStreamEvents: false,
			discarded: false,
			completed: false,
		};
	});

	pi.on("message_update", (event, ctx) => {
		if (!enabled || !settings || !streamSession || streamSession.discarded) return;
		const update = event.assistantMessageEvent;
		if (update.type === "text_start") {
			if (streamSession.hasTextBlock) {
				dispatchStreamChunks(ctx, streamSession, streamSession.chunker.push("\n\n"));
			}
			streamSession.hasTextBlock = true;
			return;
		}
		if (update.type === "text_delta") {
			streamSession.hadStreamEvents = true;
			dispatchStreamChunks(ctx, streamSession, streamSession.chunker.push(update.delta));
			return;
		}
		if (update.type === "toolcall_start" || update.type === "error") {
			cancelStream();
			return;
		}
		if (update.type === "done") {
			if (update.reason === "stop") {
				finalizeStream(ctx, streamSession);
			} else {
				cancelStream();
			}
		}
	});

	pi.on("message_end", (event, ctx) => {
		if (!streamSession || event.message.role !== "assistant" || streamSession.discarded) return;
		const stopReason = "stopReason" in event.message ? event.message.stopReason : undefined;
		if (stopReason === "stop") {
			if (streamSession.hadStreamEvents) finalizeStream(ctx, streamSession);
		} else if (stopReason) {
			cancelStream();
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		const session = streamSession;
		streamSession = undefined;
		if (event.aborted) {
			session?.pipeline?.abort();
			return;
		}
		if (discussion || overlayActive || !enabled || !settings) return;
		const entry = lastAssistant(ctx);
		if (!entry || entry.type !== "message" || entry.id === previousAnswerId
			|| entry.message.role !== "assistant" || entry.message.stopReason !== "stop") return;
		previousAnswerId = entry.id;
		if (session && !session.discarded && session.completed) return;
		const markdown = assistantMarkdown(entry.message);
		if (!markdown.trim()) return;
		queueSpeech(ctx, settings, markdown);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		discussion?.close();
		stop(ctx);
		await active?.done;
		settings = undefined;
		loaded = false;
		previousAnswerId = undefined;
	});
}
