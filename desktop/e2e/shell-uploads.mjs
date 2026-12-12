// Send the selected Files to the loopback workspace and verify what arrived,
// including folder paths and binary bytes. All files are generated for this run.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { selectWindowsFile } from "./windows-picker.mjs";

const received = new Map();
export function receiveUpload(request, response) {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const name = new URL(request.url, "http://localhost").searchParams.get("name");
    received.set(name, Buffer.concat(chunks));
    response.writeHead(204).end();
  });
}

export async function checkShellUploads(app, page, root) {
  const files = new Map([
    ["Case summary.txt", Buffer.from("First document")],
    ["Exhibit.bin", Buffer.from([0, 1, 128, 255])],
    ["Evidence/Index.txt", Buffer.from("Index")],
    ["Evidence/Inbox/資料.txt", Buffer.from("Second document")],
  ]);
  for (const [name, bytes] of files) {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }

  async function upload(selector, expected) {
    received.clear();
    await page.locator(selector).evaluate(async (input) => {
      for (const file of input.files) {
        const name = file.webkitRelativePath || file.name;
        const response = await fetch("/upload?name=" + encodeURIComponent(name), { method: "POST", body: file });
        if (!response.ok) throw new Error("Upload failed");
      }
    });
    assert.deepEqual(received, new Map(expected.map((name) => [name, files.get(name)])));
    console.log("Verified upload", selector);
  }

  const first = path.join(root, "Case summary.txt");
  if (process.platform === "win32") {
    await selectWindowsFile(app, page, "#single", first);
  } else {
    await page.locator("#single").setInputFiles(first);
  }
  await upload("#single", ["Case summary.txt"]);
  await page.locator("#multiple").setInputFiles([first, path.join(root, "Exhibit.bin")]);
  await upload("#multiple", ["Case summary.txt", "Exhibit.bin"]);
  await page.locator("#folder").setInputFiles(path.join(root, "Evidence"));
  await upload("#folder", ["Evidence/Index.txt", "Evidence/Inbox/資料.txt"]);
  console.log("Shell uploads preserved file names, nested Unicode paths and bytes.");
}
