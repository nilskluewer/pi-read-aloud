import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const model = "gemini-3.8-flash-lite-tts";
const voice = "Sulafat";
const keyFile = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "vorlesen.key");
const playerFile = fileURLToPath(new URL("./play.ps1", import.meta.url));
const maxText = 3500;

async function readKey() {
	const envKey = process.env.GEMINI_API_KEY?.trim();
	if (envKey) return envKey;
	try {
		return (await readFile(keyFile, "utf8")).trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw new Error("Die Datei vorlesen.key lässt sich nicht lesen.");
	}
}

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

interface Interaction {
	steps?: Array<{ type: string; content?: Array<{ type: string; data?: string }> }>;
}

export async function synthesize(text: string, key: string, signal: AbortSignal) {
	const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
		method: "POST",
		redirect: "error",
		headers: { "content-type": "application/json", "x-goog-api-key": key },
		signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
		body: JSON.stringify({
			model,
			store: false,
			input: [{
				type: "user_input",
				content: [{
					type: "text",
					text,
					annotations: [{ type: "speech_metadata", style: "Warm, calm and natural. Read at a conversational pace." }],
				}],
			}],
			response_format: { type: "audio" },
			generation_config: { speech_config: [{ voice }] },
		}),
	}).catch(() => { throw new Error("Gemini ist nicht erreichbar oder hat zu lange gebraucht."); });
	if (!response.ok) {
		if (response.status === 429) throw new Error("Gemini-Kontingent oder Rate-Limit erreicht.");
		if (response.status === 401 || response.status === 403) throw new Error("Gemini verweigert den Zugriff. API-Schlüssel und Projektfreigabe prüfen.");
		throw new Error("Gemini-Sprachausgabe fehlgeschlagen (HTTP " + response.status + ").");
	}
	const data = await response.json().catch(() => null) as Interaction | null;
	const audio = data?.steps?.findLast(step => step.type === "model_output"
		&& step.content?.some(part => part.type === "audio" && part.data))
		?.content?.findLast(part => part.type === "audio" && part.data)?.data;
	const wav = Buffer.from(audio ?? "", "base64");
	if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
		throw new Error("Gemini hat keine abspielbare WAV-Datei geliefert.");
	}
	return wav;
}

async function play(wav: Buffer, rate: number, signal: AbortSignal, warn: (message: string) => void) {
	signal.throwIfAborted();
	const dir = await mkdtemp(join(tmpdir(), "pi-vorlesen-"));
	const wavePath = join(dir, "answer.wav");
	const stopPath = join(dir, "stop");
	const stop = () => { void writeFile(stopPath, "").catch(() => {}); };
	try {
		await writeFile(wavePath, wav);
		signal.throwIfAborted();
		signal.addEventListener("abort", stop, { once: true });
		const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		const env = { ...process.env };
		delete env.GEMINI_API_KEY;
		await new Promise<void>((resolve, reject) => {
			const child = spawn(powershell, [
				"-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", playerFile,
				"-WavePath", wavePath, "-StopPath", stopPath, "-OwnerId", String(process.pid), "-Rate", String(rate),
			], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env });
			let result = "";
			child.stdout.setEncoding("utf8").on("data", chunk => { result += chunk; });
			child.once("error", () => reject(new Error("Windows-Wiedergabe konnte nicht gestartet werden.")));
			child.once("close", code => {
				if (result.includes("spotify-pause-failed")) warn("Spotify ließ sich nicht pausieren.");
				if (result.includes("spotify-resume-failed")) warn("Spotify bitte von Hand fortsetzen.");
				if (code === 0) resolve();
				else reject(new Error("Windows konnte das Audio nicht abspielen."));
			});
		});
	} finally {
		signal.removeEventListener("abort", stop);
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

export default function vorlesen(pi: ExtensionAPI) {
	let enabled = false;
	let speed = 1;
	const speedLabel = () => String(speed).replace(".", ",") + "×";
	let previousAnswerId: string | undefined;
	let active: { controller: AbortController; done: Promise<void> } | undefined;

	const command = {
		description: "Toggle spoken replies or set playback speed, e.g. /read-aloud 1.5",
		handler: async (args: string, ctx: ExtensionContext) => {
			const command = args.trim();
			if (command.toLowerCase() === "tempo") {
				ctx.ui.notify("Vorlesetempo: " + speedLabel(), "info");
				return;
			}
			if (command) {
				const input = command.replace(/^tempo\s+/i, "").replace(/^[x×]\s*|\s*[x×]$/i, "");
				const value = /^\d+(?:[.,]\d+)?$/.test(input) ? Number(input.replace(",", ".")) : NaN;
				if (!Number.isFinite(value) || value < 0.75 || value > 2.5) {
					ctx.ui.notify("Tempo von 0,75× bis 2,5×, z. B. /vorlesen 1.25 oder /vorlesen x2.", "warning");
					return;
				}
				speed = value;
				if (enabled) ctx.ui.setStatus("vorlesen", "Vorlesen: " + speedLabel());
				ctx.ui.notify("Vorlesetempo ab der nächsten Antwort: " + speedLabel(), "info");
				return;
			}
			if (enabled) {
				enabled = false;
				active?.controller.abort();
				ctx.ui.setStatus("vorlesen", undefined);
				ctx.ui.notify("Vorlesen aus.", "info");
				return;
			}
			if (process.platform !== "win32") {
				ctx.ui.notify("Vorlesen ist derzeit nur unter Windows verfügbar.", "warning");
				return;
			}
			try {
				if (!await readKey()) {
					ctx.ui.notify("Gemini-Schlüssel fehlt: GEMINI_API_KEY setzen oder vorlesen.key im Pi-Agentenordner ablegen.", "warning");
					return;
				}
			} catch {
				ctx.ui.notify("Die Datei vorlesen.key lässt sich nicht lesen.", "warning");
				return;
			}
			enabled = true;
			ctx.ui.setStatus("vorlesen", "Vorlesen: " + speedLabel());
			ctx.ui.notify("Vorlesen an: Fertige Textantworten werden zum Vorlesen an Gemini gesendet.", "info");
		},
	};
	pi.registerCommand("read-aloud", command);
	pi.registerCommand("vorlesen", { ...command, description: "Vorlesen an/aus oder Tempo einstellen, z. B. /vorlesen 1.5" });

	pi.on("agent_start", (_event, ctx) => {
		active?.controller.abort();
		previousAnswerId = lastAssistant(ctx)?.id;
	});

	pi.on("agent_settled", (event, ctx) => {
		if (!enabled || event.aborted) return;
		const entry = lastAssistant(ctx);
		if (!entry || entry.type !== "message" || entry.id === previousAnswerId
			|| entry.message.role !== "assistant" || entry.message.stopReason !== "stop") return;
		previousAnswerId = entry.id;
		const markdown = entry.message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n\n");
		if (!markdown.trim()) return;

		const previous = active;
		previous?.controller.abort();
		const controller = new AbortController();
		const signal = controller.signal;
		const warn = (message: string) => ctx.ui.notify(message, "warning");
		const rate = speed;
		const done = (async () => {
			await previous?.done;
			signal.throwIfAborted();
			const key = await readKey();
			if (!key) throw new Error("Gemini-Schlüssel fehlt.");
			const text = speechText(markdown.replaceAll(key, "[Schlüssel entfernt]"));
			if (!text) return;
			const wav = await synthesize(text, key, signal);
			await play(wav, rate, signal, warn);
		})().catch(error => {
			if (!signal.aborted) warn(error instanceof Error ? error.message : "Vorlesen fehlgeschlagen.");
		}).finally(() => {
			if (active?.controller === controller) active = undefined;
		});
		active = { controller, done };
	});

	pi.on("session_shutdown", async () => {
		enabled = false;
		active?.controller.abort();
		await active?.done;
	});
}
