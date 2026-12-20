import assert from "node:assert/strict";
import { test } from "node:test";
import { speechText, synthesize } from "../extensions/vorlesen/index.ts";

test("cleans Markdown for reading aloud", () => {
  assert.equal(speechText("# Heading\n\n- [Example](https://example.com)\n\n```sh\necho ignored\n```"), "Heading\n\nExample");
  assert.match(speechText("word ".repeat(1000)), /Der Rest steht im Chat\.$/);
});

test("Gemini request opts out of interaction storage and accepts WAV audio", async (t) => {
  const wav = Buffer.alloc(44);
  wav.write("RIFF", 0);
  wav.write("WAVE", 8);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).hostname, "generativelanguage.googleapis.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers["x-goog-api-key"], "test-key");
    const body = JSON.parse(init.body);
    assert.equal(body.store, false);
    assert.equal(body.input[0].content[0].text, "Hello");
    return Response.json({steps: [{type: "model_output", content: [{type: "audio", data: wav.toString("base64")}]}]});
  });
  assert.deepEqual(await synthesize("Hello", "test-key", new AbortController().signal), wav);
});

test("rejects malformed audio", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({steps: []}));
  await assert.rejects(synthesize("Hello", "test-key", new AbortController().signal), /WAV/);
});
