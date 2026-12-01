import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import type { FailureKind, TokenKey } from "./stats";

export type FailureRecord = {
  ts: string;
  channelIndex: number;
  channelId?: string;
  token: TokenKey;
  receiverIndex: number;
  kind: FailureKind;
  httpStatus?: number;
  reason: string;
  localBalance: string;
  charged: string;
  maxClaimableSent?: string;
  channelState?: Record<string, unknown>;
};

const MAX_BUFFERED_LINES = 4096;

/**
 * Persists one bounded, signature-free record per failed paid operation using an async stream
 * with a bounded memory queue so failure bursts do not block the event loop.
 */
export class StressFailureRecorder {
  readonly path: string;
  private readonly stream: WriteStream;
  private readonly queue: string[] = [];
  private draining = false;
  private closed = false;
  private droppedCount = 0;

  /**
   * Creates a timestamped failure log in the report directory.
   *
   * @param reportDir - Directory for stress artifacts.
   */
  constructor(reportDir: string) {
    mkdirSync(reportDir, { recursive: true });
    this.path = join(reportDir, `stress-failures-${Date.now()}.ndjson`);
    this.stream = createWriteStream(this.path, { flags: "a" });
    this.stream.on("drain", () => {
      this.draining = false;
      this.flushQueue();
    });
    this.stream.on("error", () => {
      this.closed = true;
    });
  }

  /**
   * Returns how many failure records were dropped because the async queue filled.
   *
   * @returns Dropped record count.
   */
  get dropped(): number {
    return this.droppedCount;
  }

  /**
   * Enqueues one failure record for asynchronous writing.
   *
   * @param record - Signature-free failure details.
   */
  write(record: FailureRecord): void {
    if (this.closed) {
      this.droppedCount += 1;
      return;
    }
    const line = `${JSON.stringify(record)}\n`;
    if (this.draining) {
      if (this.queue.length >= MAX_BUFFERED_LINES) {
        this.droppedCount += 1;
        return;
      }
      this.queue.push(line);
      return;
    }
    if (!this.stream.write(line)) {
      this.draining = true;
    }
  }

  /**
   * Flushes any queued records and closes the underlying file stream.
   *
   * @returns Resolves once the stream has finished flushing.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.flushQueue();
    await new Promise<void>(resolve => {
      this.stream.end(() => resolve());
    });
  }

  /**
   * Drains queued lines into the stream until backpressure resumes or the queue empties.
   */
  private flushQueue(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (!this.stream.write(next)) {
        this.draining = true;
        return;
      }
    }
  }
}
