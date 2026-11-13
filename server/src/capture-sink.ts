import { openSync, realpathSync, write, fsync, close } from "fs";
import { basename, dirname, join, resolve } from "path";
import { log } from "./log.js";

/** Injectable I/O for deterministic disk-full, short-write and fsync regression tests. */
export interface SinkIO {
  write(fd: number, data: Buffer, offset: number, length: number, done: (error: NodeJS.ErrnoException | null, bytes: number) => void): void;
  sync(fd: number, done: (error: NodeJS.ErrnoException | null) => void): void;
  close(fd: number, done: (error: NodeJS.ErrnoException | null) => void): void;
}
const disk: SinkIO = {
  write: (fd, data, offset, length, done) => write(fd, data, offset, length, null, done),
  sync: fsync,
  close,
};

// All sink kinds and MCP clients share ownership. Reserve BEFORE truncating and retain it through
// the last queued write and close. Resolve directory/file symlinks as well as relative path aliases.
const owners = new Map<string, CaptureSink>();
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try { return realpathSync(absolute); }
  catch (e: any) {
    if (e?.code !== "ENOENT") throw e;
    return join(realpathSync(dirname(absolute)), basename(absolute));
  }
}

/** Ordered, owner-only JSONL persistence. append queues work; drain verifies it reached disk. */
export class CaptureSink {
  readonly path: string;
  private readonly key: string;
  private fd: number;
  private closed = false;
  private queue: Promise<void> = Promise.resolve();
  private failure: Error | null = null;
  private errorListeners = new Set<(error: Error) => void>();
  /** Records whose complete batch was written and fsynced successfully. */
  written = 0;
  /** Accepted records, including those still waiting for disk I/O. */
  queued = 0;

  constructor(path: string, private io: SinkIO = disk) {
    this.path = path;
    this.key = canonicalPath(path);
    if (owners.has(this.key)) throw new Error(`another active capture is already writing ${path}`);
    this.fd = openSync(path, "w", 0o600);
    owners.set(this.key, this);
  }

  static pathInUse(path: string): boolean {
    return owners.has(canonicalPath(path));
  }

  get error(): string | undefined { return this.failure?.message; }

  onError(listener: (error: Error) => void): void {
    this.errorListeners.add(listener);
    if (this.failure) listener(this.failure);
  }

  private fail(error: unknown): void {
    if (this.failure) return;
    const detail = error instanceof Error ? error.message : String(error);
    this.failure = Object.assign(new Error(`Capture persistence failed for ${this.path}: ${detail}`), { code: "CAPTURE_IO_ERROR" });
    log(`[sink] ${this.failure.message}`);
    for (const listener of this.errorListeners) {
      try { listener(this.failure); } catch { /* status observers cannot break I/O cleanup */ }
    }
    this.close();
  }

  append(entries: any[]): void {
    if (this.closed || this.failure || !entries?.length) return;
    const count = entries.length;
    const data = Buffer.from(entries.map((e) => {
      try { return JSON.stringify(e) + "\n"; }
      catch { return JSON.stringify({ kind: "error", note: "unserializable capture entry" }) + "\n"; }
    }).join(""));
    this.queued += count;
    this.queue = this.queue.then(async () => {
      if (this.failure) return;
      try {
        let offset = 0;
        while (offset < data.length) {
          const bytes = await new Promise<number>((resolve, reject) => {
            this.io.write(this.fd, data, offset, data.length - offset, (error, bytes) => error ? reject(error) : resolve(bytes));
          });
          if (!(bytes > 0 && bytes <= data.length - offset)) throw new Error("disk write made no progress");
          offset += bytes;
        }
        await new Promise<void>((resolve, reject) => this.io.sync(this.fd, (error) => error ? reject(error) : resolve()));
        this.written += count;
      } catch (e) { this.fail(e); }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = this.queue.then(() => new Promise<void>((resolve) => {
      this.io.close(this.fd, (error) => {
        if (error) this.fail(error);
        if (owners.get(this.key) === this) owners.delete(this.key);
        this.errorListeners.clear();
        resolve();
      });
    }));
  }

  async drain(): Promise<void> {
    // A failing write can enqueue close while this drain is waiting. Include that cleanup too.
    let current: Promise<void>;
    do { current = this.queue; await current; } while (current !== this.queue);
    if (this.failure) throw this.failure;
  }
}
