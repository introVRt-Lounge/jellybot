import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebPreviewStore } from "../src/web-api/preview-store.ts";

describe("WebPreviewStore.reapExpired", () => {
  test("deletes expired files without another download", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jellybot-preview-"));
    const path = join(dir, "clip.mp4");
    await writeFile(path, "fake");
    const store = new WebPreviewStore(1);
    const preview = store.create({
      ownerUserId: "u1",
      outputPath: path,
      attachmentName: "clip.mp4",
      label: "Movie",
      quoteText: "hi",
      cueStartSeconds: 1,
    }, 1000);
    expect(store.get(preview.id, 1000)).not.toBeNull();
    const removed = await store.reapExpired(2000);
    expect(removed).toBe(1);
    expect(store.get(preview.id, 2000)).toBeNull();
  });
});
