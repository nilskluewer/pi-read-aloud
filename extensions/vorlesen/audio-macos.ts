import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, constants, mkdir, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { agentDir } from "./settings.ts";

const execFileAsync = promisify(execFile);

export const InFrame = {
	Audio: 1,
	Clear: 2,
	Flush: 3,
	Mute: 4,
	Headphones: 5,
	Stop: 6,
} as const;

export const OutFrame = {
	MicPcm: 1,
	Ready: 2,
	Error: 3,
} as const;

export function encodeFrame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
	const header = Buffer.allocUnsafe(5);
	header[0] = type;
	header.writeUInt32LE(payload.length, 1);
	return payload.length > 0 ? Buffer.concat([header, payload]) : header;
}

export class FrameDecoder {
	private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

	push(chunk: Buffer): Array<{ type: number; payload: Buffer }> {
		this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk;
		const frames: Array<{ type: number; payload: Buffer }> = [];
		while (this.buffer.length >= 5) {
			const type = this.buffer[0]!;
			const length = this.buffer.readUInt32LE(1);
			if (this.buffer.length < 5 + length) break;
			const payload = Buffer.from(this.buffer.subarray(5, 5 + length));
			this.buffer = this.buffer.subarray(5 + length);
			frames.push({ type, payload });
		}
		return frames;
	}
}

export function pcmRmsLevel(pcm: Buffer): number {
	const samples = Math.floor(pcm.length / 2);
	if (samples === 0) return 0;
	let sum = 0;
	for (let i = 0; i < samples; i++) {
		const sample = pcm.readInt16LE(i * 2);
		sum += sample * sample;
	}
	return Math.min(1, Math.sqrt(sum / samples) / 6000);
}

export function parseReadyPayload(payload: Buffer): { aec: boolean; device: string } {
	const text = payload.toString("utf8");
	const sep = text.indexOf("|");
	if (sep === -1) return { aec: false, device: text || "Default microphone" };
	return { aec: text.slice(0, sep) === "1", device: text.slice(sep + 1) || "Default microphone" };
}

export interface AudioHandlers {
	ready(info: { aec: boolean; device: string }): void;
	mic(pcm: Buffer): void;
	error(message: string): void;
	closed(error?: string): void;
}

export interface NativeAudio {
	sendAudio(pcm: Buffer): void;
	clear(): void;
	flush(): void;
	setMuted(muted: boolean): void;
	setHeadphones(headphones: boolean): void;
	close(): void;
}

let compiling: Promise<string> | undefined;

export async function ensureMacAudioBinary(cacheDir = join(agentDir, "cache")): Promise<string> {
	if (compiling) return compiling;
	compiling = (async () => {
		const sourceUrl = new URL("./audio-macos.swift", import.meta.url);
		const sourcePath = decodeURIComponent(sourceUrl.pathname);
		const source = await readFile(sourceUrl);
		const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
		const binaryPath = join(cacheDir, `pi-read-aloud-audio-${hash}`);
		try {
			await access(binaryPath, constants.X_OK);
			return binaryPath;
		} catch {
			// Compile once into the persistent cache directory.
		}
		await mkdir(cacheDir, { recursive: true });
		const tempPath = `${binaryPath}.${process.pid}.tmp`;
		try {
			await execFileAsync("/usr/bin/swiftc", [
				"-O",
				"-framework", "AVFoundation",
				"-framework", "CoreAudio",
				sourcePath,
				"-o", tempPath,
			], { timeout: 60_000 });
			await rename(tempPath, binaryPath);
			return binaryPath;
		} catch (error) {
			await unlink(tempPath).catch(() => {});
			throw new Error(`Could not compile macOS audio helper: ${error instanceof Error ? error.message : String(error)}`);
		}
	})();
	try {
		return await compiling;
	} finally {
		compiling = undefined;
	}
}

export async function startMacAudio(handlers: AudioHandlers, options: { headphones?: boolean } = {}): Promise<NativeAudio> {
	const binary = await ensureMacAudioBinary();
	const args = options.headphones ? ["--headphones"] : [];
	const child: ChildProcess = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"] });
	const decoder = new FrameDecoder();
	let closed = false;
	let lastError: string | undefined;

	const writeFrame = (type: number, payload?: Buffer) => {
		if (closed || !child.stdin?.writable) return;
		child.stdin.write(encodeFrame(type, payload));
	};

	child.stdout?.on("data", (chunk: Buffer) => {
		if (closed) return;
		for (const frame of decoder.push(chunk)) {
			if (frame.type === OutFrame.MicPcm) {
				handlers.mic(frame.payload);
			} else if (frame.type === OutFrame.Ready) {
				handlers.ready(parseReadyPayload(frame.payload));
			} else if (frame.type === OutFrame.Error) {
				lastError = frame.payload.toString("utf8");
				handlers.error(lastError);
			}
		}
	});

	child.stdin?.on("error", () => {});
	child.on("error", error => {
		if (closed) return;
		closed = true;
		handlers.closed(`Audio helper failed: ${error.message}`);
	});
	child.on("exit", code => {
		if (closed) return;
		closed = true;
		handlers.closed(code === 0 ? undefined : (lastError || `Audio helper exited (${code ?? "signal"}).`));
	});

	return {
		sendAudio: pcm => writeFrame(InFrame.Audio, pcm),
		clear: () => writeFrame(InFrame.Clear),
		flush: () => writeFrame(InFrame.Flush),
		setMuted: muted => writeFrame(InFrame.Mute, Buffer.from([muted ? 1 : 0])),
		setHeadphones: headphones => writeFrame(InFrame.Headphones, Buffer.from([headphones ? 1 : 0])),
		close: () => {
			if (closed) return;
			closed = true;
			try {
				if (child.stdin?.writable) child.stdin.end(encodeFrame(InFrame.Stop));
			} catch {
				// Best-effort graceful stop before kill.
			}
			setTimeout(() => {
				if (!child.killed) child.kill("SIGTERM");
			}, 300).unref();
		},
	};
}
