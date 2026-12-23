import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const windowsPlayerFile = fileURLToPath(new URL("./play.ps1", import.meta.url));
const playbackTimeoutMs = 12 * 60_000;

export function ensureSupportedPlatform(platform: NodeJS.Platform = process.platform) {
	if (platform !== "win32" && platform !== "darwin") {
		throw new Error("Audio playback is available on Windows and macOS only.");
	}
}

export function sanitizedEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env = { ...source };
	delete env.GEMINI_API_KEY;
	delete env.GOOGLE_APPLICATION_CREDENTIALS;
	return env;
}

export function macosPlayerArgs(wavePath: string, rate: number) {
	return rate === 1 ? [wavePath] : ["-r", String(rate), "-q", "1", wavePath];
}

type SpawnFn = typeof spawn;

function runShortCommand(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, spawnFn: SpawnFn) {
	return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
		const child = spawnFn(command, args, { stdio: ["ignore", "pipe", "ignore"], env });
		let stdout = "";
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill("SIGTERM");
			reject(new Error(`${command} timed out`));
		}, timeoutMs);
		child.stdout?.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
		child.once("error", error => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", code => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ code, stdout });
		});
	});
}

async function pauseMacosSpotify(env: NodeJS.ProcessEnv, spawnFn: SpawnFn) {
	try {
		const running = await runShortCommand("/usr/bin/pgrep", ["-x", "Spotify"], env, 2_000, spawnFn);
		if (running.code !== 0) return { paused: false, failed: false };
	} catch {
		return { paused: false, failed: false };
	}
	try {
		const result = await runShortCommand("/usr/bin/osascript", [
			"-e", 'tell application "Spotify"',
			"-e", "if player state is playing then",
			"-e", "pause",
			"-e", 'return "paused"',
			"-e", "end if",
			"-e", "end tell",
		], env, 3_000, spawnFn);
		if (result.code !== 0) return { paused: false, failed: true };
		return { paused: result.stdout.trim() === "paused", failed: false };
	} catch {
		return { paused: false, failed: true };
	}
}

async function resumeMacosSpotify(env: NodeJS.ProcessEnv, spawnFn: SpawnFn) {
	try {
		const result = await runShortCommand("/usr/bin/osascript", [
			"-e", 'tell application "Spotify"',
			"-e", "if player state is paused then",
			"-e", "play",
			"-e", "end if",
			"-e", "end tell",
		], env, 3_000, spawnFn);
		return result.code === 0;
	} catch {
		return false;
	}
}

export async function playMacos(
	wavePath: string,
	rate: number,
	signal: AbortSignal,
	warn: (message: string) => void,
	env: NodeJS.ProcessEnv = sanitizedEnv(),
	spawnFn: SpawnFn = spawn,
) {
	signal.throwIfAborted();
	const spotify = await pauseMacosSpotify(env, spawnFn);
	if (spotify.failed) warn("Spotify ließ sich nicht pausieren.");
	try {
		signal.throwIfAborted();
		await new Promise<void>((resolve, reject) => {
			const child = spawnFn("/usr/bin/afplay", macosPlayerArgs(wavePath, rate), { stdio: "ignore", env });
			let timedOut = false;
			const stop = () => { child.kill("SIGTERM"); };
			const timer = setTimeout(() => {
				timedOut = true;
				child.kill("SIGTERM");
			}, playbackTimeoutMs);
			const cleanup = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", stop);
			};
			signal.addEventListener("abort", stop, { once: true });
			child.once("error", () => {
				cleanup();
				reject(new Error("macOS-Wiedergabe konnte nicht gestartet werden."));
			});
			child.once("close", code => {
				cleanup();
				if (timedOut) reject(new Error("macOS-Wiedergabe hat zu lange gedauert."));
				else if (signal.aborted || code === 0) resolve();
				else reject(new Error("macOS konnte das Audio nicht abspielen."));
			});
		});
	} finally {
		if (spotify.paused && !(await resumeMacosSpotify(env, spawnFn))) {
			warn("Spotify bitte von Hand fortsetzen.");
		}
	}
}

async function playWindows(
	wavePath: string,
	stopPath: string,
	rate: number,
	signal: AbortSignal,
	warn: (message: string) => void,
	env: NodeJS.ProcessEnv,
) {
	const stop = () => { void writeFile(stopPath, "").catch(() => {}); };
	try {
		signal.addEventListener("abort", stop, { once: true });
		const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
		await new Promise<void>((resolve, reject) => {
			const child = spawn(powershell, [
				"-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", windowsPlayerFile,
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
	}
}

export async function play(wav: Buffer, rate: number, signal: AbortSignal, warn: (message: string) => void) {
	ensureSupportedPlatform();
	signal.throwIfAborted();
	const dir = await mkdtemp(join(tmpdir(), "pi-vorlesen-"));
	const wavePath = join(dir, "answer.wav");
	const env = sanitizedEnv();
	try {
		await writeFile(wavePath, wav);
		signal.throwIfAborted();
		if (process.platform === "win32") {
			await playWindows(wavePath, join(dir, "stop"), rate, signal, warn, env);
		} else {
			await playMacos(wavePath, rate, signal, warn, env);
		}
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}
