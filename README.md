# Pi Read Aloud

[![npm version](https://img.shields.io/npm/v/@nilskluewer/pi-read-aloud?style=for-the-badge)](https://www.npmjs.com/package/@nilskluewer/pi-read-aloud)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)

Read finished replies from the [Pi coding agent](https://pi.dev) aloud on Windows and macOS using Gemini text-to-speech (TTS). Supports both the Gemini Developer API and Google Cloud (Vertex AI / Gemini platform) in one package, and keeps the original German command `/vorlesen` alongside `/read-aloud`.

## Install

Requires Windows (with Windows PowerShell) or macOS (built-in `afplay`), Pi with the `agent_settled` event (tested on Pi 1.10.0+), and access to `gemini-3.8-flash-lite-tts` or `gemini-3.8-flash-tts` on either provider.

Install from npm:

```sh
pi install npm:@nilskluewer/pi-read-aloud
```

Or install from GitHub:

```sh
pi install git:github.com/nilskluewer/pi-read-aloud
```

Use one source, not both.

If you already have the standalone `vorlesen` extension in your Pi extensions directory, move it outside that directory before installing so only one copy loads.

## Providers and authentication

On first use, `/read-aloud` (or `/vorlesen`) opens a setup wizard and saves your choices to `pi-read-aloud.json` in your Pi agent directory (default: `~/.pi/agent`). It stores credential references only, never API keys or private key contents.

- **Gemini Developer API:** Use `GEMINI_API_KEY` from Pi's environment or put the key alone in `~/.pi/agent/vorlesen.key`. Free quota depends on the model and project tier; an API key alone does not guarantee free usage. Requests set `store: false`.
- **Google Cloud (Vertex AI / Gemini platform):** Choose a project ID or project number, location (`eu`, `us`, or `global`), and one authentication method:
  - Application Default Credentials (`adc`), for example after `gcloud auth application-default login`
  - Service account impersonation via ADC (target `.gserviceaccount.com` email)
  - Explicit service account JSON key file (absolute path)
  Requests use the selected project's billing, quota, and applicable Google Cloud terms.

You can switch between providers in the settings pane without losing the other provider's saved profile. If authentication fails or quota is exhausted, the extension reports the error and never falls back to the other provider.

## Use

| Command | Effect |
| --- | --- |
| `/read-aloud` or `/vorlesen` | Open setup (first run) or the settings pane (provider, model, voice, speed, auth, Cloud project/location, fixed-sample preview, toggle). |
| `/read-aloud toggle` or `/vorlesen toggle` | Turn spoken replies on or off for the current session without opening the pane. |
| `/read-aloud 1.25` | Update playback speed (0.75×–2.5×). |
| `/vorlesen tempo` | Show the current playback speed. |

Supported models are `gemini-3.8-flash-lite-tts` and `gemini-3.8-flash-tts`, with voices `Sulafat`, `Kore`, `Charon`, `Aoede`, `Puck`, and `Zephyr`.

Speech starts off in every new session and turns off automatically if you change the active provider or profile. While enabled, the extension sends cleaned, truncated reply text (fenced code removed, link URLs stripped, API key scrubbed if present) to your selected provider. Don't enable it for replies you don't want sent to Google. Playback is local on Windows (PowerShell) and macOS (`afplay`) with best-effort Spotify pause and resume. Starting another turn or turning speech off stops current playback.

## Development

`npm test` exercises Markdown cleanup, mocked Gemini Developer API and Google Cloud requests (including no-fallback guarantees), settings validation and persistence, the settings pane flow, and macOS/platform playback logic. With Pi installed, `npm run smoke` packs and installs the extension (with `google-auth-library`) into an isolated directory and verifies that both commands load without a model or credentials. Real speech and audio playback require Windows or macOS and valid provider credentials.
