import type { Readable } from "node:stream";
import JSZip from "jszip";
import { ExtractionLimitError } from "./limits";

const MAX_ENTRIES = 1000;

/**
 * Refuse an archive that expands past `maxExpandedBytes`. Counts the bytes
 * actually decompressed: the sizes a ZIP declares in its central directory
 * cannot establish a limit for a forged archive.
 */
export async function assertZipExpansionWithin(bytes: Buffer, maxExpandedBytes: number): Promise<void> {
  if (!Number.isFinite(maxExpandedBytes) || maxExpandedBytes <= 0) {
    throw new ExtractionLimitError("no expansion budget was given");
  }
  const zip = await JSZip.loadAsync(bytes);
  const entries = Object.values(zip.files);
  if (entries.length > MAX_ENTRIES) throw new ExtractionLimitError("too many zip entries");
  let expanded = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    await new Promise<void>((resolve, reject) => {
      const stream = entry.nodeStream("nodebuffer") as Readable;
      stream.on("data", (chunk: Buffer) => {
        expanded += chunk.byteLength;
        if (expanded > maxExpandedBytes) {
          stream.pause();
          stream.destroy();
          reject(new ExtractionLimitError("expanded archive too large"));
        }
      });
      stream.on("error", reject);
      stream.on("end", resolve);
    });
  }
}
