// Optional screen recordings of the packaged suites. With MIKE_E2E_VIDEO_DIR
// set, every window a suite opens is recorded to a .webm there; without it
// nothing here changes how a suite runs.
//
// Playwright's own recordVideo stops the packaged app from opening its
// window, so frames are taken from the page and encoded afterwards with the
// ffmpeg Playwright installs (npx playwright-core install ffmpeg). Frames are
// on disk as they are taken, so a launch ended by killWithoutCleanup still
// gets a video up to the kill.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const directory = process.env.MIKE_E2E_VIDEO_DIR ? path.resolve(process.env.MIKE_E2E_VIDEO_DIR) : null;
const FRAME_INTERVAL_MS = 250;
const launches = [];

function ffmpegBinary() {
  const base = process.platform === "win32"
    ? process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local")
    : path.join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache");
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(base, "ms-playwright");
  if (!existsSync(cache)) return null;
  for (const entry of readdirSync(cache).filter((name) => name.startsWith("ffmpeg-")).sort().reverse()) {
    const folder = path.join(cache, entry);
    const binary = readdirSync(folder).find((name) => name.startsWith("ffmpeg-"));
    if (binary) return path.join(folder, binary);
  }
  return null;
}

// Playwright's ffmpeg build reads frames only as a piped JPEG stream.
async function encode(ffmpeg, frames, file) {
  const encoder = spawn(ffmpeg, [
    "-y", "-loglevel", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", String(1000 / FRAME_INTERVAL_MS), "-i", "pipe:0",
    "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "40", "-pix_fmt", "yuv420p", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", file,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  let errors = "";
  encoder.stderr.on("data", (chunk) => { errors += chunk; });
  const exited = new Promise((resolve, reject) => {
    encoder.once("error", reject);
    encoder.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}: ${errors.trim()}`))));
  });
  encoder.stdin.on("error", () => {});
  for (const name of (await readdir(frames)).sort()) {
    if (!encoder.stdin.write(await readFile(path.join(frames, name)))) await new Promise((resolve) => encoder.stdin.once("drain", resolve));
  }
  encoder.stdin.end();
  await exited;
}

/** Kept for the launchers' spread; recording needs no launch option. */
export function videoOptions() {
  return {};
}

function recordWindow(launch, page) {
  const frames = path.join(directory, `.frames-${process.pid}-${launches.indexOf(launch) + 1}-${launch.windows.length + 1}`);
  const window = { frames, count: 0, stopped: false };
  launch.windows.push(window);
  window.done = (async () => {
    await mkdir(frames, { recursive: true });
    while (!window.stopped && !page.isClosed()) {
      const started = Date.now();
      try {
        const frame = await page.screenshot({ type: "jpeg", quality: 70, scale: "css", timeout: 5_000 });
        window.count += 1;
        await writeFile(path.join(frames, `${String(window.count).padStart(6, "0")}.jpg`), frame);
      } catch {
        // The page is navigating, closing, or gone; the next pass decides.
      }
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, FRAME_INTERVAL_MS - (Date.now() - started))));
    }
  })();
  page.once("close", () => { window.stopped = true; });
}

/** Record every window of a launch. */
export function recordLaunch(app) {
  if (!directory) return app;
  const launch = { app, windows: [], killed: false };
  launches.push(launch);
  app.windows().forEach((page) => recordWindow(launch, page));
  app.on("window", (page) => recordWindow(launch, page));
  app.process().once("exit", () => { for (const window of launch.windows) window.stopped = true; });
  return app;
}

/** The launch ended without a clean close; its recording stops at the kill. */
export function markKilled(app) {
  const launch = launches.find((entry) => entry.app === app);
  if (!launch) return;
  launch.killed = true;
  for (const window of launch.windows) window.stopped = true;
}

/** Encode and list each launch's recording. Call after the last app has closed. */
export async function printVideos() {
  if (!directory) return;
  const ffmpeg = ffmpegBinary();
  const suite = path.basename(process.argv[1] ?? "suite").replace(/\.e2e\.mjs$|\.mjs$/, "");
  console.log(`Videos (${directory}):`);
  for (const [index, launch] of launches.entries()) {
    for (const [windowIndex, window] of launch.windows.entries()) {
      window.stopped = true;
      await window.done;
      const label = `launch ${index + 1}${launch.windows.length > 1 ? ` window ${windowIndex + 1}` : ""}`;
      const frames = existsSync(window.frames) ? (await readdir(window.frames)).length : 0;
      if (frames < 2) {
        console.log(`  ${label}: no frames were recorded`);
      } else if (!ffmpeg) {
        console.log(`  ${label}: ${frames} frames in ${window.frames} (no ffmpeg; run npx playwright-core install ffmpeg)`);
        continue;
      } else {
        const file = path.join(directory, `${suite}-${index + 1}${launch.windows.length > 1 ? `-${windowIndex + 1}` : ""}.webm`);
        await encode(ffmpeg, window.frames, file);
        console.log(`  ${label}: ${file}${launch.killed ? " (ends where the app was killed)" : ""}`);
      }
      await rm(window.frames, { recursive: true, force: true });
    }
    if (launch.windows.length === 0) console.log(`  launch ${index + 1}: no window was recorded`);
  }
}

export function isRecording() {
  return directory !== null;
}
