import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const repo = "josebiro/stillwater";
const files = ["Stillwater-Setup-x64.exe", "Stillwater-CUDA-x64.zip"];
const headers = { "User-Agent": "Stillwater-Windows-Updater" };

function parts(version: string) {
  if (!/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(version)) {
    throw new Error("Expected a stable Stillwater version such as 0.2.1.");
  }
  return version.split(".").map(Number);
}

type Asset = { name: string; size: number; digest: string; state: string };
type Release = { tag_name: string; draft: boolean; prerelease: boolean; assets: Asset[] };

export async function checkRelease(installed: string, signal: AbortSignal, request = fetch) {
  const response = await request(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { ...headers, Accept: "application/vnd.github+json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), redirect: "error",
  });
  if (!response.ok) throw new Error(`GitHub release check failed (HTTP ${response.status}). Try again later.`);
  const release: Release = await response.json();
  if (release.draft !== false || release.prerelease !== false || !release.tag_name?.startsWith("v")) {
    throw new Error("GitHub did not return a stable Stillwater release.");
  }
  const version = release.tag_name.slice(1);
  const current = parts(installed);
  const difference = parts(version).map((part, index) => part - current[index]).find(n => n !== 0);
  if (!difference || difference < 0) return null;
  const assets = files.map(name => {
    const asset = release.assets.find(item => item.name === name);
    if (!asset || asset.state !== "uploaded" || !Number.isSafeInteger(asset.size) ||
        asset.size <= 0 || asset.size > 4 * 1024 ** 3 || !/^sha256:[0-9a-f]{64}$/.test(asset.digest)) {
      throw new Error(`GitHub release v${version} is missing a verified copy of ${name}. Try again later.`);
    }
    return { name, size: asset.size, hash: asset.digest.slice(7),
      url: `https://github.com/${repo}/releases/download/v${version}/${name}` };
  });
  return { version, assets, total: assets.reduce((sum, asset) => sum + asset.size, 0) };
}

export type Update = NonNullable<Awaited<ReturnType<typeof checkRelease>>>;

export async function downloadUpdate(update: Update, parent: string, signal: AbortSignal,
    progress: (fraction: number) => void, request = fetch) {
  const directory = await mkdtemp(join(parent, "Stillwater-update-"));
  let downloaded = 0;
  try {
    for (const asset of update.assets) {
      const timeout = AbortSignal.timeout(60 * 60 * 1000);
      const combined = AbortSignal.any([signal, timeout]);
      const response = await request(asset.url, { headers, signal: combined });
      if (!response.ok || !response.body) throw new Error(`Could not download ${asset.name} (HTTP ${response.status}).`);
      const hash = createHash("sha256");
      let bytes = 0;
      await pipeline(response.body, async function* (source) {
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > asset.size) throw new Error(`Unexpected size for ${asset.name}.`);
          hash.update(chunk);
          downloaded += chunk.length;
          progress(downloaded / update.total);
          yield chunk;
        }
      }, createWriteStream(join(directory, asset.name), { flags: "wx" }), { signal: combined });
      if (bytes !== asset.size || hash.digest("hex") !== asset.hash) {
        throw new Error(`Verification failed for ${asset.name}. The update was discarded.`);
      }
    }
    signal.throwIfAborted();
    return directory;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export type StagedUpdate = { update: Update; directory: string };

export async function prepareCache(parent: string, update: Update) {
  await mkdir(parent, { recursive: true });
  const space = await statfs(parent);
  if (space.bavail * space.bsize < update.total + 512 * 1024 ** 2) {
    throw new Error("Free up space for the Stillwater update and try again.");
  }
}

export async function discardOldDownloads(parent: string) {
  for (const item of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
    if (item.isDirectory() && /^Stillwater-update-[a-zA-Z0-9]{6}$/.test(item.name)) {
      await rm(join(parent, item.name), { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

// Downloads can sit on disk for hours before the user exits. Verify them again
// against the digests kept in memory before scheduling any executable.
export async function installerCommand(staged: StagedUpdate, restart: boolean) {
  for (const asset of staged.update.assets) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(join(staged.directory, asset.name))) hash.update(chunk);
    if (hash.digest("hex") !== asset.hash) throw new Error(`The downloaded ${asset.name} changed. Check for updates again.`);
  }
  return { execPath: join(staged.directory, files[0]), args: restart ? ["/S", "/SWUPDATE", "/SWRESTART"] : ["/S", "/SWUPDATE"] };
}
