import { app, contentTracing, dialog, Menu, nativeImage, Tray, type BrowserWindow } from "electron";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { existsSync } from "node:fs";
import { checkRelease, discardOldDownloads, downloadUpdate, installerCommand, prepareCache, type StagedUpdate } from "./update-check.ts";

export function stillwaterIcon() {
  const size = 24;
  const pixels = Buffer.alloc(size * size * 4);
  for (let band = 0; band < 3; band++) {
    const width = [17, 21, 14][band];
    for (let x = 0; x < width; x++) {
      const left = 2 + x;
      const top = 6 + band * 5 - Math.floor(x / 8);
      for (let y = top; y < top + 3; y++) {
        pixels.set([238, 168, 225, 255], (y * size + left) * 4);
      }
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size });
}

export async function recordPerformanceTrace(folder: string) {
  await mkdir(folder, { recursive: true });
  await contentTracing.startRecording({ included_categories: ["toplevel", "disabled-by-default-toplevel.flow"] });
  await setTimeout(10000);
  return await contentTracing.stopRecording(join(folder, `performance-${randomUUID()}.pftrace`));
}

export function installTray(window: BrowserWindow, prepareExit: (updateOnly: boolean) => Promise<boolean>, enableUpdates = false) {
  const tray = new Tray(stillwaterIcon());
  tray.setToolTip("Stillwater");
  let tracing = false;
  let quitting = false;
  let preparingExit = false;
  let updateStatus = "Updates haven’t been checked";
  let checking: AbortController | undefined;
  let staged: StagedUpdate | undefined;
  let lastCheck = 0;
  const cache = join(app.getPath("userData"), "updates");
  const installed = enableUpdates && app.isPackaged && existsSync(join(dirname(process.execPath), "Uninstall.exe"));
  const cleanup = installed ? discardOldDownloads(cache).catch(console.error) : Promise.resolve();
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  function show(view?: "editor" | "settings" | "question") {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (view) window.webContents.send("tray:navigate", view);
  }
  async function trace() {
    if (tracing) return;
    tracing = true;
    try {
      const folder = join(app.getPath("userData"), "diagnostics");
      const path = await recordPerformanceTrace(folder);
      show();
      await dialog.showMessageBox(window, { message: "Performance trace saved locally", detail: path });
    } catch (error) {
      show();
      await dialog.showMessageBox(window, { type: "error", message: "Could not save performance trace", detail: String(error) });
    } finally {
      tracing = false;
    }
  }
  async function exit(restart: boolean, updateOnly = false) {
    if (preparingExit || quitting) return;
    preparingExit = true;
    try {
      let command;
      if (staged) {
        try {
          command = await installerCommand(staged, restart);
        } catch (error) {
          staged = undefined;
          updateStatus = "Update verification failed";
          tray.setToolTip("Stillwater · " + updateStatus);
          refreshMenu();
          if (updateOnly) throw error;
          // A failed update must never trap the user in the app.
          console.error(error);
        }
      }
      if (tracing || !(await prepareExit(updateOnly))) {
        show();
        await dialog.showMessageBox(window, { message: updateOnly ? "Update ready. Finish the current operation first. Stillwater will update when you exit." : "Finish the current operation before closing Stillwater." });
        return;
      }
      window.webContents.session.flushStorageData();
      quitting = true;
      checking?.abort();
      if (command || restart) {
        // Electron starts Setup only after the current process exits.
        if (command) app.relaunch(command);
        else app.relaunch();
        app.releaseSingleInstanceLock();
        app.exit(0);
      } else app.quit();
    } catch (error) {
      quitting = false;
      show();
      await dialog.showMessageBox(window, {
        type: "error", message: updateOnly ? "Could not install update" : "Could not close Stillwater", detail: String(error),
      });
    } finally {
      preparingExit = false;
    }
  }

  async function offerRestart() {
    if (!staged || preparingExit || quitting) return;
    show();
    const { response } = await dialog.showMessageBox(window, {
      message: "Stillwater v" + staged.update.version + " is ready",
      detail: "Restart now to install, or keep working and Stillwater will update when you exit.",
      buttons: ["Restart and update", "Later"], cancelId: 1, defaultId: 1,
    });
    if (response === 0 && staged) await exit(true, true);
  }
  async function checkUpdates(manual = true) {
    if (checking || preparingExit || quitting) return;
    if (!manual && Date.now() - lastCheck < 60 * 60 * 1000) return;
    lastCheck = Date.now();
    if (staged) {
      if (manual) await offerRestart();
      return;
    }
    const controller = checking = new AbortController();
    const { signal } = controller;
    const status = (text: string) => {
      if (quitting || updateStatus === text) return;
      updateStatus = text;
      tray.setToolTip("Stillwater · " + text);
      refreshMenu();
    };
    try {
      status("Checking GitHub…");
      const update = await checkRelease(app.getVersion(), signal);
      if (!update) {
        status("Stillwater is up to date");
        if (manual) {
          show();
          await dialog.showMessageBox(window, { message: updateStatus, detail: "Installed version " + app.getVersion() });
        }
        return;
      }
      if (!installed) throw new Error("Automatic updates require an installed copy of Stillwater.");
      status("Update available · v" + update.version);
      if (manual) {
        show();
        const size = (update.total / 1024 ** 3).toFixed(1);
        const { response } = await dialog.showMessageBox(window, {
          message: "Update to Stillwater v" + update.version + "?",
          detail: "Download " + size + " GB in the background and install when you exit. You can keep working.",
          buttons: ["Download update", "Later"], cancelId: 1,
        });
        if (response !== 0) return;
      }
      await cleanup;
      await prepareCache(cache, update);
      let percent = -1;
      const directory = await downloadUpdate(update, cache, signal, fraction => {
        if (quitting || percent === Math.floor(fraction * 100)) return;
        percent = Math.floor(fraction * 100);
        status("Downloading v" + update.version + " · " + percent + "%");
        if (manual) window.setProgressBar(fraction);
      });
      staged = { update, directory };
      status("v" + update.version + " ready · installs on exit");
      if (manual) await offerRestart();
    } catch (error) {
      if (quitting) return;
      status(signal.aborted ? "Update cancelled" : "Update failed · retry later");
      if (manual && !signal.aborted) {
        show();
        await dialog.showMessageBox(window, { type: "error", message: "Could not update Stillwater", detail: String(error) });
      }
    } finally {
      checking = undefined;
      if (!quitting && !window.isDestroyed()) {
        window.setProgressBar(-1);
        refreshMenu();
      }
    }
  }
  function refreshMenu() {
    const menu = Menu.buildFromTemplate([
    { label: "Open Stillwater", click: () => show() },
    { id: "new-note", label: "New Note", click: () => show("editor") },
    { label: "Bring this up with…", click: () => show("question") },
    { id: "settings", label: "Settings", click: () => show("settings") },
    { type: "separator" },
    { label: `Stillwater v${app.getVersion()}`, enabled: false },
    { label: updateStatus, enabled: false },
    { label: checking ? "Cancel update" : "Check for updates…", visible: !staged,
      click: () => checking ? checking.abort() : void checkUpdates() },
    { label: "Troubleshooting", submenu: [{ label: "Record Performance Trace (10s)", click: () => void trace() }] },
    { type: "separator" },
    { label: "Hide window", click: () => window.hide() },
    { id: "restart", label: staged ? "Restart and update…" : "Restart Stillwater", click: () => staged ? void offerRestart() : void exit(true) },
    { id: "exit", label: staged ? "Update and exit Stillwater" : "Exit Stillwater", click: () => void exit(false) },
    ]);
    tray.setContextMenu(menu);
    return menu;
  }
  const menu = refreshMenu();
  tray.on("click", () => show());
  const automatic = () => void checkUpdates(false);
  const startup = installed ? globalThis.setTimeout(automatic, 30000) : undefined;
  const periodic = installed ? setInterval(automatic, 12 * 60 * 60 * 1000) : undefined;
  window.once("closed", () => {
    quitting = true;
    checking?.abort();
    clearTimeout(startup);
    clearInterval(periodic);
    tray.destroy();
  });
  return { tray, menu };
}
