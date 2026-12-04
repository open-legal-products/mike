// Optional screen recordings of the packaged suites. With MIKE_E2E_VIDEO_DIR
// set, every window a suite opens through electron.launch is recorded to a
// .webm there; without it nothing here changes how a suite runs.
//
// Playwright finishes a recording when its window closes, so the launches a
// suite ends with app.close() leave a complete video. A launch ended by
// killWithoutCleanup (a simulated power cut) gets no clean close: its file
// may be cut short or missing, and is listed as such.
import { existsSync } from "node:fs";
import path from "node:path";

const directory = process.env.MIKE_E2E_VIDEO_DIR ? path.resolve(process.env.MIKE_E2E_VIDEO_DIR) : null;
// The window's default size (desktop/src/main.js), so frames are not scaled.
const SIZE = { width: 1280, height: 860 };
const launches = [];

/** Extra electron.launch options: none unless recording is on. */
export function videoOptions() {
  return directory ? { recordVideo: { dir: directory, size: SIZE } } : {};
}

/** Keep track of a launch's window recordings, to list them at the end. */
export function recordLaunch(app) {
  if (!directory) return app;
  const launch = { app, videos: new Set(), killed: false };
  const add = (page) => {
    const video = page.video();
    if (video) launch.videos.add(video);
  };
  app.windows().forEach(add);
  app.on("window", add);
  launches.push(launch);
  return app;
}

/** The launch ended without a clean close; its recording may be incomplete. */
export function markKilled(app) {
  const launch = launches.find((entry) => entry.app === app);
  if (launch) launch.killed = true;
}

/** Print where each launch's recording is. Call after the last app has closed. */
export async function printVideos() {
  if (!directory) return;
  console.log(`Videos (${directory}):`);
  for (const [index, launch] of launches.entries()) {
    for (const video of launch.videos) {
      const file = await video.path().catch(() => null);
      if (launch.killed) {
        console.log(`  launch ${index + 1}: ${file && existsSync(file) ? file : "no file"} (app was killed; the video may be cut short)`);
      } else {
        console.log(`  launch ${index + 1}: ${file ?? "no file"}`);
      }
    }
    if (launch.videos.size === 0) console.log(`  launch ${index + 1}: no window was recorded`);
  }
}

export function isRecording() {
  return directory !== null;
}
