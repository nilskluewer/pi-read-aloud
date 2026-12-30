import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { agentDir, type ApiProfile, type CloudProfile, type CloudAuth } from "./settings.ts";
const style = "Warm, calm and natural. Read at a conversational pace.";

export const cloudHosts = {
	global: "aiplatform.googleapis.com",
	us: "aiplatform.us.rep.googleapis.com",
	eu: "aiplatform.eu.rep.googleapis.com",
} as const;

export async function readApiKey(auth: ApiProfile["auth"], directory = agentDir): Promise<string> {
	if (auth === "file") {
		const saved = await readFile(join(directory, "vorlesen.key"), "utf8").catch(() => "");
		if (saved.trim()) return saved.trim();
		throw new Error("Legacy key file unavailable. Select shared authentication in /discuss-settings.");
	}
	const env = process.env.GEMINI_API_KEY?.trim();
	if (env) return env;
	if (auth === "env") throw new Error("Set GEMINI_API_KEY before using the Gemini Developer API.");
	let credentials;
	try {
		credentials = JSON.parse(await readFile(join(directory, "auth.json"), "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new Error("Could not read Pi's auth.json. Fix it or set GEMINI_API_KEY.");
		}
	}
	// Preserve existing Web Search identities when both entries exist.
	const entry = credentials?.gemini ?? credentials?.google;
	const key = typeof entry?.key === "string" ? entry.key.trim() : "";
	if (entry && ((entry.type && entry.type !== "api_key") || /^[!$]/.test(key))) {
		throw new Error("Use a Gemini API key, not a credential reference. Set GEMINI_API_KEY instead.");
	}
	if (!key) throw new Error("No Gemini API key. Run /login and select Google, or set GEMINI_API_KEY before starting Pi.");
	return key;
}

export async function checkDeveloperKey(auth: ApiProfile["auth"]) {
	const key = await readApiKey(auth);
	const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
		headers: { "x-goog-api-key": key },
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
	}).catch(() => { throw new Error("Could not reach the Gemini Developer API."); });
	await response.body?.cancel();
	if (!response.ok) throw new Error(`Gemini model catalog returned HTTP ${response.status}. Check key access and quota.`);
}

function decodeWav(audio: string | undefined) {
	const wav = Buffer.from(audio ?? "", "base64");
	if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
		throw new Error("Gemini hat keine abspielbare WAV-Datei geliefert.");
	}
	return wav;
}

async function postJson(url: string, headers: Record<string, string>, body: object, signal: AbortSignal, label: string) {
	const response = await fetch(url, {
		method: "POST",
		redirect: "error",
		headers: { "content-type": "application/json", ...headers },
		signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
		body: JSON.stringify(body),
	}).catch(() => { throw new Error(label + " ist nicht erreichbar oder hat zu lange gebraucht."); });
	if (!response.ok) {
		if (response.status === 429) throw new Error(label + ": Kontingent oder Rate-Limit erreicht.");
		if (response.status === 401 || response.status === 403) throw new Error(label + ": Zugriff verweigert. Anmeldedaten und Projektberechtigungen prüfen.");
		throw new Error(label + ": Sprachausgabe fehlgeschlagen (HTTP " + response.status + ").");
	}
	return response.json().catch(() => null) as Promise<unknown>;
}

interface Interaction {
	steps?: Array<{ type: string; content?: Array<{ type: string; data?: string }> }>;
}

export async function synthesize(text: string, key: string, { model, voice }: ApiProfile, signal: AbortSignal) {
	const data = await postJson("https://generativelanguage.googleapis.com/v1beta/interactions", { "x-goog-api-key": key }, {
		model,
		store: false,
		input: [{
			type: "user_input",
			content: [{ type: "text", text, annotations: [{ type: "speech_metadata", style }] }],
		}],
		response_format: { type: "audio" },
		generation_config: { speech_config: [{ voice }] },
	}, signal, "Gemini Developer API") as Interaction | null;
	const audio = data?.steps?.findLast(step => step.type === "model_output"
		&& step.content?.some(part => part.type === "audio" && part.data))
		?.content?.findLast(part => part.type === "audio" && part.data)?.data;
	return decodeWav(audio);
}

const scopes = ["https://www.googleapis.com/auth/cloud-platform"];
const clients = new WeakMap<CloudAuth, Promise<import("google-auth-library").AuthClient>>();

async function createClient(auth: CloudAuth) {
	const { GoogleAuth, Impersonated, JWT } = await import("google-auth-library");
	if (auth.method === "service-account") {
		const data = JSON.parse(await readFile(auth.path, "utf8"));
		if (data?.type !== "service_account" || typeof data.client_email !== "string" || typeof data.private_key !== "string") {
			throw new Error("Invalid service account key file.");
		}
		return new JWT({ email: data.client_email, key: data.private_key, scopes });
	}
	const sourceClient = await new GoogleAuth({ scopes }).getClient();
	if (auth.method === "adc") return sourceClient;
	return new Impersonated({ sourceClient, targetPrincipal: auth.email, targetScopes: scopes });
}

export async function accessToken(auth: CloudAuth) {
	try {
		let client = clients.get(auth);
		if (!client) {
			client = createClient(auth);
			clients.set(auth, client);
		}
		const { token } = await (await client).getAccessToken();
		if (token) return token;
	} catch {
		clients.delete(auth);
	}
	const advice = auth.method === "adc" ? "Run gcloud auth application-default login or configure ADC."
		: auth.method === "impersonation" ? "Check ADC and permission to impersonate the selected service account."
			: "Check the selected service account JSON file.";
	throw new Error(`Google Cloud authentication failed. ${advice}`);
}

interface CloudResponse {
	candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> } }>;
}

export async function synthesizeCloud(text: string, { project, location, model, voice, auth }: CloudProfile, signal: AbortSignal, getToken = accessToken) {
	signal.throwIfAborted();
	const token = await getToken(auth);
	signal.throwIfAborted();
	const url = `https://${cloudHosts[location]}/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:generateContent`;
	const data = await postJson(url, { Authorization: `Bearer ${token}`, "X-Goog-User-Project": project }, {
		contents: [{ role: "user", parts: [{ text, speechMetadata: { style } }] }],
		generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { voice } } },
	}, signal, "Google Cloud") as CloudResponse | null;
	return decodeWav(data?.candidates?.[0]?.content?.parts?.find(part => part.inlineData?.data)?.inlineData?.data);
}
