import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

// Build only from local sources. Leave Live, Cargo's checkout and licensed resources untouched.
if (process.argv.length !== 5) throw Error("Expected Live source, VoiceKey source and a new output directory");
const [live, voicekey, output] = process.argv.slice(2).map(path => resolve(path));
const revision = "55a023969d5184af94d31608595e5ff8dc3813df";
const source = join(voicekey, "Sources/CHanbao");
const shims = await readFile(join(source, "shims.c"), "utf8");
if (createHash("sha256").update(shims).digest("hex") !== "207999a4008bcd7b48b782aa6926408d58e22f241f0e4499af5be1cac771dfdf")
  throw Error("Unsupported VoiceKey probe implementation");
const manifest = await readFile(join(live, "Cargo.toml"), "utf8");
const lock = await readFile(join(live, "Cargo.lock"), "utf8");
if (!manifest.includes(revision) || !lock.includes("#" + revision)) throw Error("Unsupported Live dependency");

const dir = await mkdtemp(join(dirname(output), ".meeting-build-"));
try {
  const app = join(dir, "app");
  const runtime = join(dir, "runtime");
  await mkdir(app);
  await mkdir(runtime, { mode: 0o700 });
  await cp(join(live, "src"), join(app, "src"), { recursive: true });
  await cp(join(voicekey, "crates/hanbao"), join(dir, "crates/hanbao"), { recursive: true });
  await cp(source, join(dir, "Sources/CHanbao"), { recursive: true });
  await writeFile(join(dir, "Cargo.toml"), '[workspace]\nresolver="2"\nmembers=["crates/hanbao"]\nexclude=["app"]\n[workspace.package]\nversion="1.3.0"\nedition="2021"\n');
  await writeFile(join(app, "Cargo.toml"), manifest.replace(/^voicekey-hanbao = .*$/m, 'voicekey-hanbao = { path = "../crates/hanbao" }'));
  await writeFile(join(app, "Cargo.lock"), lock.replace(/^source = "git\+https:\/\/github.com\/anyshu\/voicekey\?.*"\n/m, ""));
  // Each probe writes one byte to an empty pipe. No shared descriptors, accumulated bytes or cross-thread reads.
  await writeFile(join(dir, "Sources/CHanbao/shims.c"), shims.replace(/static int g_probe_fd = -1;[\s\S]*?\n}/, `static int probe_str(const char* p) {
    int fds[2];
    if (!p || pipe(fds) < 0) return 0;
    int valid = write(fds[1], p, 1) == 1;
    close(fds[1]);
    close(fds[0]);
    return valid;
}`));
  const target = join(dir, "target");
  execFileSync("cargo", ["build", "--release", "--frozen", "--target-dir", target], { cwd: app, stdio: "inherit" });
  const binary = join(runtime, "voicekey");
  await copyFile(join(target, "release/paseo-live"), binary);
  await symlink(join(live, "bin/offline"), join(runtime, "offline"));
  execFileSync(binary, ["--check"], { timeout: 25000, stdio: "ignore" });
  await rename(runtime, output);
} finally {
  await rm(dir, { recursive: true, force: true });
}
