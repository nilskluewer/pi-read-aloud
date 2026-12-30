import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
export const configPath = join(agentDir, "pi-voice-discuss.json");
const legacyConfigPath = join(agentDir, "pi-read-aloud.json");
export const models = ["gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"] as const;
export const apiLiveModels = ["gemini-live-1", "gemini-4-live", "gemini-3.8-live"] as const;
export const cloudLiveModel = "gemini-3.8-live";
export const voices = ["Sulafat", "Kore", "Charon", "Aoede", "Puck", "Zephyr"] as const;
export const livePresets = {
	Achernar: "Soft",
	Achird: "Friendly",
	Algenib: "Gravelly",
	Algieba: "Smooth",
	Alnilam: "Firm",
	Aoede: "Breezy",
	Autonoe: "Bright",
	Callirrhoe: "Easy-going",
	Charon: "Informative",
	Despina: "Smooth",
	Enceladus: "Breathy",
	Erinome: "Clear",
	Fenrir: "Excitable",
	Gacrux: "Mature",
	Iapetus: "Clear",
	Kore: "Firm",
	Laomedeia: "Upbeat",
	Leda: "Youthful",
	Orus: "Firm",
	Puck: "Upbeat",
	Pulcherrima: "Forward",
	Rasalgethi: "Informative",
	Sadachbia: "Lively",
	Sadaltager: "Knowledgeable",
	Schedar: "Even",
	Sulafat: "Warm",
	Umbriel: "Easy-going",
	Vindemiatrix: "Gentle",
	Zephyr: "Bright",
	Zubenelgenubi: "Casual",
} as const;

export const locations = ["eu", "us", "global"] as const;
export type CloudLocation = (typeof locations)[number];
export type Provider = "api" | "cloud";
type LiveModel = (typeof apiLiveModels)[number];
type VoiceSettings = {
	model: (typeof models)[number];
	voice: (typeof voices)[number];
	liveVoices?: Partial<Record<LiveModel, string>>;
};
export type ApiProfile = VoiceSettings & { auth: "shared" | "env" | "file"; liveModel?: (typeof apiLiveModels)[number] };
export type CloudAuth = { method: "adc" } | { method: "impersonation"; email: string } | { method: "service-account"; path: string };
export type CloudProfile = VoiceSettings & { auth: CloudAuth; project: string; location: CloudLocation };
export type LiveProfile = ApiProfile | CloudProfile;

export function liveModel(profile: LiveProfile) {
	return "project" in profile ? cloudLiveModel : profile.liveModel ?? apiLiveModels[0];
}

export function liveVoice(profile: LiveProfile) {
	return profile.liveVoices?.[liveModel(profile)] ?? profile.voice;
}

export function validVoiceId(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
}

export type Settings = { version: 1; provider: Provider; speed: number; api?: ApiProfile; cloud?: CloudProfile };

export function projectId(value: unknown): string {
	if (typeof value !== "string" || !/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|\d{6,20})$/.test(value)) {
		throw new Error("Enter a valid Google Cloud project ID or project number.");
	}
	return value;
}

export function serviceAccountEmail(value: unknown): string {
	if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]*@[a-z0-9.-]+\.gserviceaccount\.com$/i.test(value)) {
		throw new Error("Enter a service account email ending in .gserviceaccount.com.");
	}
	return value;
}

export function credentialPath(value: unknown): string {
	if (typeof value !== "string" || !isAbsolute(value) || /[\0\r\n]/.test(value)) {
		throw new Error("Enter an absolute path to the service account JSON file.");
	}
	return value;
}

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a settings object.");
	return value as Record<string, unknown>;
}

function option<const T extends readonly string[]>(value: unknown, values: T): T[number] {
	if (typeof value !== "string" || !values.includes(value)) throw new Error("Unsupported settings value.");
	return value as T[number];
}

function voiceSettings(profile: Record<string, unknown>): VoiceSettings {
	const result: VoiceSettings = { model: option(profile.model, models), voice: option(profile.voice, voices) };
	if (profile.liveVoices !== undefined) {
		const saved = object(profile.liveVoices);
		result.liveVoices = {};
		for (const [key, voice] of Object.entries(saved)) {
			const model = option(key, apiLiveModels);
			if (!validVoiceId(voice) || (model === cloudLiveModel && !Object.hasOwn(livePresets, voice))) {
				throw new Error("Unsupported Live voice.");
			}
			result.liveVoices[model] = voice;
		}
	}
	return result;
}

export function parseSettings(value: unknown): Settings {
	const data = object(value);
	const { speed } = data;
	if (data.version !== 1 || typeof speed !== "number" || !Number.isFinite(speed) || speed < 0.75 || speed > 2.5) {
		throw new Error("Unsupported settings version or speed.");
	}
	const provider = option(data.provider, ["api", "cloud"]);
	const settings: Settings = { version: 1, provider, speed };
	if (data.api !== undefined) {
		const api = object(data.api);
		settings.api = { ...voiceSettings(api), auth: option(api.auth, ["shared", "env", "file"]) };
		if (api.liveModel !== undefined) settings.api.liveModel = option(api.liveModel, apiLiveModels);
	}
	if (data.cloud !== undefined) {
		const cloud = object(data.cloud);
		if (cloud.liveModel !== undefined) option(cloud.liveModel, [cloudLiveModel]);
		const auth = object(cloud.auth);
		const method = option(auth.method, ["adc", "impersonation", "service-account"]);
		settings.cloud = {
			...voiceSettings(cloud),
			project: projectId(cloud.project),
			location: option(cloud.location, locations),
			auth: method === "impersonation" ? { method, email: serviceAccountEmail(auth.email) }
				: method === "service-account" ? { method, path: credentialPath(auth.path) } : { method },
		};
	}
	if (!settings[provider]) throw new Error("The selected provider is not configured.");
	return settings;
}

export async function loadSettings(path = configPath): Promise<Settings | undefined> {
	try {
		return parseSettings(JSON.parse(await readFile(path, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return path === configPath ? loadSettings(legacyConfigPath) : undefined;
		}
		throw new Error(`Could not read ${path}. Fix or move the file before setting up Pi Voice Discuss.`);
	}
}

export async function saveSettings(settings: Settings, path = configPath) {
	const data = JSON.stringify(parseSettings(settings), null, 2) + "\n";
	await mkdir(dirname(path), { recursive: true });
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, data, { mode: 0o600, flag: "wx" });
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true }).catch(() => {});
	}
}
