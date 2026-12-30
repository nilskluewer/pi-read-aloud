import { checkDeveloperKey } from "./speech.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	apiLiveModels, credentialPath, liveModel, locations, models, projectId, serviceAccountEmail, voices,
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

export async function showSettings(ui: UI, actions: PaneActions) {
	if (!actions.load()) {
		const initial = await configure(ui);
		if (!initial) return;
		await actions.save(initial);
	}
	for (;;) {
		const settings = actions.load()!;
		const profile = settings[settings.provider]!;
		const provider = settings.provider === "cloud"
			? `Switch provider: ${cloudName} → ${apiName}`
			: `Switch provider: ${apiName} → ${cloudName}`;
		const auth = `Authentication: ${settings.provider === "cloud" ? authNames[settings.cloud!.auth.method]
			: apiAuthNames[settings.api!.auth]}`;
		const live = `Discussion model: ${liveModel(profile)}`;
		const model = `Read-aloud model: ${profile.model}`;
		const voice = `Voice: ${profile.voice}`;
		const speed = `Speed: ${settings.speed}×`;
		const toggle = actions.enabled() ? "Turn read-aloud off" : "Turn read-aloud on for this session";
		const project = "Change Google Cloud project or location";
		const validate = "Check Gemini API key";
		const preview = "Play a fixed voice sample";
		const choices = [provider, live, voice, auth, toggle, model, speed];
		choices.push(settings.provider === "cloud" ? project : validate);
		choices.push(preview, "Close");
		const choice = await ui.select(`Pi Voice Discuss settings · ${providerLabel(settings)}`, choices);
		if (!choice || choice === "Close") return;
		try {
			if (choice === toggle) {
				await actions.toggle();
				return;
			}
			if (choice === validate && settings.provider === "api") {
				await checkDeveloperKey(settings.api!.auth);
				ui.notify("Gemini model catalog is accessible. No audio or chat context was sent.", "info");
				continue;
			}
			if (choice === preview) {
				if (await ui.confirm("Play voice sample?", `Sends a fixed sample to ${providerLabel(settings)}. This uses quota and may incur charges.`)) {
					actions.preview(settings);
					return;
				}
				continue;
			}
			let next: Settings | undefined;
			if (choice === provider) next = await configure(ui, settings);
			if (choice === live) {
				if (settings.provider === "cloud") {
					ui.notify(`Google Cloud uses ${liveModel(profile)}. For other Live models, choose Gemini Developer API.`, "info");
					continue;
				}
				const value = await select(ui, "Gemini Live discussion model", apiLiveModels, liveModel(settings.api!));
				if (value) next = { ...settings, api: { ...settings.api!, liveModel: value } };
			}
			if (choice === model || choice === voice) {
				const edited = { model: profile.model, voice: profile.voice };
				if (choice === model) {
					const value = await select(ui, "Gemini TTS model", models, edited.model);
					if (!value) continue;
					edited.model = value;
				} else {
					const value = await select(ui, "Gemini voice", voices, edited.voice);
					if (!value) continue;
					edited.voice = value;
				}
				next = settings.provider === "cloud" ? { ...settings, cloud: { ...settings.cloud!, ...edited } }
					: { ...settings, api: { ...settings.api!, ...edited } };
			}
			if (choice === speed) {
				const input = await ui.input("Playback speed (0.75 to 2.5)", String(settings.speed));
				if (input === undefined || !input.trim()) continue;
				const value = Number(input.trim().replace(",", "."));
				if (!Number.isFinite(value) || value < 0.75 || value > 2.5) throw new Error("Playback speed must be from 0.75 to 2.5.");
				next = { ...settings, speed: value };
			}
			if (choice === auth) {
				if (settings.provider === "cloud") {
					const value = await chooseCloudAuth(ui, settings.cloud!.auth);
					if (value) next = { ...settings, cloud: { ...settings.cloud!, auth: value } };
				} else {
					const value = await chooseApiAuth(ui, settings.api!.auth);
					if (value) next = { ...settings, api: { ...settings.api!, auth: value } };
				}
			}
			if (choice === project) {
				const value = await chooseCloudProject(ui, settings.cloud);
				if (value) next = { ...settings, cloud: { ...settings.cloud!, ...value } };
			}
			if (next) await actions.save(next);
		} catch (error) {
			ui.notify(error instanceof Error ? error.message : "Could not update Pi Voice Discuss settings.", "warning");
		}
	}
}
