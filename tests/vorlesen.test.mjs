import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { speechText } from "../extensions/vorlesen/index.ts";
import { showSettings } from "../extensions/vorlesen/pane.ts";
import { ensureSupportedPlatform, macosPlayerArgs, playMacos, sanitizedEnv } from "../extensions/vorlesen/player.ts";
import { loadSettings, parseSettings, saveSettings } from "../extensions/vorlesen/settings.ts";
import { synthesize, synthesizeCloud } from "../extensions/vorlesen/speech.ts";

const api = { model: "gemini-3.8-flash-lite-tts", voice: "Sulafat", auth: "env" };
const cloud = { ...api, project: "example-project", location: "eu", auth: { method: "adc" } };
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
    // Settings pane: switch provider -> Gemini Developer API -> env auth
    "Provider: Google Cloud: example-project (eu)",
    "Gemini Developer API",
    "GEMINI_API_KEY environment variable",
    // Settings pane: preview (confirm false -> stays open), then preview (confirm true)
    "Play a fixed voice sample",
    "Play a fixed voice sample",
  ];
  const inputs = ["example-project"];
  const confirms = [false, true];
  const ui = {
    select: async () => selects.shift(),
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
  assert.equal(current?.api?.auth, "env");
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
