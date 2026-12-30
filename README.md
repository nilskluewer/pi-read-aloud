# Pi Voice Discuss

[![npm version](https://img.shields.io/npm/v/@nilskluewer/pi-voice-discuss?style=for-the-badge)](https://www.npmjs.com/package/@nilskluewer/pi-voice-discuss)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)

Talk through a [Pi](https://pi.dev) reply with Gemini Live. Run `/discuss` to hear a short summary, ask questions and decide what to change. **End & send** puts the conversation transcript into your current Pi session as a user message. **Discard** leaves it out.

Pi Voice Discuss was previously **Pi Read Aloud**. It still reads replies aloud, now sentence by sentence while Pi is writing.

## Install

```sh
pi install npm:@nilskluewer/pi-voice-discuss
```

**Upgrading from Pi Read Aloud?** First run `pi remove npm:@nilskluewer/pi-read-aloud` if you installed the old npm package. If you installed from GitHub, update that checkout instead of installing a second copy. Move any standalone `vorlesen` extension out of Pi's extensions directory. Your existing `~/.pi/agent/pi-read-aloud.json` and `vorlesen.key` still work.

Requires Node.js 22.19+ and Pi with `agent_settled` support. On Windows, discussions use a browser with microphone access on `127.0.0.1`. On macOS, the native Pi overlay compiles a Swift audio helper on first use (requires Apple Command Line Tools). Use `/discuss-browser` to skip the helper.

## Start a discussion

1. Run `/discuss-settings` and choose a provider, credentials and voice. To change providers, select **Switch provider** at the top. The **Voice discussion** and **Read aloud** sections have independent model and voice settings. You don't need to turn on read-aloud to discuss a reply.
2. Run `/discuss` or `/besprechen`, or press **Ctrl+Shift+V**. If the browser opens, press **Start** and allow microphone access.
3. Talk through the reply. In the macOS overlay, **M** or **Space** mutes the mic, **H** toggles headphone mode when supported, and **↑/↓** scrolls the transcript.
4. Press **Enter** or **End & send** to send the `user:` and `assistant:` turns to Pi under `[Voice discussion]`. Pi queues the message if it's busy. Use **Esc** or **Discard** to close without sending. No transcript is sent if there's no transcribed user speech.

## Providers and models

| Provider | Gemini Live discussion models | Credentials |
| --- | --- | --- |
| [Gemini Developer API](https://ai.google.dev/gemini-api/docs/live-api/get-started-websocket) | `gemini-live-1` (default), `gemini-4-live`, `gemini-3.8-live` | Run `/login` → **Google**, then select **Shared Gemini key** in `/discuss-settings`. No Cloud project setup in Pi is needed. |
| [Google Cloud (Vertex AI)](https://docs.cloud.google.com/gemini/platform/models/gemini/3-8-live) | `gemini-3.8-live` | Choose a project ID or number, a location (`eu`, `us`, `global`) and a Cloud authentication method. |

**Discussion voice:** Each provider remembers a separate voice for each Live model. Until you pick one, your existing voice is preserved. All models offer 30 standard presets. On `gemini-live-1` and `gemini-4-live`, choose **Browse Gemini voice library** to load the extended catalog by accent, including German and English. This requests voice metadata only. **Preview voice** uses the read-aloud voice, not the Live voice.

**Shared Gemini key:** `GEMINI_API_KEY` takes precedence, followed by an existing Web Search `gemini.key` entry and then Pi’s `google.key` in `~/.pi/agent/auth.json`. Use a literal API key or supply it via the environment; command references are not executed. **Check Gemini API key** tests model catalog access without sending audio or chat. Existing environment-only and legacy file profiles stay pinned until you change Authentication. Keep `auth.json` private.

For Google Cloud, choose Application Default Credentials (for example, `gcloud auth application-default login`), service account impersonation via ADC, or an absolute path to a service account JSON key file. The `eu` and `us` options use their respective multi-region endpoints.

Settings are saved to `~/.pi/agent/pi-voice-discuss.json`. Pi reads the legacy `pi-read-aloud.json` if the new file is absent. Both store credential references, not key contents. Each provider keeps its own profile. The extension never switches providers automatically on authentication, quota or model errors. Availability and charges depend on your project and tier. The running estimate uses uncached list prices, not your actual bill.

### What gets shared

A discussion sends microphone audio and recent session context to the selected provider. Context includes the latest reply (up to 12,000 characters), recent user and assistant turns, summaries and short tool hints such as file names or command snippets (up to 24,000 characters in total). Raw tool results are excluded. Secret filtering is best effort. Both the overlay and browser use a snapshot of the last completed reply and its history. If Pi is still working, the unfinished turn and any later replies stay out of the discussion. Start a new discussion to include a newer reply. Discussions stop after 10 minutes. A disconnect or timeout never sends the transcript automatically. Discarding does not undo data already sent to Google.

## Streaming read-aloud

| Command | Effect |
| --- | --- |
| `/read-aloud` or `/vorlesen` | Open the same settings as `/discuss-settings`, including a voice preview. |
| `/read-aloud toggle` or `/vorlesen toggle` | Toggle speech for this session. Enabling it while idle also reads the last finished reply. |
| `/read-aloud 1.25` | Set playback speed (0.75×–2.5×). |
| `/vorlesen tempo` | Show the current speed. |

Both providers support `gemini-3.8-flash-lite-tts` and `gemini-3.8-flash-tts`. Voices: Sulafat, Kore, Charon, Aoede, Puck and Zephyr. Playback uses Windows PowerShell or macOS `afplay`, with best-effort Spotify pause and resume.

Speech starts off in every session. When enabled, it sends cleaned reply chunks to the selected provider as Pi writes, omitting fenced code and link URLs. Developer API TTS requests set `store: false`. Starting another turn stops playback. Changing the active profile turns speech off. Read-aloud stays quiet during a discussion.

## Development

Run `npm ci --omit=peer` and `npm test`. With Pi installed globally, `npm run smoke` packs and installs the extension in a temporary directory and checks all six commands over Pi RPC. Tests use mock providers and local WebSockets. A real voice session requires microphone access and provider credentials.
