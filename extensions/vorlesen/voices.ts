import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { cloudLiveModel, liveModel, livePresets, liveVoice, validVoiceId, type LiveProfile } from "./settings.ts";
import { readApiKey } from "./speech.ts";

type UI = ExtensionContext["ui"];
type Voice = { id: string; label: string };

export async function loadVoiceLibrary(key: string, request = fetch) {
	const groups = new Map<string, Voice[]>();
	const url = new URL("https://generativelanguage.googleapis.com/v1beta/voices?type=prebuilt&page_size=1000");
	const signal = AbortSignal.timeout(15_000);
	const seen = new Set<string>();
	for (;;) {
		const response = await request(url.toString(), { headers: { "x-goog-api-key": key }, redirect: "error", signal });
		if (!response.ok) throw new Error(`Could not load Gemini voices (HTTP ${response.status}). The standard presets are available offline.`);
		const page = await response.json();
		for (const voice of page.voices ?? []) {
			const { id, language_code, display_name, gender, pitch } = voice;
			if (!validVoiceId(id) || typeof language_code !== "string" || !/^[a-z]{2,3}-(?:[A-Z]{2}|\d{3})$/.test(language_code)) continue;
			const details = [display_name, gender, pitch && `${pitch} pitch`]
				.filter(Boolean).join(" · ").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 100);
			const group = groups.get(language_code) ?? [];
			group.push({ id, label: `${details} · ${id}` });
			groups.set(language_code, group);
		}
		const token = page.next_page_token;
		if (!token) break;
		if (seen.has(token)) throw new Error("Gemini returned a duplicate voice catalog page.");
		seen.add(token);
		url.searchParams.set("page_token", token);
	}
	if (!groups.size) throw new Error("Gemini returned no prebuilt voices.");
	return groups;
}

async function pickVoice(ui: UI, title: string, voices: Voice[], current: string) {
	const options = [...voices].sort((a, b) => Number(b.id === current) - Number(a.id === current)
		|| a.label.localeCompare(b.label, "en", { numeric: true }));
	const choice = await ui.select(title, options.map(v => v.label));
	return options.find(v => v.label === choice)?.id;
}

export async function chooseLiveVoice(ui: UI, profile: LiveProfile) {
	const model = liveModel(profile);
	const current = liveVoice(profile);
	const presets = Object.entries(livePresets).map(([id, style]) => ({ id, label: `${id} · ${style}` }));
	if ("project" in profile || model === cloudLiveModel) return pickVoice(ui, model, presets, current);

	const source = await ui.select(`Discussion voice · ${model} · ${current}`, ["Standard presets", "Browse Gemini voice library"]);
	if (!source) return;
	if (source === "Standard presets") return pickVoice(ui, model, presets, current);
	const groups = await loadVoiceLibrary(await readApiKey(profile.auth));
	const names = new Intl.DisplayNames("en", { type: "language" });
	const preferred = ["de-DE", "en-US", "en-GB"];
	const locales = [...groups.keys()].map(code => ({
		order: preferred.includes(code) ? preferred.indexOf(code) : preferred.length,
		code, label: `${names.of(code)} · ${code} (${groups.get(code)!.length})`,
	})).sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
	const language = await ui.select("Voice accent · you can still speak other languages", locales.map(l => l.label));
	const locale = locales.find(l => l.label === language);
	if (locale) return pickVoice(ui, locale.label, groups.get(locale.code)!, current);
}
