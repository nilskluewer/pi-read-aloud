import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { connectLive, wrapReply, type DiscussionMaterial, type LiveConnection } from "./live.ts";
import { liveModel, type LiveProfile } from "./settings.ts";

const maxDurationMs = 10 * 60_000;

export interface TranscriptTurn {
	role: "user" | "assistant";
	text: string;
}

export function formatTranscript(turns: ReadonlyArray<TranscriptTurn>): string {
	return turns
		.map(turn => ({ role: turn.role, text: turn.text.trim() }))
		.filter(turn => turn.text.length > 0)
		.map(turn => `${turn.role}: ${turn.text}`)
		.join("\n");
}

export interface DiscussionOptions {
	profile: LiveProfile;
	reply: DiscussionMaterial;
	send(transcript: string): void;
	ended(summary: { seconds: number; usd: number; sent: boolean; error?: string }): void;
	connect?: typeof connectLive;
}

export interface Discussion {
	url: string;
	agentReplied(markdown: string): void;
	close(): void;
}

export function openUrl(url: string) {
	const [command, args] = process.platform === "darwin" ? ["/usr/bin/open", [url]] as const
		: process.platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]] as const
			: ["xdg-open", [url]] as const;
	const child = spawn(command, args, { stdio: "ignore", detached: true });
	// The URL is also shown in Pi, so a missing opener is not fatal.
	child.once("error", () => {});
	child.unref();
}

/** Serves the microphone page on loopback, bridges audio to Gemini Live, and sends the verbatim transcript when done. */
export async function startDiscussion({ profile, reply, send, ended, connect = connectLive }: DiscussionOptions): Promise<Discussion> {
	const provider = "project" in profile ? "Google Cloud" : "Gemini Developer API";
	const page = (await readFile(new URL("./discussion.html", import.meta.url), "utf8"))
		.replace("{{provider}}", `${provider} (${liveModel(profile)})`);
	const key = randomBytes(24).toString("base64url");
	let origin = "";
	let browser: WebSocket | undefined;
	let live: LiveConnection | undefined;
	let startedAt = 0;
	let usd = 0;
	let latestReply: DiscussionMaterial = reply;
	let finished = false;
	let limit: NodeJS.Timeout | undefined;
	const turns: TranscriptTurn[] = [];

	const authorized = (url: string | undefined) => new URL(url ?? "/", origin).searchParams.get("key") === key;
	const emit = (event: object) => {
		if (browser?.readyState === WebSocket.OPEN) browser.send(JSON.stringify(event));
	};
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

	const server = createServer((request, response) => {
		if (request.method !== "GET" || request.headers.host !== new URL(origin).host || !authorized(request.url)) {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"content-security-policy": `default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; connect-src ${origin.replace("http", "ws")}`,
		}).end(page);
	});
	const sockets = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

	const finish = (error?: string, deliver = false) => {
		if (finished) return;
		finished = true;
		clearTimeout(limit);
		live?.close();
		let sent = false;
		if (deliver && turns.some(turn => turn.role === "user")) {
			const transcript = formatTranscript(turns);
			if (transcript) {
				send(transcript);
				sent = true;
			}
		}
		emit({ type: "ended", sent, error });
		browser?.close(1000);
		sockets.close();
		server.close();
		server.closeAllConnections();
		ended({ seconds: startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0, usd, sent, error });
	};

	server.on("upgrade", (request, socket, head) => {
		if (finished || browser || request.headers.origin !== origin || !authorized(request.url)) {
			socket.destroy();
			return;
		}
		sockets.handleUpgrade(request, socket, head, client => {
			browser = client;
			startedAt = Date.now();
			limit = setTimeout(() => finish("The 10-minute limit was reached. Nothing sent to Pi."), maxDurationMs);
			client.on("message", (data, isBinary) => {
				if (isBinary) live?.sendAudio(data as Buffer);
				else if (data.toString() === "end") finish(undefined, true);
				else if (data.toString() === "cancel") finish();
			});
			client.on("error", () => {});
			client.on("close", () => finish());
			connect(profile, latestReply, {
				ready: () => emit({ type: "ready" }),
				audio: pcm => { if (client.readyState === WebSocket.OPEN) client.send(pcm); },
				turnComplete: () => emit({ type: "turnComplete" }),
				interrupted: () => emit({ type: "interrupted" }),
				transcript: (role, text) => {
					recordTranscript(role, text);
					emit({ type: "transcript", role, text });
				},
				cost: value => {
					usd += value;
					emit({ type: "cost", usd });
				},
				closed: error => finish(error),
			}).then(connection => {
				if (finished) connection.close();
				else live = connection;
			}, error => finish(error instanceof Error ? error.message : "Gemini Live is unavailable."));
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	return {
		url: `${origin}/?key=${key}`,
		agentReplied: markdown => {
			latestReply = markdown;
			live?.sendText(`The coding agent finished. Its new reply:\n${wrapReply(markdown)}`);
			emit({ type: "agent" });
		},
		close: () => finish(),
	};
}
