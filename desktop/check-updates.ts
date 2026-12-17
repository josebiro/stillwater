import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRelease, downloadUpdate, installerCommand, discardOldDownloads } from "./update-check.ts";

const controller = new AbortController();
const { signal } = controller;
const bytes = Buffer.from("sample");
const digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
const assets = ["Stillwater-Setup-x64.exe", "Stillwater-CUDA-x64.zip"]
  .map(name => ({ name, size: bytes.length, digest, state: "uploaded" }));
const release = { tag_name: "v0.2.1", prerelease: false, draft: false, assets };
const check = (version: string, data = release) => checkRelease(version, signal, async url => {
  assert.equal(url, "https://api.github.com/repos/josebiro/stillwater/releases/latest");
  return Response.json(data);
});
assert.equal(await check("0.2.1"), null);
assert.equal(await check("0.10.0"), null);
assert.ok(await check("0.2.9", { ...release, tag_name: "v0.2.10" }));
await assert.rejects(check("0.2.0", { ...release, prerelease: true }));
await assert.rejects(check("0.2.0", { ...release, draft: true }));
await assert.rejects(check("0.2.0", { ...release, tag_name: "v1.0.0/other" }));
await assert.rejects(check("0.2.0", { ...release, assets: assets.slice(1) }));
await assert.rejects(check("0.2.0", { ...release, assets: assets.map(a => ({ ...a, digest: "" })) }));
await assert.rejects(checkRelease("0.2.0", signal, async () => new Response(null,{ status: 403 })), /403/);
const update = await check("0.2.0");
assert.ok(update);
const parent = await mkdtemp(join(tmpdir(), "Stillwater test "));
try {
  const urls = [];
  let progress = 0;
  const directory = await downloadUpdate(update, parent, signal, fraction => { progress = fraction; }, async url => {
    urls.push(url);
    return new Response(bytes);
  });
  assert.deepEqual(urls, assets.map(a => "https://github.com/josebiro/stillwater/releases/download/v0.2.1/" + a.name));
  assert.equal(progress, 1);
  const staged = { update, directory };
  assert.deepEqual(await installerCommand(staged, true), {
    execPath: join(directory, assets[0].name), args: ["/S", "/SWUPDATE", "/SWRESTART"],
  });
  assert.deepEqual((await installerCommand(staged, false)).args, ["/S", "/SWUPDATE"]);
  await writeFile(join(directory, assets[1].name), "broken");
  await assert.rejects(installerCommand(staged, true), /changed/);
  await discardOldDownloads(parent);
  for (const bad of ["broken", "short", "too long"]) {
    await assert.rejects(downloadUpdate(update, parent, signal, () => {}, async url =>
      new Response(String(url).endsWith(".zip") ? bad : bytes)));
    assert.deepEqual(await readdir(parent), []);
  }
  await assert.rejects(downloadUpdate(update, parent, signal, () => controller.abort(), async () => new Response(bytes)));
  assert.deepEqual(await readdir(parent), []);
  console.log("GitHub versions, release assets, integrity, cancellation, cleanup and installer arguments passed.");
} finally {
  await rm(parent, { recursive: true, force: true });
}
