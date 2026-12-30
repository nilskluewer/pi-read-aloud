import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "pi-voice-discuss-smoke-"));
const run = (entry, args, cwd, input) => {
  const result = spawnSync(process.execPath, [entry, ...args], { cwd, input, encoding: "utf8", timeout: args[0] === "install" ? 120000 : 30000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const npm = process.env.npm_execpath;
assert(npm, "Use npm run smoke");
try {
  const [pack] = JSON.parse(run(npm, ["pack", "--json", "--pack-destination", tmp], root));
  writeFileSync(join(tmp, "package.json"), '{"private":true}');
  run(npm, ["install", "--prefer-offline", "--omit=peer", "--no-audit", "--no-fund", join(tmp, pack.filename)], tmp);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const installed = join(tmp, "node_modules", ...pkg.name.split("/"));
  for (const file of ["index.ts", "chunker.ts", "settings.ts", "speech.ts", "pane.ts", "player.ts", "play.ps1", "live.ts", "discussion.ts", "discussion.html", "audio-macos.swift", "audio-macos.ts", "overlay.ts"]) {
    assert(existsSync(join(installed, "extensions/vorlesen", file)), `Missing ${file}`);
  }
  for (const dep of ["google-auth-library", "ws"]) {
    assert(
      existsSync(join(tmp, "node_modules", dep, "package.json")) ||
      existsSync(join(installed, "node_modules", dep, "package.json")),
      `Missing ${dep}`
    );
  }
  const piManifest = join(run(npm, ["root", "-g"], tmp), "@earendil-works/pi-coding-agent/package.json");
  const piArgs = ["--mode", "rpc", "--offline", "--no-session", "--no-extensions", "--no-skills",
    "--no-prompt-templates", "--no-themes", "--no-context-files", "-e", join(installed, pkg.pi.extensions[0])];
  const output = existsSync(piManifest)
    ? run(resolve(dirname(piManifest), (() => { const b = JSON.parse(readFileSync(piManifest, "utf8")).bin; return typeof b === "string" ? b : b.pi; })()), piArgs, tmp, '{"type":"get_commands"}\n')
    : (() => {
      const result = spawnSync(process.platform === "win32" ? "pi.cmd" : "pi", piArgs, { cwd: tmp, input: '{"type":"get_commands"}\n', encoding: "utf8", timeout: 30000 });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    })();
  const response = output.split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  }).find(event => event.type === "response" && event.command === "get_commands");
  assert(response?.success, output);
  for (const name of ["read-aloud", "vorlesen", "discuss", "discuss-settings", "discuss-browser", "besprechen"]) {
    assert(response.data.commands.some(command => command.source === "extension" && command.name === name), output);
  }
  console.log("Packed extension registers its commands in Pi.");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
