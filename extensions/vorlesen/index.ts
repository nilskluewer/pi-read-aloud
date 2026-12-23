import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readApiKey, synthesize, synthesizeCloud } from "./speech.ts";
import { loadSettings, saveSettings, type Settings } from "./settings.ts";
import { providerLabel, showSettings } from "./pane.ts";
import { ensureSupportedPlatform, play } from "./player.ts";

const maxText = 3500;
const sample = "Hello, this is a preview of Pi Read Aloud. This is how the selected voice sounds.";

function lastAssistant(ctx: ExtensionContext) {
	return ctx.sessionManager.getBranch().findLast((entry) =>
		entry.type === "message" && entry.message.role === "assistant");
}

export function speechText(markdown: string) {
	const text = markdown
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
	if (text.length <= maxText) return text;
	const end = text.slice(0, maxText).search(/\s+\S*$/);
	return text.slice(0, end > 0 ? end : maxText).trimEnd() + " … Der Rest steht im Chat.";
}

export default function vorlesen(pi: ExtensionAPI) {
	let enabled = false;
	let loaded = false;
	let settings: Settings | undefined;
	let previousAnswerId: string | undefined;
	let active: { controller: AbortController; done: Promise<void> } | undefined;

	function status(ctx: ExtensionContext) {
		ctx.ui.setStatus("vorlesen", enabled && settings
			? `Read Aloud: ${providerLabel(settings)} · ${settings.speed}×` : undefined);
	}

	function stop(ctx: ExtensionContext) {
		enabled = false;
		active?.controller.abort();
		status(ctx);
	}

	function queueSpeech(ctx: ExtensionContext, target: Settings, source: string, preview = false) {
		ensureSupportedPlatform();
		const previous = active;
		previous?.controller.abort();
		const controller = new AbortController();
		const signal = controller.signal;
		const warn = (message: string) => ctx.ui.notify(message, "warning");
		const done = (async () => {
			await previous?.done;
			signal.throwIfAborted();
			let wav: Buffer;
			if (target.provider === "api") {
				const profile = target.api!;
				const key = await readApiKey(profile.auth);
				signal.throwIfAborted();
				const text = preview ? source : speechText(source.replaceAll(key, "[key removed]"));
				if (!text) return;
				wav = await synthesize(text, key, profile, signal);
			} else {
				const text = preview ? source : speechText(source);
				if (!text) return;
				wav = await synthesizeCloud(text, target.cloud!, signal);
			}
			await play(wav, target.speed, signal, warn);
		})().catch(error => {
			if (!signal.aborted) warn(error instanceof Error ? error.message : "Read Aloud failed.");
		}).finally(() => {
			if (active?.controller === controller) active = undefined;
		});
		active = { controller, done };
	}

	const command = {
		description: "Open Read Aloud settings, or use /read-aloud toggle",
		handler: async (args: string, ctx: ExtensionContext) => {
			try {
				if (!loaded) {
					settings = await loadSettings();
					loaded = true;
				}
				const toggle = async () => {
					if (enabled) {
						stop(ctx);
						ctx.ui.notify("Read Aloud is off.", "info");
						return;
					}
					ensureSupportedPlatform();
					if (!settings) throw new Error("Run /read-aloud to choose a provider first.");
					if (settings.provider === "api") await readApiKey(settings.api!.auth);
					enabled = true;
					status(ctx);
					ctx.ui.notify(`Read Aloud is on. Finished reply text will be sent to ${providerLabel(settings)}.`, "info");
				};
				const save = async (next: Settings) => {
					const changedRoute = !settings || settings.provider !== next.provider
						|| JSON.stringify(settings[settings.provider]) !== JSON.stringify(next[next.provider]);
					await saveSettings(next);
					settings = next;
					if (changedRoute && enabled) {
						stop(ctx);
						ctx.ui.notify("Read Aloud is off after the provider or profile change. Turn it back on when ready.", "info");
					} else {
						if (changedRoute) active?.controller.abort();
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
				if (!ctx.hasUI) throw new Error("Read Aloud settings require the interactive Pi UI.");
				await showSettings(ctx.ui, {
					load: () => settings,
					save,
					enabled: () => enabled,
					toggle,
					preview: target => queueSpeech(ctx, target, sample, true),
				});
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : "Read Aloud failed.", "warning");
			}
		},
	};
	pi.registerCommand("read-aloud", command);
	pi.registerCommand("vorlesen", { ...command, description: "Vorlese-Einstellungen öffnen, oder /vorlesen toggle" });

	pi.on("agent_start", (_event, ctx) => {
		active?.controller.abort();
		previousAnswerId = lastAssistant(ctx)?.id;
	});

	pi.on("agent_settled", (event, ctx) => {
		if (!enabled || !settings || event.aborted) return;
		const entry = lastAssistant(ctx);
		if (!entry || entry.type !== "message" || entry.id === previousAnswerId
			|| entry.message.role !== "assistant" || entry.message.stopReason !== "stop") return;
		previousAnswerId = entry.id;
		const markdown = entry.message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n");
		if (markdown.trim()) queueSpeech(ctx, settings, markdown);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		stop(ctx);
		await active?.done;
		settings = undefined;
		loaded = false;
		previousAnswerId = undefined;
	});
}
