import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import vorlesen, { speechText } from "../extensions/vorlesen/index.ts";
import { StreamChunker, splitSpeechChunks } from "../extensions/vorlesen/chunker.ts";
import { showSettings } from "../extensions/vorlesen/pane.ts";
import { ensureSupportedPlatform, macosPlayerArgs, playMacos, playMacosStream, sanitizedEnv } from "../extensions/vorlesen/player.ts";
import { loadSettings, parseSettings, saveSettings } from "../extensions/vorlesen/settings.ts";
import { checkDeveloperKey, readApiKey, synthesize, synthesizeCloud } from "../extensions/vorlesen/speech.ts";

const api = { model: "gemini-3.8-flash-lite-tts", voice: "Sulafat", auth: "env" };
const cloud = { ...api, project: "example-project", location: "eu", auth: { method: "adc" } };
test("shared Gemini authentication respects explicit overrides and never executes references", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-shared-gemini-"));
  const file = join(dir, "auth.json");
  const before = process.env.GEMINI_API_KEY;
  t.after(async () => {
    if (before === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = before;
    await rm(dir, { recursive: true, force: true });
  });
  delete process.env.GEMINI_API_KEY;
  const resolve = async () => readApiKey("shared", dir);
  await assert.rejects(resolve(), /login/);
  const google = { type: "api_key", key: " pi-example " };
  await writeFile(file, JSON.stringify({ google }));
  assert.equal(await resolve(), "pi-example");
  await writeFile(file, JSON.stringify({ google, gemini: { key: "search-example" } }));
  assert.equal(await resolve(), "search-example");
  process.env.GEMINI_API_KEY = "env-example";
  assert.equal(await resolve(), "env-example");
  delete process.env.GEMINI_API_KEY;
  for (const key of ["!example", "$REFERENCE"]) {
    await writeFile(file, JSON.stringify({ google: { ...google, key } }));
    await assert.rejects(resolve(), /reference/);
  }
  await writeFile(file, "not-json");
  await assert.rejects(resolve(), /auth\.json/);
});

test("legacy credentials are pinned and key checks only request the model catalog", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-voice-auth-"));
  const before = process.env.GEMINI_API_KEY;
  t.after(async () => {
    if (before === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = before;
    await rm(dir, { recursive: true, force: true });
  });
  delete process.env.GEMINI_API_KEY;
  await writeFile(join(dir, "auth.json"), JSON.stringify({ google: { type: "api_key", key: "shared-example" } }));
  await assert.rejects(readApiKey("file", dir), /Legacy/);
  await assert.rejects(readApiKey("env", dir), /GEMINI_API_KEY/);
  await writeFile(join(dir, "vorlesen.key"), "old-example");
  process.env.GEMINI_API_KEY = "env-example";
  assert.equal(await readApiKey("file", dir), "old-example");
  const request = t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  await checkDeveloperKey("shared");
  const [url, opts] = request.mock.calls[0].arguments;
  assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1");
  assert.equal(opts.headers["x-goog-api-key"], "env-example");
  assert.equal(opts.body, undefined);
  assert.equal(opts.redirect, "error");
  request.mock.mockImplementation(async () => new Response("env-example", { status: 403 }));
  await assert.rejects(checkDeveloperKey("shared"), e => /403/.test(e.message) && !e.message.includes("env-example"));
});

const signal = () => new AbortController().signal;
const audioFixture = () => {
  const wav = Buffer.alloc(44);
  wav.write("RIFF", 0);
  wav.write("WAVE", 8);
  return wav;
};

test("cleans Markdown for reading aloud", () => {
  assert.equal(speechText("# Heading\n\n- [Example](https://example.com)\n\n```sh\necho ignored\n```"), "Heading\n\nExample");
  assert.match(speechText("word ".repeat(1000)), /Der Rest steht im Chat\.$/);
});

test("Gemini request opts out of interaction storage and accepts WAV audio", async (t) => {
  const wav = audioFixture();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).hostname, "generativelanguage.googleapis.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers["x-goog-api-key"], "test-key");
    const body = JSON.parse(init.body);
    assert.equal(body.store, false);
    assert.equal(body.input[0].content[0].text, "Hello");
    return Response.json({steps: [{type: "model_output", content: [{type: "audio", data: wav.toString("base64")}]}]});
  });
  assert.deepEqual(await synthesize("Hello", "test-key", api, signal()), wav);
});

test("rejects malformed audio", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({steps: []}));
  await assert.rejects(synthesize("Hello", "test-key", api, signal()), /WAV/);
});

test("Cloud uses the selected regional endpoint, model, voice and OAuth credential", async (t) => {
  const wav = audioFixture();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://aiplatform.eu.rep.googleapis.com/v1/projects/example-project/locations/eu/publishers/google/models/gemini-3.8-flash-tts:generateContent");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer fake-token");
    assert.equal(init.headers["X-Goog-User-Project"], "example-project");
    assert.equal(init.headers["x-goog-api-key"], undefined);
    const body = JSON.parse(init.body);
    assert.deepEqual(body.generationConfig, { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { voice: "Kore" } } });
    assert.equal(body.contents[0].parts[0].text, "Hello");
    return Response.json({candidates: [{content: {parts: [{inlineData: {data: wav.toString("base64")}}]}}]});
  });
  assert.deepEqual(await synthesizeCloud("Hello", { ...cloud, model: "gemini-3.8-flash-tts", voice: "Kore" }, signal(), async (auth) => {
    assert.equal(auth.method, "adc");
    return "fake-token";
  }), wav);
});

test("Cloud authentication failure never sends text", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected fetch"));
  await assert.rejects(synthesizeCloud("Hello", cloud, signal(), async () => { throw new Error("no credentials"); }), /no credentials/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("Cloud quota errors never fall back to the Developer API", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, {status: 429}));
  await assert.rejects(synthesizeCloud("Hello", cloud, signal(), async () => "fake-token"), /Google Cloud.*Rate-Limit/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("parseSettings validates profiles and preserves inactive provider settings", () => {
  const absKey = resolve("service-account.json");
  const valid = parseSettings({
    version: 1,
    provider: "cloud",
    speed: 1.25,
    api: { auth: "file", model: "gemini-3.8-flash-lite-tts", voice: "Sulafat" },
    cloud: {
      project: "example-project-123",
      location: "eu",
      auth: { method: "service-account", path: absKey },
      model: "gemini-3.8-flash-tts",
      voice: "Kore",
    },
  });
  assert.equal(valid.provider, "cloud");
  assert.equal(valid.api?.auth, "file");
  assert.equal(valid.cloud?.auth.method, "service-account");

  const impersonated = parseSettings({
    version: 1,
    provider: "cloud",
    speed: 1,
    cloud: {
      project: "1234567890",
      location: "us",
      auth: { method: "impersonation", email: "tts-runner@example-project.iam.gserviceaccount.com" },
      model: "gemini-3.8-flash-lite-tts",
      voice: "Aoede",
    },
  });
  assert.equal(impersonated.cloud?.auth.method, "impersonation");

  assert.throws(() => parseSettings({ version: 1, provider: "api", speed: 1 }));
  assert.throws(() => parseSettings({ version: 1, provider: "api", speed: 3, api }));
  assert.throws(() => parseSettings({ version: 1, provider: "cloud", speed: 1, cloud: { ...cloud, project: "INVALID" } }));
  assert.throws(() => parseSettings({
    version: 1,
    provider: "cloud",
    speed: 1,
    cloud: { ...cloud, auth: { method: "impersonation", email: "not-a-service-account@example.com" } },
  }));
  assert.throws(() => parseSettings({
    version: 1,
    provider: "cloud",
    speed: 1,
    cloud: { ...cloud, auth: { method: "service-account", path: "relative/key.json" } },
  }));
});

test("Live models are provider-specific and independent of read-aloud models", () => {
  const base = { version: 1, speed: 1, provider: "api", api, cloud };
  for (const liveModel of ["gemini-live-1", "gemini-4-live", "gemini-3.8-live"]) {
    assert.equal(parseSettings({ ...base, api: { ...api, liveModel } }).api.liveModel, liveModel);
  }
  assert.throws(() => parseSettings({ ...base, api: { ...api, liveModel: api.model } }));
  assert.throws(() => parseSettings({ ...base, cloud: { ...cloud, liveModel: "gemini-live-1" } }));
});

test("Pi Voice Discuss reads legacy profiles until the new settings are saved", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-voice-discuss-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const settings = await import("../extensions/vorlesen/settings.ts?migration");
    const legacy = join(dir, "pi-read-aloud.json");
    const initial = { version: 1, speed: 1, provider: "cloud", api, cloud };
    await saveSettings(initial, legacy);
    assert.deepEqual(await settings.loadSettings(), initial);
    await settings.saveSettings({ ...initial, provider: "api" });
    assert.equal(settings.configPath, join(dir, "pi-voice-discuss.json"));
    assert.equal((await settings.loadSettings()).provider, "api");
    assert.deepEqual(await loadSettings(legacy), initial);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
});

test("saveSettings and loadSettings round-trip atomically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-read-aloud-settings-"));
  const path = join(dir, "pi-read-aloud.json");
  try {
    assert.equal(await loadSettings(path), undefined);
    const saved = { version: 1, provider: "api", speed: 1.5, api };
    await saveSettings(saved, path);
    assert.deepEqual(await loadSettings(path), saved);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("showSettings configures a provider, preserves the other on switch, and confirms preview", async () => {
  let current;
  let previews = 0;
  const notices = [];
  const selects = [
    // Initial wizard: pick Google Cloud, location, auth method
    "Google Cloud",
    "eu",
    "Application Default Credentials (ADC)",
    // Settings pane: switch to the shared Developer API profile
    "Provider & authentication · Switch provider: Google Cloud",
    "Gemini Developer API",
    "Shared Gemini key (GEMINI_API_KEY or Pi login)",
    "Voice discussion · Discussion model: gemini-live-1",
    "gemini-4-live",
    "Voice discussion · Discussion voice: Sulafat",
    "Standard presets",
    "Achernar · Soft",
    "Read aloud · Read-aloud voice: Sulafat",
    "Puck",
    // Settings pane: preview (confirm false -> stays open), then preview (confirm true)
    "Read aloud · Preview voice",
    "Read aloud · Preview voice",
  ];
  const inputs = ["example-project"];
  const confirms = [false, true];
  const ui = {
    select: async (_title, choices) => {
      const answer = selects.shift();
      assert(choices.includes(answer), `Missing settings choice: ${answer}`);
      return answer;
    },
    input: async () => inputs.shift(),
    confirm: async () => confirms.shift(),
    notify: (message) => notices.push(message),
  };

  await showSettings(ui, {
    load: () => current,
    save: async (next) => { current = next; },
    enabled: () => false,
    toggle: async () => {},
    preview: () => { previews += 1; },
  });

  assert.equal(current?.provider, "api");
  assert.equal(current?.api?.auth, "shared");
  assert.equal(parseSettings(current).api.auth, "shared");
  assert.equal(current.api.liveModel, "gemini-4-live");
  assert.equal(current.api.voice, "Puck");
  assert.equal(parseSettings(current).api.liveVoices["gemini-4-live"], "Achernar");
  assert.equal(parseSettings(current).api.liveVoices["gemini-live-1"], "Sulafat");
  assert.equal(current.api.model, "gemini-3.8-flash-lite-tts");
  assert.equal(current?.cloud?.project, "example-project");
  assert.equal(current?.cloud?.location, "eu");
  assert.equal(previews, 1);
  assert(notices.some((note) => /selected project's billing/.test(note)));
  assert(notices.some((note) => /does not guarantee free usage/.test(note)));
});

test("ensureSupportedPlatform allows Windows and macOS and rejects other platforms", () => {
  assert.doesNotThrow(() => ensureSupportedPlatform("win32"));
  assert.doesNotThrow(() => ensureSupportedPlatform("darwin"));
  assert.throws(() => ensureSupportedPlatform("linux"), /Windows and macOS/);
});

test("sanitizedEnv removes credential environment variables and macosPlayerArgs applies pitch-preserving speed", () => {
  const env = sanitizedEnv({
    PATH: "/usr/bin",
    GEMINI_API_KEY: "secret",
    GOOGLE_APPLICATION_CREDENTIALS: "/tmp/key.json",
  });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined);

  assert.deepEqual(macosPlayerArgs("/tmp/a.wav", 1), ["/tmp/a.wav"]);
  assert.deepEqual(macosPlayerArgs("/tmp/a.wav", 1.5), ["-r", "1.5", "-q", "1", "/tmp/a.wav"]);
});

function fakeChild(onSpawn) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.killedWith = [];
  child.kill = (sig) => {
    child.killedWith.push(sig);
    queueMicrotask(() => child.emit("close", null));
  };
  queueMicrotask(() => onSpawn(child));
  return child;
}

test("playMacos skips osascript when Spotify is not running and plays via afplay", async () => {
  const calls = [];
  const warnings = [];
  const spawnFn = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "/usr/bin/pgrep") {
      return fakeChild((child) => child.emit("close", 1));
    }
    return fakeChild((child) => child.emit("close", 0));
  };

  await playMacos("/tmp/answer.wav", 1.25, signal(), (msg) => warnings.push(msg), {}, spawnFn);
  assert.deepEqual(warnings, []);
  assert.deepEqual(calls, [
    ["/usr/bin/pgrep", ["-x", "Spotify"]],
    ["/usr/bin/afplay", ["-r", "1.25", "-q", "1", "/tmp/answer.wav"]],
  ]);
});

test("playMacos pauses and resumes playing Spotify and terminates afplay on abort", async () => {
  const calls = [];
  const warnings = [];
  const controller = new AbortController();
  let afplayChild;
  const spawnFn = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "/usr/bin/pgrep") {
      return fakeChild((child) => child.emit("close", 0));
    }
    if (cmd === "/usr/bin/osascript" && args.some((a) => a.includes("pause"))) {
      return fakeChild((child) => {
        child.stdout.end("paused\n");
        child.emit("close", 0);
      });
    }
    if (cmd === "/usr/bin/afplay") {
      return fakeChild((child) => {
        afplayChild = child;
        controller.abort();
      });
    }
    return fakeChild((child) => child.emit("close", 0));
  };

  await playMacos("/tmp/answer.wav", 1, controller.signal, (msg) => warnings.push(msg), {}, spawnFn);
  assert.deepEqual(warnings, []);
  assert.deepEqual(afplayChild.killedWith, ["SIGTERM"]);
  assert.equal(calls.length, 4);
  assert.equal(calls[0][0], "/usr/bin/pgrep");
  assert.equal(calls[1][0], "/usr/bin/osascript");
  assert.equal(calls[2][0], "/usr/bin/afplay");
  assert.equal(calls[3][0], "/usr/bin/osascript");
  assert(calls[3][1].some((a) => a.includes("play")));
});

test("playMacosStream pauses Spotify once across multiple chunks and skips Spotify on empty stream", async () => {
  const calls = [];
  const warnings = [];
  const spawnFn = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "/usr/bin/pgrep") return fakeChild((child) => child.emit("close", 0));
    if (cmd === "/usr/bin/osascript" && args.some((a) => a.includes("pause"))) {
      return fakeChild((child) => {
        child.stdout.end("paused\n");
        child.emit("close", 0);
      });
    }
    return fakeChild((child) => child.emit("close", 0));
  };

  async function* empty() {}
  await playMacosStream(empty(), 1, signal(), (msg) => warnings.push(msg), {}, spawnFn);
  assert.equal(calls.length, 0);

  async function* twoFiles() {
    yield "/tmp/0000.wav";
    yield "/tmp/0001.wav";
  }
  await playMacosStream(twoFiles(), 1.25, signal(), (msg) => warnings.push(msg), {}, spawnFn);
  assert.deepEqual(warnings, []);
  assert.deepEqual(calls.map((c) => c[0]), [
    "/usr/bin/pgrep",
    "/usr/bin/osascript",
    "/usr/bin/afplay",
    "/usr/bin/afplay",
    "/usr/bin/osascript",
  ]);
  assert.deepEqual(calls[2][1], ["-r", "1.25", "-q", "1", "/tmp/0000.wav"]);
  assert.deepEqual(calls[3][1], ["-r", "1.25", "-q", "1", "/tmp/0001.wav"]);
});

test("StreamChunker emits early sentence chunks, strips split code fences, and respects abbreviations and budget", () => {
  const chunker = new StreamChunker({ minFirstChunk: 60, minNextChunk: 120, maxChunk: 200, maxTotal: 260 });
  const emitted = [];

  // Short preamble stays buffered; abbreviations and numbered items do not split prematurely.
  emitted.push(...chunker.push("1. Punkt z. B. kurz. "));
  assert.deepEqual(emitted, []);

  // Crossing minFirstChunk at a sentence boundary emits immediately while streaming.
  emitted.push(...chunker.push("Dies ist ein weiterer Satz, der die Grenze fuer den ersten Abschnitt ueberschreitet. "));
  assert.equal(emitted.length, 1);
  assert.match(emitted[0], /^1\. Punkt z\. B\. kurz\./);

  // Code fence split across deltas is completely stripped.
  emitted.push(...chunker.push("\n`"));
  emitted.push(...chunker.push("``ts\nconst secret = 123;\n`"));
  emitted.push(...chunker.push("``\n"));

  // Link with a period inside label is kept intact, and total budget truncates cleanly.
  emitted.push(...chunker.push("Siehe [Doku. Hinweis](https://example.com) fuer Details. "));
  emitted.push(...chunker.push("Noch sehr viel mehr Text ".repeat(20)));
  emitted.push(...chunker.flush());

  const combined = emitted.join(" ");
  assert(!combined.includes("const secret"), "fenced code must not be spoken");
  assert(!combined.includes("https://example.com"), "link URL must be stripped");
  assert(combined.includes("Doku. Hinweis"), "link label must be preserved");
  assert.match(emitted.at(-1), /Der Rest steht im Chat\.$/);
});

test("splitSpeechChunks keeps short finished replies as one chunk and splits long replies", () => {
  assert.deepEqual(splitSpeechChunks("Kurze Antwort."), ["Kurze Antwort."]);
  const longReply = "Das ist ein ganzer Satz mit genug Inhalt fuer die Vorlese-Pipeline. ".repeat(10);
  const chunks = splitSpeechChunks(longReply);
  assert(chunks.length >= 2);
  assert(chunks[0].length >= 100 && chunks[0].length <= 250);
});

function createHarness({ branch = [], idle = true, settings = { version: 1, provider: "api", speed: 1, api }, deps = {} } = {}) {
  const commands = new Map();
  const handlers = new Map();
  const notifications = [];
  const statuses = [];
  let isIdleNow = idle;
  let currentBranch = [...branch];

  const pi = {
    registerCommand(name, def) { commands.set(name, def); },
    on(event, fn) { handlers.set(event, fn); },
  };
  const ctx = {
    hasUI: true,
    isIdle: () => isIdleNow,
    sessionManager: { getBranch: () => currentBranch },
    ui: {
      notify: (message, level) => notifications.push({ message, level }),
      setStatus: (id, text) => statuses.push({ id, text }),
    },
  };

  const synthesized = [];
  const played = [];
  let activePlayPromise = Promise.resolve();

  const defaultTestDeps = {
    ensureSupportedPlatform: () => {},
    loadSettings: async () => settings,
    saveSettings: async () => {},
    readApiKey: async () => "test-api-key",
    synthesize: async (text, _key, _profile, sig) => {
      sig.throwIfAborted();
      synthesized.push(text);
      return Buffer.from(`WAV:${text}`);
    },
    synthesizeCloud: async (text, _profile, sig) => {
      sig.throwIfAborted();
      synthesized.push(text);
      return Buffer.from(`WAV:${text}`);
    },
    playStream: async (chunks, _rate, sig) => {
      let resolveDone;
      const done = new Promise((r) => { resolveDone = r; });
      activePlayPromise = done;
      try {
        for await (const wav of chunks) {
          sig.throwIfAborted();
          played.push(wav.toString("utf8"));
        }
      } finally {
        resolveDone();
      }
    },
  };

  vorlesen(pi, { ...defaultTestDeps, ...deps });

  return {
    commands,
    handlers,
    notifications,
    statuses,
    synthesized,
    played,
    ctx,
    setIdle: (v) => { isIdleNow = v; },
    setBranch: (b) => { currentBranch = b; },
    runCommand: (name, args = "") => commands.get(name).handler(args, ctx),
    emit: (event, payload = {}) => handlers.get(event)?.(payload, ctx),
    waitPlayed: async () => {
      await new Promise((r) => setTimeout(r, 20));
      await activePlayPromise;
    },
  };
}

test("changing only the Live model or voice keeps read-aloud enabled", async () => {
  const h = createHarness();
  await h.runCommand("read-aloud", "toggle");
  const choices = [
    "Voice discussion · Discussion model: gemini-live-1", "gemini-4-live",
    "Voice discussion · Discussion voice: Sulafat", "Standard presets", "Achernar · Soft", "Close",
  ];
  h.ctx.ui.select = async (_, options) => {
    const choice = choices.shift();
    assert(options.includes(choice));
    return choice;
  };
  await h.runCommand("discuss-settings");
  assert.equal(choices.length, 0);
  assert.match(h.statuses.at(-1).text, /Read Aloud:/);
});

test("activating /vorlesen toggle while idle immediately reads the last finished assistant reply", async () => {
  const h = createHarness({
    idle: true,
    branch: [
      { id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "Hi" }] } },
      { id: "a1", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Letzte Antwort mit test-api-key drin." }] } },
    ],
  });

  await h.runCommand("vorlesen", "toggle");
  await h.waitPlayed();

  assert.deepEqual(h.synthesized, ["Letzte Antwort mit [key removed] drin."]);
  assert.deepEqual(h.played, ["WAV:Letzte Antwort mit [key removed] drin."]);
  assert(h.notifications.some((n) => /Reading the last reply/.test(n.message)));
});

test("activating /vorlesen toggle while busy skips the old reply and reads the new reply at agent_settled", async () => {
  const h = createHarness({
    idle: false,
    branch: [
      { id: "a1", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Alte Antwort." }] } },
    ],
  });

  h.emit("agent_start");
  await h.runCommand("vorlesen", "toggle");
  await h.waitPlayed();
  assert.deepEqual(h.synthesized, []);

  h.setIdle(true);
  h.setBranch([
    { id: "a1", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Alte Antwort." }] } },
    { id: "a2", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Neue Antwort." }] } },
  ]);
  h.emit("agent_settled", { aborted: false });
  await h.waitPlayed();

  assert.deepEqual(h.synthesized, ["Neue Antwort."]);
  assert.deepEqual(h.played, ["WAV:Neue Antwort."]);
});

test("activating /vorlesen toggle skips aborted or code-only last messages", async () => {
  const h = createHarness({
    idle: true,
    branch: [
      { id: "a1", type: "message", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "Abgebrochen" }] } },
    ],
  });
  await h.runCommand("vorlesen", "toggle");
  await h.waitPlayed();
  assert.deepEqual(h.synthesized, []);

  // Toggle off, replace with code-only finished message, toggle back on
  await h.runCommand("vorlesen", "toggle");
  h.setBranch([
    { id: "a2", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "```js\nconsole.log(1)\n```" }] } },
  ]);
  await h.runCommand("vorlesen", "toggle");
  await h.waitPlayed();
  assert.deepEqual(h.synthesized, []);
});

test("streaming starts TTS before generation finishes, pipelines chunks in order, and does not double-read on agent_settled", async () => {
  const ttsCalls = [];
  const resolvers = [];
  const h = createHarness({
    idle: true,
    deps: {
      synthesize: (text, _key, _profile, sig) => new Promise((resolve, reject) => {
        ttsCalls.push(text);
        sig.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        resolvers.push(() => resolve(Buffer.from(`WAV:${text}`)));
      }),
    },
  });

  await h.runCommand("vorlesen", "toggle");
  h.setIdle(false);
  h.emit("agent_start");
  h.emit("message_start", { message: { role: "assistant" } });
  h.emit("message_update", { assistantMessageEvent: { type: "text_start", contentIndex: 0 } });

  const part1 = "Dies ist der erste vollstaendige Satz fuer die Sprachausgabe, damit sofort ein Request an das TTS-Modell gestartet wird. ";
  h.emit("message_update", { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: part1 } });
  await new Promise((r) => setTimeout(r, 10));

  // TTS request #1 must already be in flight BEFORE the assistant message ends!
  assert.equal(ttsCalls.length, 1);
  assert.equal(ttsCalls[0], part1.trim());

  const part2 = "Und waehrend der erste Satz noch generiert oder abgespielt wird, folgt hier der zweite Teil der Antwort.";
  h.emit("message_update", { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: part2 } });
  h.emit("message_update", { assistantMessageEvent: { type: "done", reason: "stop" } });
  await new Promise((r) => setTimeout(r, 10));

  // Second TTS request started in parallel (concurrency 2) before first resolved.
  assert.equal(ttsCalls.length, 2);
  assert.equal(ttsCalls[1], part2.trim());

  // Resolve chunk 2 BEFORE chunk 1 to verify strict FIFO playback order!
  resolvers[1]();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(h.played, []);

  resolvers[0]();
  h.setIdle(true);
  h.setBranch([
    { id: "a-streamed", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: part1 + part2 }] } },
  ]);
  h.emit("agent_settled", { aborted: false });
  await h.waitPlayed();

  assert.equal(ttsCalls.length, 2, "agent_settled must not re-synthesize an already streamed message");
  assert.deepEqual(h.played, [`WAV:${part1.trim()}`, `WAV:${part2.trim()}`]);
});

test("tool-call turns skip short preambles and abort speculative long preambles cleanly", async () => {
  const abortedSignals = [];
  const ttsCalls = [];
  const h = createHarness({
    idle: true,
    deps: {
      synthesize: (text, _key, _profile, sig) => new Promise((resolve, reject) => {
        ttsCalls.push(text);
        if (text.startsWith("Langer")) {
          sig.addEventListener("abort", () => {
            abortedSignals.push(text);
            reject(sig.reason);
          }, { once: true });
        } else {
          resolve(Buffer.from(`WAV:${text}`));
        }
      }),
    },
  });

  await h.runCommand("vorlesen", "toggle");
  h.setIdle(false);
  h.emit("agent_start");

  // Turn 1: short preamble before tool call -> 0 TTS requests
  h.emit("message_start", { message: { role: "assistant" } });
  h.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "Ich schaue kurz nach." } });
  h.emit("message_update", { assistantMessageEvent: { type: "toolcall_start" } });
  h.emit("message_end", { message: { role: "assistant", stopReason: "toolUse" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ttsCalls.length, 0);

  // Turn 2: long preamble before tool call -> TTS aborted silently
  h.emit("message_start", { message: { role: "assistant" } });
  const longPreamble = "Langer Zwischentext der mehr als hundert Zeichen umfasst und einen Satz beendet, bevor dann doch noch ein Tool aufgerufen wird. ";
  h.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: longPreamble } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ttsCalls.length, 1);
  h.emit("message_update", { assistantMessageEvent: { type: "toolcall_start" } });
  h.emit("message_end", { message: { role: "assistant", stopReason: "toolUse" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(abortedSignals.length, 1);

  // Turn 3: final answer streams and plays cleanly
  h.emit("message_start", { message: { role: "assistant" } });
  h.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "Hier ist die fertige Antwort." } });
  h.emit("message_update", { assistantMessageEvent: { type: "done", reason: "stop" } });
  h.setIdle(true);
  h.setBranch([
    { id: "a-final", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Hier ist die fertige Antwort." }] } },
  ]);
  h.emit("agent_settled", { aborted: false });
  await h.waitPlayed();

  assert.deepEqual(h.played, ["WAV:Hier ist die fertige Antwort."]);
  assert.equal(h.notifications.filter((n) => n.level === "warning").length, 0);
});

test("TTS error on a streamed chunk warns once and aborts remaining work without unhandled rejections", async () => {
  const h = createHarness({
    idle: true,
    deps: {
      synthesize: async () => { throw new Error("Rate-Limit erreicht."); },
    },
  });

  await h.runCommand("vorlesen", "toggle");
  h.emit("agent_start");
  h.emit("message_start", { message: { role: "assistant" } });
  const text = "Erster langer Satz fuer das Streaming, der sofort an das TTS-Modell gesendet wird und dann einen Fehler ausloest. Zweiter Satz danach.";
  h.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: text } });
  h.emit("message_update", { assistantMessageEvent: { type: "done", reason: "stop" } });
  h.setBranch([
    { id: "a-err", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } },
  ]);
  h.emit("agent_settled", { aborted: false });
  await new Promise((r) => setTimeout(r, 30));

  const warnings = h.notifications.filter((n) => n.level === "warning");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /Rate-Limit/);
});
