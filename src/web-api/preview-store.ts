import { randomBytes } from "node:crypto";
import { unlink } from "node:fs/promises";

export type WebPreviewRecord = {
  id: string;
  ownerUserId: string;
  outputPath: string;
  attachmentName: string;
  label: string;
  quoteText: string;
  cueStartSeconds: number;
  expiresAt: number;
};

export class WebPreviewStore {
  private readonly previews = new Map<string, WebPreviewRecord>();

  constructor(private readonly ttlMs: number) {}

  create(
    input: Omit<WebPreviewRecord, "id" | "expiresAt">,
    now = Date.now(),
  ): WebPreviewRecord {
    const id = randomBytes(16).toString("hex");
    const record: WebPreviewRecord = {
      ...input,
      id,
      expiresAt: now + this.ttlMs,
    };
    this.previews.set(id, record);
    return record;
  }

  get(id: string, now = Date.now()): WebPreviewRecord | null {
    const record = this.previews.get(id);
    if (!record) return null;
    if (record.expiresAt <= now) {
      void this.delete(id);
      return null;
    }
    return record;
  }

  async delete(id: string): Promise<void> {
    const record = this.previews.get(id);
    if (!record) return;
    this.previews.delete(id);
    await unlink(record.outputPath).catch(() => undefined);
  }
}
