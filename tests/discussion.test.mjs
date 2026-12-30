import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { encodeFrame, FrameDecoder, InFrame, OutFrame, parseReadyPayload, pcmRmsLevel } from "../extensions/vorlesen/audio-macos.ts";
import { formatTranscript, startDiscussion } from "../extensions/vorlesen/discussion.ts";
import { parseSettings } from "../extensions/vorlesen/settings.ts";
import { loadVoiceLibrary } from "../extensions/vorlesen/voices.ts";
import vorlesen from "../extensions/vorlesen/index.ts";
import { buildDiscussionContext, connectLive, liveEndpoint, liveSetup, middleTruncate, redactSecrets, usageCost, wrapMaterial } from "../extensions/vorlesen/live.ts";
import { runOverlayDiscussion, waveMeter, wrapPlain } from "../extensions/vorlesen/overlay.ts";

const profile = { model: "gemini-3.8-flash-lite-tts", voice: "Kore", project: "example-project", location: "eu", auth: { method: "adc" } };
const apiProfile = { model: "gemini-3.8-flash-lite-tts", voice: "Kore", auth: "env" };
const spoken = { serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.from("pcm").toString("base64") } }] } } };
const heard = (text) => ({ serverContent: { inputTranscription: { text } } });
const said = (text) => ({ serverContent: { outputTranscription: { text } } });

async function liveHarness(t, selected = profile) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  t.after(() => { for (const client of server.clients) client.terminate(); server.close(); });
  const received = [];
  const events = [];
  const connected = once(server, "connection");
  const handlers = Object.fromEntries(["ready", "audio", "turnComplete", "interrupted", "transcript", "cost", "closed"]
    .map((name) => [name, (...args) => events.push([name, ...args])]));
  const live = await connectLive(selected, "The reply with fake-key", handlers, {
    getToken: async () => { assert.equal(selected, profile); return "fake-token"; },
    getKey: async (auth) => { assert.equal(auth, selected.auth); return "fake-key"; },
    endpoint: `ws://127.0.0.1:${server.address().port}`,
  });
  const [socket, request] = await connected;
  socket.on("message", (data) => received.push(JSON.parse(data)));
  const push = (message) => socket.send(JSON.stringify(message));
  return { live, received, events, request, push, socket };
}

test("live setup uses the EU profile, keeps the reply in the system instruction, caps the context and declares no tools", () => {
  const { setup } = liveSetup(profile, "START_ " + "word ".repeat(4_000) + "_END");
  assert.equal(setup.model, "projects/example-project/locations/eu/publishers/google/models/gemini-3.8-live");
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
  assert.match(setup.systemInstruction.parts[0].text, /START_[\s\S]*\[… \d+ chars omitted …\][\s\S]*_END\n<\/agent_reply>$/);
  assert.equal(setup.contextWindowCompression.triggerTokens, "16000");
  assert.equal("tools" in setup, false);
});

test("Live voice selection is isolated by model, provider and read-aloud profile", () => {
  const raw = { version: 1, speed: 1, provider: "api", api: { ...apiProfile, liveVoices: {
    "gemini-live-1": "de-de-advisor-1", "gemini-4-live": "Puck", "gemini-3.8-live": "Achernar",
  } }, cloud: { ...profile, liveVoices: { "gemini-3.8-live": "Charon" } } };
  const { api, cloud } = parseSettings(raw);
  const voice = p => liveSetup(p, "Hi").setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName;
  assert.equal(voice(api), "de-de-advisor-1");
  assert.equal(voice({ ...api, liveModel: "gemini-4-live" }), "Puck");
  assert.equal(voice({ ...api, liveModel: "gemini-3.8-live" }), "Achernar");
  assert.equal(voice(cloud), "Charon");
  assert.equal(api.voice, "Kore");
  raw.api.liveVoices["gemini-3.8-live"] = "de-de-advisor-1";
  assert.throws(() => parseSettings(raw), /Unsupported Live voice/);
});

test("the Developer voice library follows pages and groups only valid IDs by locale", async () => {
  const groups = await loadVoiceLibrary("test-key", async (url, options) => {
    assert.equal(options.headers["x-goog-api-key"], "test-key");
    assert.equal(options.redirect, "error");
    assert(!url.includes("test-key"));
    assert.equal(new URL(url).searchParams.get("type"), "prebuilt");
    return Response.json(new URL(url).searchParams.get("page_token") === "next" ? {
      voices: [{ id: "de-de-advisor-2", language_code: "de-DE", display_name: "Advisor 2" }],
    } : {
      voices: [
        { id: "de-de-advisor-1", language_code: "de-DE", display_name: "Advisor 1", gender: "female", pitch: "low" },
        { id: "bad\nname", language_code: "en-US" },
        { id: "es-419-test", language_code: "es-419", display_name: "Test" },
      ], next_page_token: "next",
    });
  });
  assert.equal(groups.size, 2);
  assert.equal(groups.get("es-419")[0].id, "es-419-test");
  assert.deepEqual(groups.get("de-DE").map(v => v.id), ["de-de-advisor-1", "de-de-advisor-2"]);
  assert.match(groups.get("de-DE")[0].label, /Advisor 1 · female · low pitch/);
  await assert.rejects(loadVoiceLibrary("test-key", async () => new Response(null, { status: 403 })), /HTTP 403/);
});

test("Developer Live uses an API key only on the upstream handshake and sends realtime text and PCM", async (t) => {
  assert.equal(liveEndpoint(apiProfile), "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent");
  assert.match(liveEndpoint(profile), /^wss:\/\/aiplatform\.eu\.rep\.googleapis\.com\//);
  assert.equal(liveSetup(apiProfile, "Hi").setup.model, "models/gemini-live-1");
  const h = await liveHarness(t, { ...apiProfile, auth: "file", liveModel: "gemini-4-live" });
  assert.equal(h.request.headers["x-goog-api-key"], "fake-key");
  assert.equal(h.request.headers.authorization, undefined);
  assert.equal(h.request.headers["x-goog-user-project"], undefined);
  assert.equal(h.request.url, "/");
  await t.waitFor(() => assert.equal(h.received.length, 1));
  assert.equal(h.received[0].setup.model, "models/gemini-4-live");
  assert.deepEqual(h.received[0].setup.inputAudioTranscription, {});
  assert.deepEqual(h.received[0].setup.outputAudioTranscription, {});
  h.push({ setupComplete: {} });
  await t.waitFor(() => assert.equal(h.received.length, 2));
  assert.equal(h.received[1].realtimeInput.text, "Start the discussion.");
  h.live.sendAudio(Buffer.from("pcm"));
  await t.waitFor(() => assert.equal(h.received.length, 3));
  assert.equal(h.received[2].realtimeInput.audio.mimeType, "audio/pcm;rate=16000");
  assert(!JSON.stringify(h.received).includes("fake-key"));
  h.socket.close(1008, "invalid fake-key");
  await t.waitFor(() => assert(h.events.some(([name]) => name === "closed")));
  assert(!JSON.stringify(h.events).includes("fake-key"));
});

test("Developer Live 1 reports setup errors once without exposing the API key", async (t) => {
  const h = await liveHarness(t, apiProfile);
  await t.waitFor(() => assert.equal(h.received[0]?.setup.model, "models/gemini-live-1"));
  const closed = once(h.socket, "close");
  h.push({ error: { message: "Invalid fake-key" } });
  await closed;
  assert.deepEqual(h.events, [["closed", "Gemini Live: Invalid [key removed]"]]);
});

test("missing Developer API credentials never fall back to Cloud", async () => {
  await assert.rejects(connectLive(apiProfile, "Hi", {}, {
    getKey: async () => { throw new Error("Missing API key"); },
    getToken: async () => assert.fail("unexpected Cloud authentication"),
  }), /Missing API key/);
});

test("redactSecrets and middleTruncate scrub credentials and keep head plus tail", () => {
  const scrubbed = redactSecrets("token=glpat-abcdef1234567890 Bearer secret12345 data:image/png;base64," + "A".repeat(60));
  assert(!scrubbed.includes("glpat-"));
  assert(!scrubbed.includes("secret12345"));
  assert(scrubbed.includes("[REDACTED_TOKEN]"));
  assert(scrubbed.includes("[REDACTED_CREDENTIAL]"));
  assert(scrubbed.includes("[DATA_URI_OMITTED]"));

  const cut = middleTruncate("HEADER_" + "m".repeat(500) + "_FOOTER", 120);
  assert(cut.startsWith("HEADER_"));
  assert(cut.endsWith("_FOOTER"));
  assert.match(cut, /\[… \d+ chars omitted …\]/);
});

test("buildDiscussionContext packs prior turns, compaction summary, tool hints and failure flags while excluding tool results", () => {
  const branch = [
    { type: "message", message: { role: "user", content: "Very old message before compaction." } },
    { type: "compaction", summary: "Earlier we set up the local package." },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "Add a native overlay with api_key=supersecret99." }] } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Building the overlay." },
          { id: "tc1", type: "toolCall", name: "write", arguments: { path: "extensions/vorlesen/overlay.ts", content: "HUGE FILE" } },
          { id: "tc2", type: "toolCall", name: "bash", arguments: { command: "npm test" } },
          { id: "tc3", type: "toolCall", name: "codemode", arguments: { code: "await tools.read({}); await tools.read({}); await tools.bash({});" } },
        ],
      },
    },
    { type: "message", message: { role: "toolResult", toolCallId: "tc2", isError: true, content: [{ type: "text", text: "RAW TOOL WALL OF TEXT" }] } },
    { type: "message", message: { role: "user", content: "Switch the shortcut to Ctrl+Shift+V." } },
    { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Switched to Ctrl+Shift+V." }] } },
  ];
  const ctx = buildDiscussionContext(branch);
  assert.equal(ctx.latest, "Switched to Ctrl+Shift+V.");
  assert(ctx.history.includes("summary: Earlier we set up the local package."));
  assert(ctx.history.includes("user: Add a native overlay with [REDACTED_CREDENTIAL]"));
  assert(!ctx.history.includes("supersecret99"), "credentials must be redacted");
  assert(ctx.history.includes('write vorlesen/overlay.ts'));
  assert(ctx.history.includes('bash "npm test" · failed'));
  assert(ctx.history.includes('codemode (read ×2, bash)'));
  assert.equal(ctx.turnCount, 5);
  assert(ctx.chars > ctx.latest.length);
  assert(ctx.history.includes("user: Switch the shortcut to Ctrl+Shift+V."));
  assert(!ctx.history.includes("Very old message before compaction."), "entries before compaction must be skipped");
  assert(!ctx.history.includes("RAW TOOL WALL OF TEXT"), "raw tool results must be excluded");
  assert(!ctx.history.includes("HUGE FILE"), "tool argument file bodies must be excluded");

  const wrapped = wrapMaterial(ctx);
  assert(wrapped.includes("<conversation_history>\n"));
  assert(wrapped.includes("</conversation_history>\n\n<agent_reply>\nSwitched to Ctrl+Shift+V.\n</agent_reply>"));

  // Budget drops oldest turns first while keeping newest turns and latest reply.
  const tight = buildDiscussionContext([
    { type: "message", message: { role: "user", content: "Oldest turn: " + "word ".repeat(60) } },
    { type: "message", message: { role: "user", content: "Recent question about speakers." } },
    { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Latest reply." }] } },
  ], 180);
  assert.equal(tight.latest, "Latest reply.");
  assert(tight.history.includes("Recent question about speakers."));
  assert(!tight.history.includes("Oldest turn"));
});

test("usageCost prices audio, text and thinking separately", () => {
  const usd = usageCost({
    promptTokensDetails: [{ modality: "AUDIO", tokenCount: 1000 }, { modality: "TEXT", tokenCount: 1000 }],
    candidatesTokensDetails: [{ modality: "AUDIO", tokenCount: 1000 }],
    thoughtsTokenCount: 1000,
  });
  assert.equal(usd.toFixed(6), ((3000 + 750 + 12000 + 4500) / 1e6).toFixed(6));
});

test("the live connection forwards audio, turnComplete, transcripts and reports server errors once", async (t) => {
  const h = await liveHarness(t);
  assert.equal(h.request.headers.authorization, "Bearer fake-token");
  h.push({ setupComplete: {} });
  h.push(spoken);
  h.push(said("Short summary."));
  h.push({ serverContent: { turnComplete: true } });
  h.push(heard("Keep it verbatim."));
  await sleep(30);
  assert.deepEqual(
    h.events.map(([name, ...rest]) => [name, ...rest.map((v) => Buffer.isBuffer(v) ? v.toString() : v)]),
    [
      ["ready"],
      ["audio", "pcm"],
      ["transcript", "model", "Short summary."],
      ["turnComplete"],
      ["transcript", "user", "Keep it verbatim."],
    ],
  );
  h.socket.close(1008, "model was not found");
  await sleep(50);
  assert.deepEqual(h.events.filter(([name]) => name === "closed"), [["closed", "Gemini Live: model was not found"]]);
});

test("formatTranscript formats verbatim turns as user/assistant lines", () => {
  assert.equal(
    formatTranscript([
      { role: "assistant", text: "  Should we keep option A? " },
      { role: "user", text: "No, use option B instead." },
      { role: "assistant", text: "   " },
      { role: "assistant", text: "Okay, option B." },
    ]),
    "assistant: Should we keep option A?\nuser: No, use option B instead.\nassistant: Okay, option B.",
  );
});

function fakeLive() {
  const state = { audio: [], closed: 0 };
  return { state, connect: async (_profile, reply, handlers) => {
    Object.assign(state, { reply, handlers });
    handlers.ready();
    return {
      sendAudio: (pcm) => state.audio.push(pcm.toString()),
      close: () => { state.closed += 1; },
    };
  } };
}

test("the browser player and mic worklets produce real audio output and 16 kHz PCM", () => {
  const html = readFileSync(new URL("../extensions/vorlesen/discussion.html", import.meta.url), "utf8");
  const match = html.match(/const worklet = `([\s\S]*?)`;/);
  assert(match, "worklet source should exist in discussion.html");
  const processors = new Map();
  class AudioWorkletProcessor {
    constructor() { this.posted = []; this.port = { onmessage: null, postMessage: (data) => this.posted.push(data) }; }
  }
  const registerProcessor = (name, cls) => processors.set(name, cls);
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", match[1])(AudioWorkletProcessor, registerProcessor, 48000);

  // Player: feed a 24 kHz 440 Hz sine wave (3000 samples = 125 ms) as Int16 LE and verify smooth 48 kHz Float32 output.
  const player = new (processors.get("player"))();
  const pcm = new ArrayBuffer(3000 * 2);
  const view = new DataView(pcm);
  for (let i = 0; i < 3000; i++) view.setInt16(i * 2, Math.round(Math.sin(2 * Math.PI * 440 * i / 24000) * 20000), true);
  player.port.onmessage({ data: pcm });

  let peak = 0;
  let nonZero = 0;
  for (let block = 0; block < 40; block++) {
    const out = new Float32Array(128);
    player.process([], [[out]]);
    for (const s of out) {
      peak = Math.max(peak, Math.abs(s));
      if (Math.abs(s) > 1e-4) nonZero++;
    }
  }
  assert(peak > 0.5 && peak < 0.7, `expected sine amplitude ~0.61, got ${peak}`);
  assert(nonZero > 4000, `expected continuous non-zero samples, got ${nonZero}`);

  // Short utterance flushed via turnComplete must also play.
  const shortPlayer = new (processors.get("player"))();
  const shortPcm = new ArrayBuffer(400 * 2);
  const shortView = new DataView(shortPcm);
  for (let i = 0; i < 400; i++) shortView.setInt16(i * 2, 16384, true);
  shortPlayer.port.onmessage({ data: shortPcm });
  shortPlayer.port.onmessage({ data: "flush" });
  const shortOut = new Float32Array(128);
  shortPlayer.process([], [[shortOut]]);
  assert(shortOut[127] > 0.4, `flushed short utterance should play immediately, got ${shortOut[127]}`);

  // Mic: 48 kHz input downsampled 3:1 to 16 kHz Int16 chunks of 1600 samples.
  const mic = new (processors.get("mic"))();
  for (let block = 0; block < 40; block++) {
    const input = new Float32Array(128).fill(0.5);
    mic.process([[input]], []);
  }
  assert(mic.posted.length >= 1, "mic should emit 1600-sample 16 kHz buffers");
  assert.equal(new Int16Array(mic.posted[0]).length, 1600);
});

test("the discussion page requires its key and origin, bridges one browser and sends verbatim transcript on end", async () => {
  const { state, connect } = fakeLive();
  const sent = [];
  const summaries = [];
  const discussion = await startDiscussion({ profile, reply: "Old", connect, send: (text) => sent.push(text), ended: (summary) => summaries.push(summary) });
  const url = new URL(discussion.url);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal((await fetch(url.origin)).status, 404);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Google Cloud \(gemini-3\.8-live\)/);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);

  const wsUrl = discussion.url.replace("http", "ws");
  const refused = async (target, origin) => {
    const socket = new WebSocket(target, { origin });
    const [error] = await once(socket, "error");
    assert(error);
  };
  await refused(wsUrl, "https://evil.example");
  await refused(`ws://${url.host}/?key=wrong`, url.origin);
  assert.equal(state.reply, undefined, "Gemini Live must not connect before an authorized start");

  const browser = new WebSocket(wsUrl, { origin: url.origin });
  const events = [];
  browser.on("message", (data, isBinary) => events.push(isBinary ? data.toString() : JSON.parse(data)));
  await once(browser, "open");
  await refused(wsUrl, url.origin);
  assert.equal(state.reply, "Old");
  browser.send(Buffer.from("mic"));
  await sleep(30);
  assert.deepEqual(state.audio, ["mic"]);

  state.handlers.audio(Buffer.from("voice"));
  state.handlers.transcript("model", "Should we ");
  state.handlers.transcript("model", "ship this?");
  state.handlers.turnComplete();
  state.handlers.transcript("user", " ");
  state.handlers.transcript("user", "Yes, ");
  state.handlers.transcript("user", "ship it now.");
  state.handlers.cost(0.01);
  state.handlers.cost(0.02);
  await sleep(30);
  assert.deepEqual(sent, [], "Transcript is sent only when the discussion ends");

  browser.send("end");
  await once(browser, "close");
  await sleep(30);
  assert.deepEqual(sent, ["assistant: Should we ship this?\nuser: Yes, ship it now."]);
  assert(events.includes("voice"));
  assert.deepEqual(
    events.filter((event) => event.type).map((event) => event.type),
    ["ready", "transcript", "transcript", "turnComplete", "transcript", "transcript", "transcript", "cost", "cost", "ended"],
  );
  assert.equal(events.find((event) => event.type === "ended").sent, true);
  assert.equal(state.closed, 1);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].sent, true);
  assert.equal(summaries[0].usd.toFixed(2), "0.03");
  await assert.rejects(fetch(url));
});

test("browser discloses the selected Developer API model before microphone access", async (t) => {
  const discussion = await startDiscussion({ profile: apiProfile, reply: "Hi", send() {}, ended() {} });
  t.after(() => discussion.close());
  const html = await (await fetch(discussion.url)).text();
  assert.match(html, /Gemini Developer API \(gemini-live-1\)/);
  assert.doesNotMatch(html, /Google Cloud/);
});

test("only explicit end with user speech sends a browser transcript", async () => {
  for (const mode of ["cancel", "silent", "programmatic", "disconnect", "upstream"]) {
    const { state, connect } = fakeLive();
    const sent = [];
    const summaries = [];
    const discussion = await startDiscussion({ profile, reply: "Hi", connect, send: (text) => sent.push(text), ended: (summary) => summaries.push(summary) });
    const url = new URL(discussion.url);
    const browser = new WebSocket(discussion.url.replace("http", "ws"), { origin: url.origin });
    await once(browser, "open");
    state.handlers.transcript("model", "What do you think?");
    if (mode !== "silent") state.handlers.transcript("user", "Actually never mind.");
    if (mode === "cancel") browser.send("cancel");
    else if (mode === "silent") browser.send("end");
    else if (mode === "disconnect") browser.close();
    else if (mode === "upstream") state.handlers.closed("connection lost");
    else discussion.close();
    await once(browser, "close");
    await sleep(30);
    assert.deepEqual(sent, [], `mode=${mode} must not send`);
    assert.equal(summaries[0].sent, false);
  }
});

test("audio-macos binary framing handles split chunks, multi-frame chunks, ready payload and RMS level", () => {
  const f1 = encodeFrame(OutFrame.Ready, Buffer.from("1|MacBook Pro Microphone"));
  const f2 = encodeFrame(OutFrame.MicPcm, Buffer.from([0x00, 0x10, 0x00, 0xf0]));
  const combined = Buffer.concat([f1, f2]);
  const decoder = new FrameDecoder();
  const out = [];
  for (let i = 0; i < combined.length; i += 3) {
    out.push(...decoder.push(combined.subarray(i, i + 3)));
  }
  assert.equal(out.length, 2);
  assert.equal(out[0].type, OutFrame.Ready);
  assert.deepEqual(parseReadyPayload(out[0].payload), { aec: true, device: "MacBook Pro Microphone" });
  assert.deepEqual(parseReadyPayload(Buffer.from("0|Poly VFOCUS2 Series")), { aec: false, device: "Poly VFOCUS2 Series" });
  assert.equal(out[1].type, OutFrame.MicPcm);
  assert.equal(out[1].payload.length, 4);
  assert(pcmRmsLevel(out[1].payload) > 0.5 && pcmRmsLevel(out[1].payload) < 0.9);
  assert.equal(pcmRmsLevel(Buffer.alloc(0)), 0);
  assert.equal(encodeFrame(InFrame.Clear).length, 5);
});

test("native Pi TUI overlay streams audio, renders within width bounds, toggles mute/headphones and sends verbatim transcript on Enter", async () => {
  const audioState = { sent: [], cleared: 0, flushed: 0, muted: [], headphones: [], closed: 0 };
  const liveState = { audio: [], closed: 0 };
  let audioHandlers;
  let liveHandlers;
  let capturedOptions;
  let component;
  let renders = 0;

  const ctx = {
    hasUI: true,
    ui: {
      custom: (factory, options) => new Promise((resolve) => {
        capturedOptions = options;
        const theme = { fg: (_token, text) => text };
        const keybindings = {
          matches: (data, action) =>
            (action === "tui.select.confirm" && data === "\r") ||
            (action === "tui.select.cancel" && data === "\x1b") ||
            (action === "tui.select.up" && data === "\x1b[A") ||
            (action === "tui.select.down" && data === "\x1b[B"),
        };
        component = factory({ requestRender: () => { renders += 1; } }, theme, keybindings, resolve);
      }),
    },
  };

  const pending = runOverlayDiscussion(ctx, {
    profile,
    reply: "Built the feature.",
    startAudio: async (handlers) => {
      audioHandlers = handlers;
      return {
        sendAudio: (pcm) => audioState.sent.push(pcm.toString()),
        clear: () => { audioState.cleared += 1; },
        flush: () => { audioState.flushed += 1; },
        setMuted: (m) => audioState.muted.push(m),
        setHeadphones: (h) => audioState.headphones.push(h),
        close: () => { audioState.closed += 1; },
      };
    },
    connect: async (_profile, _reply, handlers) => {
      liveHandlers = handlers;
      return {
        sendAudio: (pcm) => liveState.audio.push(pcm.toString()),
        close: () => { liveState.closed += 1; },
      };
    },
  });

  await sleep(20);
  assert.equal(capturedOptions.overlay, true);
  assert.equal(capturedOptions.overlayOptions.anchor, "center");
  audioHandlers.ready({ aec: true, device: "MacBook Pro Microphone" });
  liveHandlers.ready();

  // Audio flows both directions
  audioHandlers.mic(Buffer.from([0x00, 0x08, 0x00, 0x08, 0x00, 0x18, 0x00, 0x18]));
  liveHandlers.audio(Buffer.from("reply-pcm"));
  liveHandlers.turnComplete();
  liveHandlers.interrupted();
  liveHandlers.transcript("model", "Keep the overlay simple?");
  liveHandlers.transcript("user", "Yes, send verbatim turns.");
  liveHandlers.cost(0.015);
  assert.equal(liveState.audio.length, 1);
  assert.deepEqual(audioState.sent, ["reply-pcm"]);
  assert.equal(audioState.flushed, 1);
  assert.equal(audioState.cleared, 1);

  // Waveform uses vertical synth bars, not a progress bar
  assert.equal(waveMeter([0, 0.25, 1], false), "▁▄█");
  assert.equal(waveMeter([0, 0.25, 1], true), "───");
  const liveRender = component.render(84).join("\n");
  assert(liveRender.includes("h AEC: on"), "footer should show current AEC state");
  assert(/[▁▂▃▄▅▆▇█]{16}/.test(liveRender), "status row should render 16-bar synth waveform");

  // Mute and headphones toggles
  component.handleInput("m");
  audioHandlers.mic(Buffer.from([0x00, 0x08, 0x00, 0x08]));
  assert.equal(liveState.audio.length, 1, "muted mic must not forward PCM to Gemini");
  component.handleInput("h");
  assert.deepEqual(audioState.muted, [true]);
  assert.deepEqual(audioState.headphones, [true]);

  // Render never overflows requested width
  for (const width of [40, 64, 84]) {
    const lines = component.render(width);
    assert(lines.length >= 16);
    for (const line of lines) {
      assert.equal(Array.from(line).length, width, `line width mismatch for width=${width}: ${line}`);
    }
    assert(lines.join("\n").includes("MacBook Pro Microphone"));
    assert(lines.join("\n").includes("Yes, send verbatim turns."));
  }
  assert(renders > 0);
  assert.deepEqual(wrapPlain("hello world", 5), ["hello", "world"]);

  // Enter ends and returns verbatim transcript
  component.handleInput("\r");
  const result = await pending;
  assert.equal(result.transcript, "assistant: Keep the overlay simple?\nuser: Yes, send verbatim turns.");
  assert.equal(result.usd.toFixed(3), "0.015");
  assert.equal(audioState.closed, 1);
  assert.equal(liveState.closed, 1);
});

test("/discuss uses the native Pi overlay on macOS and registers ctrl+shift+v shortcut", async () => {
  const shortcuts = new Map();
  const commands = new Map();
  const messages = [];
  const notices = [];
  let idle = true;
  let overlayCalls = 0;
  let browserCalls = 0;
  const ctx = {
    hasUI: true,
    isIdle: () => idle,
    sessionManager: { getBranch: () => [{ id: "a1", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } }] },
    ui: { notify: (m) => notices.push(m), setStatus() {}, custom: async () => ({ seconds: 0, usd: 0 }) },
  };
  vorlesen({
    registerCommand: (name, cmd) => commands.set(name, cmd),
    registerShortcut: (key, opts) => shortcuts.set(key, opts),
    on: () => {},
    sendUserMessage: (...args) => messages.push(args),
  }, {
    ensureSupportedPlatform() {},
    loadSettings: async () => ({ ...cloudSettings, provider: "api", api: apiProfile }),
    supportsNativeOverlay: () => true,
    runOverlayDiscussion: async (_ctx, options) => {
      assert.equal(options.profile, apiProfile);
      overlayCalls += 1;
      return { transcript: "assistant: Good?\nuser: Yes.", seconds: 12, usd: 0.01 };
    },
    startDiscussion: async () => {
      browserCalls += 1;
      return { url: "http://127.0.0.1:1/?key=k", close() {} };
    },
    openUrl() {},
  });

  assert(shortcuts.has("ctrl+shift+v"), "ctrl+shift+v shortcut should be registered");
  await shortcuts.get("ctrl+shift+v").handler(ctx);
  assert.equal(overlayCalls, 1);
  assert.equal(browserCalls, 0);
  assert.deepEqual(messages, [["[Voice discussion]\nassistant: Good?\nuser: Yes.", undefined]]);

  idle = false;
  await shortcuts.get("ctrl+shift+v").handler(ctx);
  assert.deepEqual(messages[1][1], { deliverAs: "followUp" });
  assert.match(notices.at(-1), /queued as a follow-up/);

  await commands.get("discuss-browser").handler("", ctx);
  assert.equal(browserCalls, 1);
});

function extension({ settings, idle = true, branch } = {}) {
  const commands = new Map();
  const handlers = new Map();
  const state = { notices: [], messages: [], closed: 0, synthesized: 0, opened: [] };
  let entries = branch ?? [{ id: "a1", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Built it." }] } }];
  const ctx = {
    hasUI: true,
    isIdle: () => idle,
    sessionManager: { getBranch: () => entries },
    ui: { notify: (message) => state.notices.push(message), setStatus() {} },
  };
  vorlesen({
    registerCommand: (name, command) => commands.set(name, command),
    on: (name, handler) => handlers.set(name, handler),
    sendUserMessage: (...args) => state.messages.push(args),
  }, {
    ensureSupportedPlatform() {},
    loadSettings: async () => settings,
    synthesizeCloud: async () => { state.synthesized += 1; return Buffer.from("wav"); },
    playStream: async (chunks) => { for await (const _ of chunks); },
    openUrl: (url) => state.opened.push(url),
    startDiscussion: async (options) => {
      state.options = options;
      return { url: "http://127.0.0.1:1/?key=k", close: () => { state.closed += 1; } };
    },
  });
  return { state, ctx, setBranch: (next) => { entries = next; }, run: (name, args = "") => commands.get(name).handler(args, ctx), emit: (name, event = {}) => handlers.get(name)(event, ctx) };
}

const cloudSettings = { version: 1, provider: "cloud", speed: 1, cloud: profile };

test("/discuss sends the verbatim transcript to the session and holds its original snapshot while Pi finishes", async () => {
  const h = extension({ settings: cloudSettings });
  await h.run("besprechen");
  assert.deepEqual(h.state.options.reply, { latest: "Built it.", turnCount: 1, chars: 9 });
  assert.equal(h.state.opened.length, 1);
  h.state.options.send("assistant: Anything to change?\nuser: Make it configurable.");
  assert.deepEqual(h.state.messages, [["[Voice discussion]\nassistant: Anything to change?\nuser: Make it configurable.", undefined]]);

  h.emit("agent_start");
  h.setBranch([{ id: "a2", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Configurable now." }] } }]);
  h.emit("agent_settled", { aborted: false });
  assert.equal(h.state.options.reply.latest, "Built it.");
  assert.equal(h.state.synthesized, 0);
  await h.emit("session_shutdown");
  assert.equal(h.state.closed, 1);
});

test("a profile switch cannot silently reroute a running discussion", async () => {
  const h = extension({ settings: { ...cloudSettings, api: apiProfile } });
  await h.run("discuss");
  const choices = ["Provider & authentication · Switch provider: Google Cloud", "Gemini Developer API", "Close"];
  h.ctx.ui.select = async () => choices.shift();
  await h.run("discuss-settings");
  assert.match(h.state.notices.at(-1), /End or discard/);
  assert.equal(h.state.options.profile, profile);
});

test("/discuss skips the in-progress turn and queues the transcript while Pi works", async () => {
  const branch = [
    { type: "message", message: { role: "assistant", stopReason: "stop", content: "Completed reply." } },
    { type: "message", message: { role: "user", content: "Unfinished task" } },
    { type: "message", message: { role: "assistant", stopReason: "toolUse", content: "Checking now." } },
  ];
  assert.equal(buildDiscussionContext(branch.slice(1)), undefined);
  const h = extension({ settings: cloudSettings, idle: false, branch });
  await h.run("discuss");
  assert.equal(h.state.options.reply.latest, "Completed reply.");
  assert.equal(h.state.options.reply.history, undefined);
  h.state.options.send("user: Also test Windows.");
  assert.deepEqual(h.state.messages[0][1], { deliverAs: "followUp" });
});

test("/discuss uses the active Developer API profile even when Cloud is configured", async () => {
  const api = extension({ settings: { ...cloudSettings, provider: "api", api: apiProfile } });
  await api.run("discuss");
  assert.equal(api.state.options.profile, apiProfile);
  assert.equal(api.state.opened.length, 1);
});

test("/discuss-settings and first run open setup without a Live session", async () => {
  for (const settings of [undefined, cloudSettings]) {
    const h = extension({ settings });
    const prompts = [];
    h.ctx.ui.select = async title => { prompts.push(title); };
    await h.run(settings ? "discuss-settings" : "discuss");
    assert.equal(prompts.length, 1);
    assert.equal(h.state.options, undefined);
  }
});

test("/discuss directs arguments to standalone commands without starting audio", async () => {
  const h = extension({ settings: cloudSettings });
  for (const arg of ["settings", "browser"]) {
    await h.run("discuss", arg);
    assert(h.state.notices.at(-1).includes("/discuss-" + arg));
    assert.equal(h.state.options, undefined);
  }
});

test("/discuss needs a reply", async () => {
  const empty = extension({ settings: cloudSettings, branch: [] });
  await empty.run("discuss");
  assert.match(empty.state.notices[0], /no reply/);
  assert.equal(empty.state.options, undefined);
});
