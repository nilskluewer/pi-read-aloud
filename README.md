# Pi Read Aloud

Read finished replies from the [Pi coding agent](https://pi.dev) aloud on Windows. The extension uses Gemini text-to-speech and keeps the original German command, `/vorlesen`, alongside `/read-aloud`.

## Install

Requires Windows with Windows PowerShell, Pi with the `agent_settled` event (tested on Pi 1.10.0), and a Gemini API key with access to `gemini-3.8-flash-lite-tts`.

Install from GitHub:

```sh
pi install git:github.com/nilskluewer/pi-read-aloud
```

Once the first npm release is available, the registry install is `pi install npm:@nilskluewer/pi-read-aloud`. Use one source, not both.

Set `GEMINI_API_KEY` in Pi's environment, or put the key alone in `vorlesen.key` in your Pi agent directory (default: `~/.pi/agent`). Keep the key outside the repository. If you already have the standalone extension in your Pi extensions directory, move it outside that directory before installing so only one copy loads.

## Use

| Command | Effect |
| --- | --- |
| `/read-aloud` or `/vorlesen` | Toggle spoken replies for this session; off by default. |
| `/read-aloud 1.25` | Play subsequent replies at 1.25× speed (0.75×–2.5×). |
| `/vorlesen tempo` | Show the current speed. |

While enabled, the extension sends cleaned, truncated reply text to Google's Gemini API. It skips fenced code and removes link URLs. Don't enable it for replies you don't want sent to Google. Playback is local, with best-effort Spotify pause and resume. Starting another turn or switching speech off stops the current playback.

## Development

`npm test` exercises text cleanup and uses mocked Gemini responses. With Pi installed, `npm run smoke` packs and installs the extension into an isolated directory and verifies that both commands load without a model or API key. Real speech and audio playback require Windows and a Gemini key.
