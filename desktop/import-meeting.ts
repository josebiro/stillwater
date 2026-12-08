import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, delimiter } from "node:path";
import { promisify } from "node:util";
import { createMeeting, openMeeting, saveTranscriptRevision, type Segment } from "./vault.ts";
import { requireLocalSpeechModel } from "./model-settings.ts";
import { captureKeepsRecording, readCaptureTranscript, recoverCapture } from "./capture-spool.ts";

const execute = promisify(execFile);
let selectedModel: string | undefined;

export function setRecognitionModel(path: string | undefined) {
  selectedModel = path;
}

export function recognitionRuntime(root: string) {
  const bundled = join(root, "python/python.exe");
  const python = process.env.STILLWATER_PYTHON ?? (existsSync(bundled) ? bundled : join(root, ".venv/Scripts/python.exe"));
  const model = selectedModel ?? process.env.STILLWATER_MODEL ?? join(root, ".probe/tiny.en");
  const cudaBins = ["cublas", "cudnn", "cuda_nvrtc"]
    .map((library) => join(root, existsSync(bundled) ? "python/Lib/site-packages/nvidia" : ".venv/Lib/site-packages/nvidia", library, "bin"))
    .filter(existsSync);
  const env = { ...process.env, HF_HUB_OFFLINE: "1" } as NodeJS.ProcessEnv;
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "Path";
  env[pathKey] = [...cudaBins, env[pathKey] ?? ""].join(delimiter);
  return { python, model, env };
}

export async function transcribe(root: string, audio: string, source: "imported" | "microphone" | "system", language = "en") {
  const { python, model, env } = recognitionRuntime(root);
  const output = await execute(python, [
    join(root, "tools/cuda_probe.py"), audio, await requireLocalSpeechModel(model), "--allow-empty", "--language", language,
  ], { env, windowsHide: true, timeout: 30 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 })
    .catch((error) => {
      let detail;
      try { detail = JSON.parse(error.stdout).error; } catch { /* No structured result. */ }
      throw new Error(detail ?? (error.killed ? "Transcription exceeded its time or output limit." : "Could not run local transcription. Check Python and model setup."));
    });
  const result = JSON.parse(output.stdout);
  return result.segments.map(
    (segment: { start: number; end: number; text: string }) => ({
      id: randomUUID(), source, startMs: Math.round(segment.start * 1000),
      endMs: Math.round(segment.end * 1000), text: segment.text,
      engine: `faster-whisper ${result.versions["faster-whisper"]}`, model: result.model_snapshot,
    }),
  );
}

export async function importMeeting(root: string, vault: string, audio: string, title: string, notes: string, language = "en",
  participants: string[] = [], calendarEvent?: { id: string; start: string }, filing: unknown = "") {
  const bundle = await createMeeting(vault, title, notes, await transcribe(root, audio, "imported", language),
    [], participants, false, calendarEvent, filing);
  return { bundle, ...await openMeeting(vault, bundle) };
}

export async function saveCapturedMeeting(root: string, vault: string,
  tracks: { path: string; source: "microphone" | "system" }[], title: string, notes: string, language = "en",
  keepRecording = false, participants: string[] = [], calendarEvent?: { id: string; start: string }, filing: unknown = "") {
  const segments = [];
  for (const track of tracks) segments.push(...await transcribe(root, track.path, track.source, language));
  segments.sort((left, right) => left.startMs - right.startMs);
  const bundle = await createMeeting(vault, title.trim() || "Untitled meeting", notes, segments,
    keepRecording ? tracks : [], participants, false, calendarEvent, filing);
  return { bundle, ...await openMeeting(vault, bundle) };
}

// The transcript for a recording that has just stopped. Lines from live recognition
// are never replaced: when it did not finish, the lines it saved to the capture folder
// are used and the transcript is marked partial. Whisper runs only when there are none.
export async function finishedCaptureSegments(root: string, directory: string,
  tracks: { path: string; source: "microphone" | "system" }[], language: string, liveSegments?: Segment[]) {
  if (liveSegments) return { segments: liveSegments, partialTranscript: false };
  const saved = (await readCaptureTranscript(directory)).segments;
  if (saved.length) return { segments: saved, partialTranscript: true };
  const segments = [];
  for (const track of tracks) segments.push(...await transcribe(root, track.path, track.source, language));
  return { segments: segments.sort((left, right) => left.startMs - right.startMs), partialTranscript: false };
}

// Saves an unfinished capture as a meeting. The live transcript saved while recording
// is always used when there is one, and marked partial if live recognition stopped
// before the recording did. Whisper transcribes the audio only when no lines were saved.
export async function recoverCapturedMeeting(root: string, vault: string, spoolRoot: string, directory: string,
  details: { title: string; notes: string; language?: string; participants?: string[];
    calendarEvent?: { id: string; start: string }; filing?: unknown },
  progress: (text: string) => void = () => {}) {
  const saved = await readCaptureTranscript(directory);
  const modelError = await requireLocalSpeechModel(recognitionRuntime(root).model).then(() => undefined, (error) => error);
  if (modelError && !saved.segments.length) throw modelError;
  const tracks = await recoverCapture(spoolRoot, directory).catch((error) => {
    // The transcript matters more than the audio: save it even when the audio is gone or damaged.
    if (!saved.segments.length) throw error;
    return [];
  });
  const segments = saved.segments;
  if (!segments.length) {
    for (const [index, track] of tracks.entries()) {
      progress(`Transcribing the ${track.source} audio (step ${index + 1} of ${tracks.length}). A long recording takes several minutes.`);
      segments.push(...await transcribe(root, track.path, track.source, details.language));
    }
    segments.sort((left, right) => left.startMs - right.startMs);
  }
  progress("Saving the recovered meeting.");
  const partialTranscript = !saved.complete;
  // An incomplete transcript keeps its audio, so the meeting can be refined later.
  const keepAudio = tracks.length > 0 && (partialTranscript || await captureKeepsRecording(directory));
  const bundle = await createMeeting(vault, details.title.trim() || "Untitled meeting", details.notes, segments,
    keepAudio ? tracks : [], details.participants, false, details.calendarEvent, details.filing ?? "");
  return { bundle, partialTranscript, ...await openMeeting(vault, bundle) };
}

export async function refineMeeting(root: string, vault: string, bundle: string, language: string) {
  const meeting = await openMeeting(vault, bundle);
  if (meeting.metadata.recordings?.length !== 2) throw new Error("This meeting has no retained recording.");
  const folder = join(bundle, "audio");
  if (!(await lstat(folder).catch(() => null))?.isDirectory()) throw new Error("The retained audio folder is missing.");
  const tracks = ["microphone", "system"].map((source) => ({ source, path: join(folder, source + ".wav") }));
  for (const { path } of tracks) {
    if (!(await lstat(path).catch(() => null))?.isFile()) throw new Error("A retained audio track is missing.");
  }
  const segments = [];
  for (const { source, path } of tracks) segments.push(...await transcribe(root, path, source as "microphone" | "system", language));
  segments.sort((a, b) => a.startMs - b.startMs);
  return await saveTranscriptRevision(vault, bundle, meeting.metadata.transcriptRevision, segments);
}
