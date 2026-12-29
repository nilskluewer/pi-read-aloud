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
| `/read-aloud toggle` or `/vorlesen toggle` | Turn spoken replies on or off for the current session without opening the pane. Turning it on while Pi is idle also reads the last finished reply aloud. |
| `/read-aloud 1.25` | Update playback speed (0.75×–2.5×). |
| `/vorlesen tempo` | Show the current playback speed. |
| `/discuss` or `/besprechen` (`Ctrl+Shift+V`) | Talk about the last reply by voice in a native Pi overlay on macOS (or browser on Windows / `/discuss browser`) and send the verbatim transcript to Pi when you end (Google Cloud provider only). |

Supported models are `gemini-3.8-flash-lite-tts` and `gemini-3.8-flash-tts`, with voices `Sulafat`, `Kore`, `Charon`, `Aoede`, `Puck`, and `Zephyr`.

Speech starts off in every new session and turns off automatically if you change the active provider or profile. While enabled, the extension streams cleaned, truncated reply chunks (fenced code removed, link URLs stripped, API key scrubbed if present) to your selected provider as Pi generates sentences, and reads the last finished reply immediately if turned on while idle. Intermediate text before tool calls is discarded. Don't enable it for replies you don't want sent to Google. Playback is local on Windows (PowerShell) and macOS (`afplay`) with best-effort Spotify pause and resume across the full reply. Starting another turn or turning speech off stops current playback.

## Discuss a reply by voice

`/discuss` (or `Ctrl+Shift+V`) opens a centered Pi TUI overlay on macOS using a native CoreAudio (`AVAudioEngine`) helper — no browser tab needed. On Windows (or with `/discuss browser`), it opens a local browser page on `127.0.0.1`.

Gemini Live (`gemini-3.8-live`) sums up the last reply and discusses open decisions with you by voice. When you press **Enter** (or **End & send** in the browser) after speaking, the full verbatim transcript (`user:` / `assistant:` turns, unchanged) is sent to Pi as a user message prefixed with `[Voice discussion]`. Press **Esc** (or **Discard**) to close without sending. In the TUI overlay, press **`m`** (or `Space`) to mute/unmute, **`h`** to toggle Headphones mode (disables hardware VoiceProcessingIO AEC for cleaner headphone playback), and **`↑`/`↓`** to scroll. While a discussion is open, read-aloud stays quiet.

Discussions use the project, location, voice and authentication of the Google Cloud profile. `eu` keeps requests on the EU multi-region endpoint. While a discussion runs, microphone audio and recent conversation context (the latest reply up to 12,000 characters plus prior user/assistant turns and edited file names up to 24,000 characters total, excluding raw tool outputs) go to Google Cloud. The session closes at the latest after 10 minutes and shows a running cost estimate based on list prices.

## Development

`npm test` exercises Markdown cleanup, mocked Gemini Developer API and Google Cloud requests (including no-fallback guarantees), settings validation and persistence, the settings pane flow, and macOS/platform playback logic. With Pi installed, `npm run smoke` packs and installs the extension (with `google-auth-library`) into an isolated directory and verifies that both commands load without a model or credentials. Real speech and audio playback require Windows or macOS and valid provider credentials.
