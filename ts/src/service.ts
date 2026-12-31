import { spawn, type ChildProcess } from "node:child_process";
import { getExecutable } from "./log.js";
import { log } from "./log.js";
import type { PagefindIndexConfig } from "./types.js";

/**
 * TypeScript mirror of the pagefind Python service client
 * (pagefind.service.PagefindService + pagefind.index.PagefindIndex, v1.6.0).
 *
 * Protocol (verified against pagefind_bin_extended 1.6.0):
 *   - Launch `<bin> --service`, cwd = process cwd, stdin/stdout pipes,
 *     stderr merged into stdout.
 *   - Requests: base64(JSON {message_id, payload}) + "," written to stdin.
 *   - Responses: base64(JSON {message_id, payload}) + "," on stdout,
 *     read incrementally; responses are matched by message_id.
 *   - Context-manager semantics: entering creates the index (NewIndex);
 *     exiting without error writes files, then terminates the backend.
 *     With an explicit writeFiles() call inside the block, __aexit__
 *     still writes again — to the config's output_path if set, else the
 *     binary default. The CLI injects the resolved output dir as
 *     output_path internally (see cli.ts indexPages), so both writes
 *     target the same directory and no stray ./pagefind is produced.
 *     createIndex strips output_path from the NewIndex wire config
 *     (line ~170), mirroring upstream Python.
 */

export type InternalRequestPayload =
  | { type: "NewIndex"; config: PagefindIndexConfig | null }
  | { type: "AddFile"; index_id: number; file_path: string | null; url: string | null; file_contents: string }
  | { type: "AddRecord"; index_id: number; url: string; content: string; language: string; meta: Record<string, string> | null; filters: Record<string, string[]> | null; sort: Record<string, string> | null }
  | { type: "AddDir"; index_id: number; path: string; glob?: string | null }
  | { type: "WriteFiles"; index_id: number; output_path?: string | null }
  | { type: "GetFiles"; index_id: number }
  | { type: "DeleteIndex"; index_id: number };

export type InternalResponsePayload =
  | { type: "NewIndex"; index_id: number }
  | { type: "IndexedFile"; page_word_count: number; page_url: string; page_meta: Record<string, string> }
  | { type: "IndexedDir"; page_count: number }
  | { type: "WriteFiles"; output_path: string }
  | { type: "GetFiles"; files: Array<{ path: string; content: string }> }
  | { type: "DeleteIndex" }
  | { type: "Error"; message: string; original_message?: string | null };

interface Pending {
  resolve: (v: InternalResponsePayload) => void;
  reject: (e: Error) => void;
}

function encodeRequest(req: { message_id: number; payload: InternalRequestPayload }): string {
  return Buffer.from(JSON.stringify(req), "utf-8").toString("base64") + ",";
}

export class PagefindService {
  private _bin: string;
  private _backend: ChildProcess | null = null;
  private _messageId = 0;
  private _responses = new Map<number, Pending>();
  private _buffer = "";
  private _pollTimer: NodeJS.Timeout | null = null;

  constructor() {
    this._bin = getExecutable();
  }

  launch(): Promise<this> {
    log.debug(`launching ${this._bin}`);
    const child = spawn(this._bin, ["--service"], {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this._backend = child;
    // Merge stderr into stdout handling: forward as debug log lines so they
    // don't pollute the IPC stream parsing (Python merges the streams, which
    // in practice only matters for backend crashes).
    child.stderr?.on("data", (chunk: Buffer) => {
      log.debug(`[pagefind stderr] ${chunk.toString("utf-8").trimEnd()}`);
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      this._buffer += chunk.toString("base64") === "" ? "" : chunk.toString("utf-8");
      this._drainBuffer();
    });
    child.on("error", (err) => {
      this._rejectAll(err);
    });
    child.on("exit", (code) => {
      if (code !== null && code !== 0) {
        this._rejectAll(new Error(`pagefind service exited with code ${code}`));
      }
    });
    return Promise.resolve(this);
  }

  private _rejectAll(err: Error): void {
    for (const p of this._responses.values()) p.reject(err);
    this._responses.clear();
  }

  private _drainBuffer(): void {
    let idx: number;
    while ((idx = this._buffer.indexOf(",")) >= 0) {
      const frame = this._buffer.slice(0, idx);
      this._buffer = this._buffer.slice(idx + 1);
      if (frame.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(frame, "base64").toString("utf-8"));
      } catch {
        continue; // mirror Python: json.loads failure is not handled there either; skip noise lines
      }
      if (typeof parsed !== "object" || parsed === null) continue;
      const candidate = parsed as { message_id?: unknown; payload?: unknown };
      if (
        typeof candidate.payload !== "object" ||
        candidate.payload === null ||
        typeof (candidate.payload as { type?: unknown }).type !== "string" ||
        (candidate.message_id !== undefined && candidate.message_id !== null && typeof candidate.message_id !== "number")
      ) {
        continue;
      }
      const resp: { message_id?: number | null | undefined; payload: InternalResponsePayload } = {
        message_id: candidate.message_id,
        payload: candidate.payload as InternalResponsePayload,
      };
      this._handleResponse(resp);
    }
  }

  private _handleResponse(resp: { message_id?: number | null | undefined; payload: InternalResponsePayload }): void {
    let messageId = resp.message_id ?? null;
    if (messageId === null) {
      const errPayload = resp.payload.type === "Error" ? resp.payload : null;
      if (errPayload && errPayload.original_message != null) {
        try {
          const sent: unknown = JSON.parse(errPayload.original_message);
          if (typeof sent === "object" && sent !== null) {
            const mid = (sent as { message_id?: unknown }).message_id;
            if (typeof mid === "number") messageId = mid;
          }
        } catch {
          /* ignore */
        }
      }
    }
    if (messageId === null) return;
    const pending = this._responses.get(messageId);
    if (!pending) return;
    this._responses.delete(messageId);
    const payload = resp.payload;
    if (payload.type === "Error") {
      pending.reject(new Error(payload.message));
    } else {
      pending.resolve(payload);
    }
  }

  async send(payload: InternalRequestPayload): Promise<InternalResponsePayload> {
    this._messageId += 1;
    const messageId = this._messageId;
    if (this._responses.has(messageId)) {
      throw new Error(`message_id ${messageId} already in use`);
    }
    if (!this._backend || !this._backend.stdin || this._backend.stdin.destroyed) {
      log.debug("restarting backend");
      await this.launch();
      log.debug("backend restarted");
    }
    const promise = new Promise<InternalResponsePayload>((resolve, reject) => {
      this._responses.set(messageId, { resolve, reject });
    });
    const req = { message_id: messageId, payload };
    log.debug(`sending request: ${JSON.stringify(req).slice(0, 200)}`);
    this._backend!.stdin!.write(encodeRequest(req));
    const result = await promise;
    if (result.type === "GetFiles") {
      const files = result.files;
      const chars = files.reduce((n, f) => n + f.content.length, 0);
      log.debug(`received response: <${files.length} files, ${chars} chars>`);
    } else {
      log.debug(`received response: ${JSON.stringify(result).slice(0, 200)}`);
    }
    return result;
  }

  async createIndex(config: PagefindIndexConfig | null = null): Promise<PagefindIndex> {
    let serviceConfig: PagefindIndexConfig | null = null;
    if (config !== null) {
      serviceConfig = { ...config };
      delete serviceConfig.output_path;
    }
    log.debug(`creating index with config: ${JSON.stringify(serviceConfig)}`);
    const result = await this.send({ type: "NewIndex", config: serviceConfig });
    if (result.type !== "NewIndex") throw new Error(`Unexpected NewIndex response: ${result.type}`);
    return new PagefindIndex(config, this, result.index_id);
  }

  async close(): Promise<void> {
    log.debug("waiting for all responses to be resolved");
    try {
      await Promise.race([
        Promise.allSettled([...this._responses.values()].map(() => new Promise<void>((r) => {
          // settle when the underlying promise settles; implemented via
          // wrapping below — simpler: just wait for map to empty.
          void r;
        }))),
        new Promise((r) => setTimeout(r, 5000)),
      ]);
      // Wait up to 5s for outstanding responses to resolve (mirror Python).
      const deadline = Date.now() + 5000;
      while (this._responses.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (this._responses.size > 0) {
        log.error("timed out waiting for responses to be resolved");
      }
      log.debug("all responses resolved");
    } catch {
      /* mirror Python's TimeoutError branch */
    }
    if (this._pollTimer) clearInterval(this._pollTimer);
    if (this._backend) {
      this._backend.kill();
      await new Promise<void>((resolve) => {
        if (!this._backend) return resolve();
        this._backend.once("exit", () => resolve());
        setTimeout(resolve, 2000).unref?.();
      });
    }
    log.debug("backend terminated");
  }
}

export class PagefindIndex {
  private _service: PagefindService | null;
  private _indexId: number | null;
  private _config: PagefindIndexConfig | null;

  constructor(
    config: PagefindIndexConfig | null = null,
    service: PagefindService | null = null,
    indexId: number | null = null,
  ) {
    this._service = service;
    this._indexId = indexId;
    this._config = config;
  }

  private async _start(): Promise<this> {
    if (this._indexId !== null || this._service !== null) {
      throw new Error("PagefindIndex already started");
    }
    const service = await new PagefindService().launch();
    const index = await service.createIndex(this._config);
    this._service = index._service;
    this._indexId = index._indexId;
    return this;
  }

  /** Python: async context manager. Usage: const idx = await PagefindIndex.open(); try {...} finally {...} */
  static async open(config: PagefindIndexConfig | null = null): Promise<PagefindIndex> {
    return new PagefindIndex(config)._start();
  }

  /** Mirror of Python __aexit__: write files (no error) then close service. */
  async closeWithWrite(): Promise<void> {
    if (this._service === null || this._indexId === null) return;
    await this.writeFiles();
    await this._service.close();
  }

  async closeWithoutWrite(): Promise<void> {
    if (this._service === null) return;
    await this._service.close();
  }

  private assertStarted(): { service: PagefindService; indexId: number } {
    if (this._service === null || this._indexId === null) {
      throw new Error("PagefindIndex not started");
    }
    return { service: this._service, indexId: this._indexId };
  }

  async addHtmlFile(opts: {
    content: string;
    sourcePath?: string | null;
    url?: string | null;
  }): Promise<{ type: string; page_word_count: number; page_url: string; page_meta: Record<string, string> }> {
    const { service, indexId } = this.assertStarted();
    const result = await service.send({
      type: "AddFile",
      index_id: indexId,
      url: opts.url ?? null,
      file_contents: opts.content,
      file_path: opts.sourcePath ?? null,
    });
    if (result.type !== "IndexedFile") throw new Error(`Unexpected AddFile response: ${result.type}`);
    return result;
  }

  async addDirectory(path: string, glob?: string | null): Promise<{ type: string; page_count: number }> {
    const { service, indexId } = this.assertStarted();
    const result = await service.send({ type: "AddDir", index_id: indexId, path, glob: glob ?? null });
    if (result.type !== "IndexedDir") throw new Error(`Unexpected AddDir response: ${result.type}`);
    return result;
  }

  async addCustomRecord(opts: {
    url: string;
    content: string;
    language: string;
    meta?: Record<string, string> | null;
    filters?: Record<string, string[]> | null;
    sort?: Record<string, string> | null;
  }): Promise<{ type: string; page_word_count: number; page_url: string; page_meta: Record<string, string> }> {
    const { service, indexId } = this.assertStarted();
    const result = await service.send({
      type: "AddRecord",
      index_id: indexId,
      url: opts.url,
      content: opts.content,
      language: opts.language,
      meta: opts.meta ?? null,
      filters: opts.filters ?? null,
      sort: opts.sort ?? null,
    });
    if (result.type !== "IndexedFile") throw new Error(`Unexpected AddRecord response: ${result.type}`);
    return result;
  }

  async getFiles(): Promise<Array<{ path: string; content: Buffer }>> {
    const { service, indexId } = this.assertStarted();
    const result = await service.send({ type: "GetFiles", index_id: indexId });
    if (result.type !== "GetFiles") throw new Error(`Unexpected GetFiles response: ${result.type}`);
    const files = result.files;
    return files.map((f) => ({ path: f.path, content: Buffer.from(f.content, "base64") }));
  }

  async deleteIndex(): Promise<void> {
    const { service, indexId } = this.assertStarted();
    const result = await service.send({ type: "DeleteIndex", index_id: indexId });
    if (result.type !== "DeleteIndex") throw new Error(`Unexpected DeleteIndex response: ${result.type}`);
    this._indexId = null;
    this._service = null;
  }

  async writeFiles(outputPath?: string | null): Promise<void> {
    const { service, indexId } = this.assertStarted();
    let out = outputPath ?? null;
    if (!out) {
      out = this._config ? (this._config.output_path ?? null) : null;
    }
    const result = await service.send({ type: "WriteFiles", index_id: indexId, output_path: out });
    if (result.type !== "WriteFiles") throw new Error(`Unexpected WriteFiles response: ${result.type}`);
  }
}
