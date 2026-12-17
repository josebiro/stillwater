// Checks that a recording which never finished can still be saved as a meeting
// from the live transcript on disk. No speech model, audio fixture or GPU is needed,
// unless STILLWATER_CHECK_WHISPER_MODEL names a local Whisper model to exercise too.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { captureSpool, readCaptureTranscript } from "./capture-spool.ts";
import { finishedCaptureSegments, recoverCapturedMeeting, setRecognitionModel } from "./import-meeting.ts";
import { createMeeting, fileableContexts, openMeeting } from "./vault.ts";

const root = process.cwd();
const work = await mkdtemp(join(root, ".vault-check-"));
const spoolRoot = join(work, "spool");
const vault = join(work, "vault");
await mkdir(spoolRoot);
await mkdir(vault);
const frame = new Int16Array(2048);
const line = (source: "microphone" | "system", startMs: number, text: string) =>
  ({ id: randomUUID(), source, startMs, endMs: startMs + 400, text, engine: "moonshine", model: "fixture" });

// A recording that stopped without being finished: audio and two transcript lines on disk.
async function interruptedCapture(lines = 2) {
  const spool = await captureSpool(spoolRoot);
  for (let index = 0; index < 9; index++) await spool.append(index * frame.length, [frame, frame]);
  if (lines) void spool.transcribe(line("system", 600, "Second line."));
  if (lines) await spool.transcribe(line("microphone", 100, "First line."));
  await spool.release();
  return spool;
}
const details = { title: "Recovered fixture", notes: "Notes typed during the meeting.", language: "en",
  participants: ["Morgan"], filing: "project: Recovery" };
const audio = (bundle: string) => stat(join(bundle, "audio")).then(() => true, () => false);

try {
  setRecognitionModel(join(work, "no-whisper-model"));

  // Free text in the Contexts box never stops a save: a missing colon is repaired,
  // and a line that is not a context moves to the end of the notes.
  const loose = fileableContexts("project Revelara\nTalking about the agreement\n\ntopic: Pricing", "Typed notes.");
  assert.equal(loose.filing, "project: Revelara\ntopic: Pricing");
  assert.deepEqual(loose.skipped, ["Talking about the agreement"]);
  assert.equal(loose.notes, "Typed notes.\n\nNot filed as a context: Talking about the agreement\n");
  assert.deepEqual(fileableContexts("project: Launch", "Typed notes."),
    { filing: "project: Launch", skipped: [], notes: "Typed notes." });
  assert.equal(fileableContexts(undefined, "").filing, "");
  assert.equal(fileableContexts("person: " + "x".repeat(101), "").notes.startsWith("Not filed as a context: person"), true);
  const looseVault = join(work, "loose-vault");
  await mkdir(looseVault);
  const filed = await openMeeting(looseVault, await createMeeting(looseVault, "Loose filing", loose.notes,
    [line("microphone", 100, "First line.")], [], [], false, undefined, loose.filing));
  assert.deepEqual(filed.metadata.contexts.map((context) => context.name), ["Revelara", "Pricing"]);
  assert.match(filed.notes, /Not filed as a context: Talking about the agreement/);

  // A whole live transcript is saved without Whisper, and progress is reported.
  let capture = await interruptedCapture();
  const steps: string[] = [];
  let meeting = await recoverCapturedMeeting(root, vault, spoolRoot, capture.directory, details, (text) => steps.push(text));
  assert.deepEqual(meeting.segments.map((segment) => segment.text), ["First line.", "Second line."]);
  assert.equal(meeting.partialTranscript, false);
  assert.match(meeting.notes, /Notes typed during the meeting/);
  assert.deepEqual(meeting.metadata.participants, ["Morgan"]);
  assert.equal(meeting.metadata.contexts[0].name, "Recovery");
  assert.equal(await audio(meeting.bundle), false);
  assert.deepEqual(steps, ["Saving the recovered meeting."]);

  // A transcript that stopped early is still saved, marked incomplete, with its audio.
  capture = await interruptedCapture();
  await capture.interrupted();
  meeting = await recoverCapturedMeeting(root, vault, spoolRoot, capture.directory, details);
  assert.equal(meeting.segments.length, 2);
  assert.equal(meeting.partialTranscript, true);
  assert.equal(await audio(meeting.bundle), true);

  // The transcript is saved even when the audio is gone.
  capture = await interruptedCapture();
  await unlink(join(capture.directory, "system.wav"));
  meeting = await recoverCapturedMeeting(root, vault, spoolRoot, capture.directory, details);
  assert.equal(meeting.segments.length, 2);
  assert.equal(await audio(meeting.bundle), false);

  // With neither a transcript nor a model there is nothing to save, and the audio is left alone.
  capture = await interruptedCapture(0);
  await assert.rejects(recoverCapturedMeeting(root, vault, spoolRoot, capture.directory, details),
    /Local Whisper model is unavailable/);
  assert.equal((await stat(join(capture.directory, "microphone.wav"))).size, 44 + 9 * frame.byteLength);

  // Finishing a recording whose live recognition died falls back to the saved lines.
  capture = await interruptedCapture();
  const tracks = (["microphone", "system"] as const).map((source) => ({ source, path: join(capture.directory, source + ".wav") }));
  let finished = await finishedCaptureSegments(root, capture.directory, tracks, "en");
  assert.equal(finished.segments.length, 2);
  assert.equal(finished.partialTranscript, true);
  const live = [line("system", 0, "Live line.")];
  finished = await finishedCaptureSegments(root, capture.directory, tracks, "en", live);
  assert.deepEqual(finished, { segments: live, partialTranscript: false });
  assert.equal((await readCaptureTranscript(capture.directory)).segments.length, 2);

  assert.equal((await readdir(join(vault, "meetings", String(new Date().getUTCFullYear())))).length, 3);
  console.log("Unfinished recordings were saved from the live transcript on disk.");

  const whisper = process.env.STILLWATER_CHECK_WHISPER_MODEL;
  if (whisper) {
    // With a model, a whole live transcript is still used as it is, and Whisper
    // runs on both tracks only for a recording that has no saved lines.
    setRecognitionModel(whisper);
    capture = await interruptedCapture();
    await capture.interrupted();
    meeting = await recoverCapturedMeeting(root, vault, spoolRoot, capture.directory, details);
    assert.deepEqual(meeting.segments.map((segment) => segment.engine), ["moonshine", "moonshine"]);
    assert.equal(meeting.partialTranscript, true);
    capture = await interruptedCapture();
    assert.equal((await finishedCaptureSegments(root, capture.directory, [], "en")).segments[0].engine, "moonshine");
    capture = await interruptedCapture(0);
    const whisperSteps: string[] = [];
    meeting = await recoverCapturedMeeting(root, vault, spoolRoot, capture.directory, details, (text) => whisperSteps.push(text));
    assert.equal(whisperSteps.length, 3);
    assert.match(whisperSteps[0], /microphone audio \(step 1 of 2\)/);
    assert.ok(meeting.segments.every((segment) => segment.engine?.startsWith("faster-whisper")));
    console.log("Whisper recovery ran on both tracks, and saved live lines were used without it.");
  }
} finally {
  await rm(work, { recursive: true, force: true });
}
