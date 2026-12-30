import type { Setting } from "./menu.ts";
import { chooseLiveVoice } from "./voices.ts";
import { checkDeveloperKey } from "./speech.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	apiLiveModels, cloudLiveModel, credentialPath, liveModel, liveVoice, locations, models, projectId, serviceAccountEmail, voices,
	type ApiProfile, type CloudAuth, type CloudProfile, type Provider, type Settings,
} from "./settings.ts";

type UI = ExtensionContext["ui"];
const apiName = "Gemini Developer API";
const cloudName = "Google Cloud";
const authNames = {
	adc: "Application Default Credentials (ADC)",
	impersonation: "Service account impersonation via ADC",
	"service-account": "Service account JSON file",
};

export function providerLabel(settings: Settings) {
	return settings.provider === "api" ? apiName : `${cloudName}: ${settings.cloud!.project} (${settings.cloud!.location})`;
}

async function select<T extends string>(ui: UI, title: string, choices: readonly T[], current?: T): Promise<T | undefined> {
	const ordered = current === undefined ? [...choices] : [current, ...choices.filter(value => value !== current)];
	return (await ui.select(title, ordered)) as T | undefined;
}

const apiAuthNames = {
	shared: "Shared Gemini key (GEMINI_API_KEY or Pi login)",
	env: "GEMINI_API_KEY only",
	file: "Legacy key file",
};

async function chooseApiAuth(ui: UI, current: ApiProfile["auth"] = "shared") {
	ui.notify("Use /login → Google to save a shared Gemini key. GEMINI_API_KEY takes precedence. An API key alone does not guarantee free usage.", "info");
	const options: ApiProfile["auth"][] = ["shared", "env"];
	if (current === "file") options.push("file");
	const choice = await select(ui, "Developer API key source", options.map(id => apiAuthNames[id]), apiAuthNames[current]);
	return options.find(id => apiAuthNames[id] === choice);
}

async function chooseCloudAuth(ui: UI, current?: CloudAuth): Promise<CloudAuth | undefined> {
	const auth = await select(ui, "Google Cloud authentication", Object.values(authNames), current ? authNames[current.method] : undefined);
	if (auth === authNames.adc) return { method: "adc" };
	if (auth === authNames.impersonation) {
		const email = await ui.input("Target service account email", current?.method === "impersonation" ? current.email : undefined);
		if (email !== undefined) return { method: "impersonation", email: serviceAccountEmail(email.trim() || (current?.method === "impersonation" ? current.email : "")) };
	}
	if (auth === authNames["service-account"]) {
		const path = await ui.input("Absolute path to the service account JSON file", current?.method === "service-account" ? current.path : undefined);
		if (path !== undefined) return { method: "service-account", path: credentialPath(path.trim() || (current?.method === "service-account" ? current.path : "")) };
	}
}

async function chooseCloudProject(ui: UI, current?: CloudProfile) {
	ui.notify("Google Cloud: requests use the selected project's billing, quota, and applicable Cloud terms.", "info");
	const input = await ui.input("Google Cloud project ID or project number", current?.project);
	if (input === undefined) return;
	const project = projectId(input.trim() || current?.project);
	const location = await select(ui, "Google Cloud location (use a location approved for your project)", locations, current?.location);
	if (location) return { project, location };
}

async function configure(ui: UI, settings?: Settings): Promise<Settings | undefined> {
	const choice = await select(ui, "Choose where to send discussion context, microphone audio and read-aloud text", [apiName, cloudName]);
	if (!choice) return;
	const provider: Provider = choice === apiName ? "api" : "cloud";
	if (settings?.[provider]) return { ...settings, provider };
	const draft: Settings = { ...(settings ?? { version: 1, speed: 1 }), provider };
	if (provider === "cloud") {
		const project = await chooseCloudProject(ui);
		if (!project) return;
		const auth = await chooseCloudAuth(ui);
		if (!auth) return;
		draft.cloud = { ...project, auth, model: models[0], voice: voices[0] };
	} else {
		const auth = await chooseApiAuth(ui);
		if (!auth) return;
		draft.api = { auth, model: models[0], voice: voices[0] };
	}
	return draft;
}

interface PaneActions {
	load(): Settings | undefined;
	save(settings: Settings): Promise<void>;
	enabled(): boolean;
	toggle(): Promise<void>;
	preview(settings: Settings): void;
}

function settingsRows(settings: Settings, enabled: boolean): Setting[] {
	const profile = settings[settings.provider]!;
	const cloud = settings.provider === "cloud";
	const connection = "Provider & authentication";
	const live = "Voice discussion";
	const tts = "Read aloud";
	return [
		{ group: connection, id: "provider", label: "Switch provider", state: cloud ? cloudName : apiName,
			description: `Switch to ${cloud ? apiName : cloudName}` },
		{ group: connection, id: "auth", label: "Authentication", state: cloud
			? authNames[settings.cloud!.auth.method] : settings.api!.auth === "shared" ? "Shared Gemini key" : apiAuthNames[settings.api!.auth],
			description: cloud ? "Choose how to authenticate with Google Cloud." : "Use GEMINI_API_KEY or a saved key from /login → Google." },
		cloud
			? { group: connection, id: "project", label: "Project & location", state: `${settings.cloud!.project} (${settings.cloud!.location})`,
				description: "Choose the billing project and Google Cloud location." }
			: { group: connection, id: "validate", label: "Check Gemini API key", description: "Check model access without sending audio" },
		{ group: live, id: "live", label: "Discussion model", state: liveModel(profile), description: cloud ? "Google Cloud uses Gemini 3.8 Live." : "Choose a Gemini Live model for /discuss." },
		{ group: live, id: "liveVoice", label: "Discussion voice", state: liveVoice(profile), description: liveModel(profile) === cloudLiveModel
			? "Choose from 30 standard voices. Saved per Live model." : "Choose a preset or browse voices by accent. Saved per Live model." },
		{ group: tts, id: "toggle", label: "Read replies aloud", state: enabled ? "On" : "Off", description: "Turn automatic reading on or off for this session." },
		{ group: tts, id: "model", label: "Read-aloud model", state: profile.model, description: "Choose the text-to-speech model for Pi replies." },
		{ group: tts, id: "voice", label: "Read-aloud voice", state: profile.voice, description: "Choose a voice for Pi replies, independent of discussions." },
		{ group: tts, id: "speed", label: "Speed", state: `${settings.speed}×`, description: "Set read-aloud playback speed from 0.75× to 2.5×." },
		{ group: tts, id: "preview", label: "Preview voice", description: "Play a fixed read-aloud sample. Uses provider quota." },
	];
}

async function pickRow(ui: UI, rows: Setting[], tui: boolean, focus?: string) {
	const title = "Pi Voice Discuss settings";
	if (tui) {
		const { pickSetting } = await import("./menu.ts");
		return pickSetting(ui, title, rows, focus);
	}
	const options = rows.map(row => `${row.group} · ${row.label}${row.state ? ": " + row.state : ""}`);
	const choice = await ui.select(title, [...options, "Close"]);
	return choice ? rows[options.indexOf(choice)]?.id : undefined;
}

export async function showSettings(ui: UI, actions: PaneActions, tui = false) {
	if (!actions.load()) {
		const initial = await configure(ui);
		if (!initial) return;
		await actions.save(initial);
	}
	let focus: string | undefined;
	for (;;) {
		const settings = actions.load()!;
		const profile = settings[settings.provider]!;
		const choice = await pickRow(ui, settingsRows(settings, actions.enabled()), tui, focus);
		if (!choice) return;
		focus = choice;
		try {
			if (choice === "toggle") {
				await actions.toggle();
				return;
			}
			if (choice === "validate" && settings.provider === "api") {
				await checkDeveloperKey(settings.api!.auth);
				ui.notify("Gemini model catalog is accessible. No audio or chat context was sent.", "info");
				continue;
			}
			if (choice === "preview") {
				if (await ui.confirm("Play voice sample?", `Sends a fixed sample to ${providerLabel(settings)}. This uses quota and may incur charges.`)) {
					actions.preview(settings);
					return;
				}
				continue;
			}
			let next: Settings | undefined;
			if (choice === "provider") next = await configure(ui, settings);
			if (choice === "live") {
				if (settings.provider === "cloud") {
					ui.notify(`Google Cloud uses ${liveModel(profile)}. For other Live models, choose Gemini Developer API.`, "info");
					continue;
				}
				const value = await select(ui, "Gemini Live discussion model", apiLiveModels, liveModel(settings.api!));
				if (value) next = { ...settings, api: { ...settings.api!, liveModel: value } };
			}
			if (choice === "liveVoice") {
				const value = await chooseLiveVoice(ui, profile);
				if (value) {
					const liveVoices = { ...profile.liveVoices, [liveModel(profile)]: value };
					next = { ...settings, [settings.provider]: { ...profile, liveVoices } };
				}
			}
			if (choice === "model") {
				const model = await select(ui, "Gemini TTS model", models, profile.model);
				if (model) next = { ...settings, [settings.provider]: { ...profile, model } };
			}
			if (choice === "voice") {
				const voice = await select(ui, "Read-aloud voice", voices, profile.voice);
				if (!voice || voice === profile.voice) continue;
				// Legacy profiles share a voice. Keep their Live defaults independent of TTS edits.
				const modelsToKeep = "project" in profile ? [cloudLiveModel] : apiLiveModels;
				const liveVoices = { ...Object.fromEntries(modelsToKeep.map(model => [model, profile.voice])), ...profile.liveVoices };
				next = { ...settings, [settings.provider]: { ...profile, voice, liveVoices } };
			}
			if (choice === "speed") {
				const input = await ui.input("Playback speed (0.75 to 2.5)", String(settings.speed));
				if (input === undefined || !input.trim()) continue;
				const value = Number(input.trim().replace(",", "."));
				if (!Number.isFinite(value) || value < 0.75 || value > 2.5) throw new Error("Playback speed must be from 0.75 to 2.5.");
				next = { ...settings, speed: value };
			}
			if (choice === "auth") {
				if (settings.provider === "cloud") {
					const value = await chooseCloudAuth(ui, settings.cloud!.auth);
					if (value) next = { ...settings, cloud: { ...settings.cloud!, auth: value } };
				} else {
					const value = await chooseApiAuth(ui, settings.api!.auth);
					if (value) next = { ...settings, api: { ...settings.api!, auth: value } };
				}
			}
			if (choice === "project") {
				const value = await chooseCloudProject(ui, settings.cloud);
				if (value) next = { ...settings, cloud: { ...settings.cloud!, ...value } };
			}
			if (next) await actions.save(next);
		} catch (error) {
			ui.notify(error instanceof Error ? error.message : "Could not update Pi Voice Discuss settings.", "warning");
		}
	}
}
