/**
 * local-ai-release.test.mjs — Local AI builder (no secret leak),
 * version sync, CI release workflow, macOS entitlements, and
 * anti-tamper release signing/docs guards.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const { buildLocalAiInfo } = await import("../dist/local-ai.js");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const FPR = "ECF44331323480946DE8CA701DD0739257C2E032";

test("local AI builder: LM Studio/generic/HTTP/mcpo/examples, token never exposed", () => {
  const info = buildLocalAiInfo({
    bridgeCommand: { command: "/opt/My Bridge/instagram-bridge-core", args: [] },
    httpPort: 8788, secretTokenSet: true, settingsFolder: "/home/u/.config/bridge",
  });
  const lm = JSON.parse(info.lmStudioConfig);
  assert.equal(lm.mcpServers["instagram-bridge"].command, "/opt/My Bridge/instagram-bridge-core");
  assert.equal(lm.mcpServers["instagram-bridge"].env.IDLE_TIMEOUT_MINUTES, "1440");
  assert.equal(info.lmStudioConfigPath, "~/.lmstudio/mcp.json");
  const generic = JSON.parse(info.genericConfig);
  assert.equal(generic.mcpServers["instagram-bridge"].type, "stdio");
  assert.equal(info.http.url, "http://127.0.0.1:8788/mcp");
  assert.equal(info.http.dockerUrl, "http://host.docker.internal:8788/mcp");
  assert.match(info.http.authHeader, /Bearer <your MCP_SECRET_TOKEN>/);
  assert.match(info.http.secretTokenMasked, /never shown/);
  assert.match(info.http.envLines, /MCP_SECRET_TOKEN=/);
  assert.match(info.mcpoCommand, /^uvx mcpo --port 8000 --api-key /);
  assert.match(info.mcpoCommand, /"\/opt\/My Bridge\/instagram-bridge-core"/, "path with spaces quoted");
  assert.match(info.pythonExample, /MultiServerMCPClient/);
  assert.match(info.pythonExample, /ChatOllama/);
  assert.match(info.jsExample, /StdioClientTransport/);
  assert.doesNotMatch(JSON.stringify(info), /MCP_SECRET_TOKEN=[A-Za-z0-9]{8,}/, "no token value anywhere");
});

test("docs/GUI: local AI honesty, privacy, official-download-only, fingerprint", () => {
  const localAi = read("LOCAL-AI.md");
  assert.match(localAi, /LM Studio 0\.3\.17/);
  assert.match(localAi, /Open WebUI 0\.6\.31/);
  assert.match(localAi, /Ollama itself is \*\*not\*\* an MCP host|not an MCP host/);
  assert.match(localAi, /host\.docker\.internal/);
  for (const doc of ["README.md", "INSTALL.md", "SECURITY.md", "src/gui.ts", "installer-website/index.html"]) {
    const text = read(doc);
    assert.match(text, /Download only from official|official sources/, `${doc}: official-download wording`);
    assert.ok(text.includes(FPR), `${doc}: signing fingerprint`);
    assert.match(text, /TubeMarket/, `${doc}: TubeMarket official source`);
    assert.match(text, /VirusTotal/, `${doc}: VirusTotal guidance`);
  }
  const gui = read("src/gui.ts");
  assert.match(gui, /Local AI \/ your own agent/);
  assert.match(gui, /Privacy, plainly/);
  assert.match(gui, /relay sees the MCP request content/);
  assert.match(gui, /dropZone/);
  assert.match(gui, /Creator accounts/);
  assert.match(gui, /published_at/);
  assert.doesNotMatch(gui, /import a certificate into your (PC|computer) to silence/, "never cert-import instruction");
});

test("release workflow: icons, runners, Node 22, release job, mac packaged test, signing handoff", () => {
  const wf = read(".github/workflows/desktop.yml");
  assert.match(wf, /macos-15-intel/);
  assert.match(wf, /node-version: 22/);
  assert.match(wf, /Pillow>=10,<12/);
  assert.match(wf, /make-icons\.py/);
  assert.match(wf, /TARGET_TRIPLE: \$\{\{ matrix\.target \}\}/);
  assert.match(wf, /contents: write/);
  assert.match(wf, /sha256sum .* > SHA256SUMS/);
  assert.match(wf, /RELEASE-SIGNING-KEY\.asc/);
  assert.match(wf, /sign-release\.sh/);
  assert.match(wf, /Download only from official sources/);
  assert.match(wf, /Packaged-build test \(macOS DMG\)/);
  assert.match(wf, /allow-jit/);
  assert.match(wf, /hdiutil attach/);
  assert.doesNotMatch(wf, /GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}\n\s+with:\n\s+projectPath/, "no token in tauri step");
  const ent = read("desktop/src-tauri/entitlements.plist");
  assert.match(ent, /com\.apple\.security\.cs\.allow-jit/);
  const tauri = JSON.parse(read("desktop/src-tauri/tauri.conf.json"));
  assert.equal(tauri.bundle.macOS.signingIdentity, "-");
  assert.equal(tauri.bundle.macOS.entitlements, "entitlements.plist");
  assert.match(read("desktop/scripts/build-sidecar.mjs"), /--entitlements/);
  assert.match(read(".gitignore"), /\/release-test-\*\//);
  assert.match(read(".gitignore"), /\/FINAL-BUNDLE\.md/);
  assert.match(read("desktop/.gitignore"), /src-tauri\/icons/);
  assert.match(read("FINAL-BUNDLE.md"), /DO NOT PUSH/);
});

test("anti-tamper: public key matches fingerprint; sign script is local-only", () => {
  assert.ok(existsSync(new URL("../RELEASE-SIGNING-KEY.asc", import.meta.url)));
  const out = execFileSync("gpg", ["--show-keys", "--with-colons", "RELEASE-SIGNING-KEY.asc"],
    { cwd: new URL("..", import.meta.url), encoding: "utf8" });
  assert.ok(out.includes(FPR), "public key fingerprint matches docs");
  assert.match(read("RELEASE-SIGNING-KEY.asc"), /BEGIN PGP PUBLIC KEY BLOCK/);
  assert.doesNotMatch(read("RELEASE-SIGNING-KEY.asc"), /PRIVATE KEY/);
  const script = read("scripts/sign-release.sh");
  assert.match(script, /gh release download/);
  assert.match(script, /sha256sum -c SHA256SUMS/);
  assert.match(script, /--detach-sign/);
  assert.match(script, /gh release upload .*--clobber/);
  assert.match(script, /virustotal\.com\/gui\/file\//);
  assert.match(script, /\.private\/gnupg/);
  assert.doesNotMatch(script, /--export-secret|--export-options.*private/i, "never exports private key");
  execFileSync("bash", ["-n", "scripts/sign-release.sh"], { cwd: new URL("..", import.meta.url) });
});

test("version sync guard passes and rejects a mismatched tag", () => {
  execFileSync("node", ["scripts/check-versions.mjs"], { cwd: new URL("..", import.meta.url) });
  assert.throws(() => execFileSync("node", ["scripts/check-versions.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, EXPECTED_TAG: "v9.9.9" }, stdio: "pipe",
  }));
  for (const p of ["package.json", "backend/package.json", "desktop/package.json"]) {
    assert.equal(JSON.parse(read(p)).version, "1.1.4", p);
  }
});
