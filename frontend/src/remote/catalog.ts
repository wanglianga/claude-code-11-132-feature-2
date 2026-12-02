/**
 * Race-safe dependent remote-options catalog loader (protocol `catalog-page-v1`).
 *
 * This module is deliberately framework-free and transport-injectable so the exact
 * race / retry / ordering semantics can be unit-tested with a scripted transport
 * and reused by the React field and the Lab scenario runner.
 *
 * Guarantees:
 * - Every `start(filter, version)` opens a new generation (`epoch`) that pins the
 *   filter value AND catalog version for the whole load. Late responses from an
 *   older generation are never merged (counted as `discarded`).
 * - Pages are keyed by explicit page number and the merged list is always assembled
 *   in page-cursor order, regardless of arrival order (page 2 may return first).
 * - Items are deduplicated by option identity; duplicate pages / repeated payloads
 *   never produce duplicate options.
 * - Each page retries independently (per-page retry, no whole-catalog restart).
 * - `totalPages` stays `null` until a page response actually carries it — an
 *   unfinished load never fabricates a complete total.
 * - A response whose protocol / catalog / filter / pinned version disagrees with
 *   the generation pin is rejected (no mixed versions).
 */
import type { CatalogOption, CatalogPage } from "../types";

export const CATALOG_PROTOCOL = "catalog-page-v1";

export type LoadMode = "serial" | "parallel";
export type PageState = "pending" | "loading" | "ok" | "error" | "missing";
export type LoadStatus = "idle" | "loading" | "ready" | "error";

export interface PageRequest {
  catalogId: string;
  filter: string;
  version: string;
  page: number;
  simId?: string;
  timeoutMs?: number;
}

export type CatalogTransport = (req: PageRequest, signal?: AbortSignal) => Promise<CatalogPage>;

export interface LogEntry {
  seq: number;
  epoch: number;
  type: "request" | "event";
  catalogId: string;
  filter: string;
  version?: string;
  page: number;
  mode: LoadMode;
  attempt: number;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status: "request" | "ok" | "error" | "timeout" | "discarded" | "aborted" | "event";
  httpStatus?: number;
  errorCode?: string;
  totalPages?: number;
  manual?: boolean;
  note?: string;
}

export interface PageData {
  page: number;
  totalPages: number;
  version: string;
  filter: string;
  items: CatalogOption[];
}

export interface CatalogSnapshot {
  epoch: number;
  status: LoadStatus;
  mode: LoadMode;
  catalogId: string;
  filter: string | null;
  version: string | null;
  simId?: string;
  candidatePages: number;
  totalPages: number | null;
  pages: Record<number, PageData>;
  pageStates: Record<number, PageState>;
  merged: CatalogOption[];
  log: LogEntry[];
  retries: number;
  discarded: number;
  aborted: number;
  duplicateItemsDeduped: number;
  versionMismatches: number;
  failedPages: number[];
  lastError?: string;
}

export interface ControllerOptions {
  catalogId: string;
  transport: CatalogTransport;
  mode: LoadMode;
  candidatePages?: number;
  maxRetries?: number;
  retryBackoffMs?: number;
  timeoutMs?: number;
  /** When true (default), switching generation aborts in-flight old requests. */
  abortOnSwitch?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onUpdate?: (snap: CatalogSnapshot) => void;
}

interface LoadResult {
  ok: boolean;
  discarded?: boolean;
  errorCode?: string;
}

const MAX_PLAN_PAGES = 12;

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function findIdentityInSnapshot(snap: CatalogSnapshot, optionId: string): CatalogOption | null {
  return snap.merged.find((o) => o.id === optionId) ?? null;
}

export class CatalogController {
  private readonly opts: Required<Omit<ControllerOptions, "onUpdate">> & { onUpdate?: (s: CatalogSnapshot) => void };
  private listeners = new Set<(s: CatalogSnapshot) => void>();
  private epoch = 0;
  private seq = 0;
  private genAbort: AbortController | null = null;
  private pinVersion = "";
  private state: CatalogSnapshot;

  constructor(opts: ControllerOptions) {
    this.opts = {
      candidatePages: 3,
      maxRetries: 2,
      retryBackoffMs: 160,
      timeoutMs: 9000,
      abortOnSwitch: true,
      now: () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
      sleep: realSleep,
      ...opts,
    };
    this.state = this.freshState(0, this.opts.mode);
  }

  private freshState(epoch: number, mode: LoadMode): CatalogSnapshot {
    return {
      epoch,
      status: "idle",
      mode,
      catalogId: this.opts.catalogId,
      filter: null,
      version: null,
      candidatePages: this.opts.candidatePages,
      totalPages: null,
      pages: {},
      pageStates: {},
      merged: [],
      // Log is cumulative across generations so a Lab run can show the whole
      // request history including discarded work from the superseded epoch.
      log: [],
      retries: 0,
      discarded: 0,
      aborted: 0,
      duplicateItemsDeduped: 0,
      versionMismatches: 0,
      failedPages: [],
    };
  }

  getSnapshot(): CatalogSnapshot {
    return this.state;
  }

  subscribe(fn: (snap: CatalogSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setMode(mode: LoadMode): void {
    if (this.state.mode === mode) return;
    this.state.mode = mode;
    this.emit();
  }

  private emit(): void {
    const snap: CatalogSnapshot = {
      ...this.state,
      pages: { ...this.state.pages },
      pageStates: { ...this.state.pageStates },
      merged: this.state.merged.slice(),
      log: this.state.log.slice(),
      failedPages: this.state.failedPages.slice(),
    };
    this.opts.onUpdate?.(snap);
    this.listeners.forEach((l) => l(snap));
  }

  /** Begin a new pinned generation for `filter` (parent's valid value). */
  async start(filter: string, version?: string, simId?: string): Promise<void> {
    if (typeof filter !== "string" || filter.trim() === "") {
      this.state.status = "idle";
      this.state.filter = null;
      this.emit();
      return;
    }
    const epoch = ++this.epoch;
    if (this.opts.abortOnSwitch) this.genAbort?.abort();
    const genAc = new AbortController();
    this.genAbort = genAc;
    this.pinVersion = version ?? "";

    // Reset the generation-specific loading view and metrics; only the request
    // log survives across generations as the full history for the timeline.
    const previousLog = this.state.log;
    this.state = {
      ...this.freshState(epoch, this.state.mode),
      log: previousLog,
      epoch,
      status: "loading",
      filter,
      version: version || null,
      simId,
      candidatePages: this.opts.candidatePages,
    };
    for (let p = 1; p <= this.opts.candidatePages; p += 1) {
      this.state.pageStates[p] = "pending";
    }
    this.addEvent(epoch, filter, `开始加载目录：过滤值=${filter} 版本=${version || "（由首页回包确定）"} 模式=${this.state.mode} 候选页=${this.opts.candidatePages}`);
    this.emit();

    if (this.state.mode === "serial") {
      await this.runSerialChain(epoch, filter, genAc.signal);
    } else {
      await this.runParallel(epoch, filter, genAc.signal);
    }
    this.finalize(epoch);
  }

  /** Re-fetch one failed page in the CURRENT generation (never duplicates items). */
  async retryPage(page: number): Promise<void> {
    const filter = this.state.filter;
    if (!filter || this.state.epoch === 0) return;
    const epoch = this.epoch;
    const signal = this.genAbort?.signal;
    this.state.pageStates[page] = "loading";
    this.state.failedPages = this.state.failedPages.filter((p) => p !== page);
    this.emit();
    const r = await this.loadPage(page, epoch, filter, signal, true);
    if (!r.ok) return;
    if (this.state.mode === "serial") {
      await this.runSerialChain(epoch, filter, signal);
      this.finalize(epoch);
    }
  }

  async retryAllFailed(): Promise<void> {
    const pages = this.state.failedPages.slice();
    if (!pages.length) return;
    await Promise.all(pages.map((p) => this.retryPage(p)));
  }

  cancel(): void {
    this.epoch += 1;
    this.genAbort?.abort();
    this.state.status = "idle";
    this.state.lastError = undefined;
    this.emit();
  }

  private addEvent(epoch: number, filter: string, note: string): void {
    this.state.log.push({
      seq: ++this.seq, type: "event", epoch, catalogId: this.opts.catalogId, filter,
      page: 0, mode: this.state.mode, attempt: 0, startedAt: this.opts.now(), status: "event", note,
    });
  }

  private async runParallel(epoch: number, filter: string, signal?: AbortSignal): Promise<void> {
    const pages = Array.from({ length: this.opts.candidatePages }, (_, i) => i + 1);
    await Promise.all(
      pages.map((p) => this.loadPage(p, epoch, filter, signal).then((r) => ({ p, r }))),
    );
  }

  private nextSerialPage(): number | null {
    const upper = Math.max(this.state.totalPages ?? this.opts.candidatePages, this.opts.candidatePages);
    for (let p = 1; p <= Math.min(upper, MAX_PLAN_PAGES); p += 1) {
      const s = this.state.pageStates[p];
      if (s !== "ok" && s !== "missing" && s !== "loading") return p;
    }
    return null;
  }

  private async runSerialChain(epoch: number, filter: string, signal?: AbortSignal): Promise<void> {
    // Serial: one page round-trip at a time; page 1 establishes totalPages.
    for (;;) {
      if (epoch !== this.epoch || signal?.aborted) return;
      const page = this.nextSerialPage();
      if (page == null) return;
      const r = await this.loadPage(page, epoch, filter, signal);
      if (epoch !== this.epoch) return;
      if (!r.ok) return; // chain pauses; retryPage() resumes it page by page
    }
  }

  private finalize(epoch: number): void {
    if (epoch !== this.epoch) return;
    const failed = Object.entries(this.state.pageStates)
      .filter(([, s]) => s === "error")
      .map(([p]) => Number(p))
      .sort((a, b) => a - b);
    this.state.failedPages = failed;
    this.state.status = failed.length ? "error" : "ready";
    this.state.lastError = failed.length ? `第 ${failed.join("、")} 页加载失败，可逐页重试` : undefined;
    this.emit();
  }

  private applyPage(res: CatalogPage, page: number): void {
    this.state.pages[page] = {
      page,
      totalPages: res.totalPages,
      version: res.version,
      filter: res.filter,
      items: res.items,
    };
    if (this.state.totalPages == null) this.state.totalPages = res.totalPages;
    if (!this.pinVersion) {
      this.pinVersion = res.version;
      this.state.version = res.version;
    }
    // Rebuild the merged list in explicit page-cursor order; dedup by identity.
    const keys = Object.keys(this.state.pages).map(Number).sort((a, b) => a - b);
    const seen = new Set<string>();
    const merged: CatalogOption[] = [];
    let inputRows = 0;
    for (const k of keys) {
      inputRows += this.state.pages[k].items.length;
      for (const o of this.state.pages[k].items) {
        if (seen.has(o.id)) continue; // duplicate page row / repeated payload
        seen.add(o.id);
        merged.push(o);
      }
    }
    this.state.merged = merged;
    this.state.duplicateItemsDeduped = inputRows - merged.length;
  }

  private async loadPage(
    page: number,
    epoch: number,
    filter: string,
    externalSignal?: AbortSignal,
    manual = false,
  ): Promise<LoadResult> {
    this.state.pageStates[page] = "loading";
    const maxAttempts = this.opts.maxRetries + 1;
    let attempt = 0;

    for (;;) {
      attempt += 1;
      if (epoch !== this.epoch) return { ok: false, discarded: true };

      const startedAt = this.opts.now();
      const entry: LogEntry = {
        seq: ++this.seq,
        epoch,
        type: "request",
        catalogId: this.opts.catalogId,
        filter,
        version: this.pinVersion || undefined,
        page,
        mode: this.state.mode,
        attempt,
        startedAt,
        status: "request",
        manual: manual || undefined,
      };
      this.state.log.push(entry);
      this.emit();

      // Per-request timeout + generation abort wiring.
      let timedOut = false;
      const reqAc = new AbortController();
      const onExternalAbort = () => reqAc.abort();
      externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
      const timer =
        this.opts.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              reqAc.abort();
            }, this.opts.timeoutMs)
          : undefined;

      try {
        const res = await this.opts.transport(
          {
            catalogId: this.opts.catalogId,
            filter,
            version: this.pinVersion,
            page,
            simId: this.state.simId,
            timeoutMs: this.opts.timeoutMs,
          },
          reqAc.signal,
        );
        entry.endedAt = this.opts.now();
        entry.durationMs = Math.round(entry.endedAt - startedAt);

        // Generation guard: a late response from a superseded load is discarded.
        if (epoch !== this.epoch) {
          entry.status = "discarded";
          entry.note = `旧世代(epoch=${epoch})第 ${page} 页回包晚到，当前 epoch=${this.epoch}，整页丢弃、不合并`;
          this.state.discarded += 1;
          this.emit();
          return { ok: false, discarded: true };
        }

        // Envelope / pin validation — never mix filters or catalog versions.
        if (
          !res ||
          res.protocol !== CATALOG_PROTOCOL ||
          res.catalogId !== this.opts.catalogId ||
          res.filter !== filter
        ) {
          throw Object.assign(new Error("目录回包协议或绑定不匹配"), { code: "catalog_envelope_mismatch" });
        }
        if (!this.pinVersion) this.pinVersion = res.version;
        if (res.version !== this.pinVersion) {
          this.state.versionMismatches += 1;
          entry.status = "error";
          entry.errorCode = "catalog_version_mixed";
          entry.totalPages = res.totalPages;
          entry.note = `回包版本 ${res.version} 与加载固定版本 ${this.pinVersion} 不一致，拒绝合并`;
          this.emit();
          if (attempt < maxAttempts) {
            this.state.retries += 1;
            await this.opts.sleep(this.opts.retryBackoffMs * attempt);
            continue;
          }
          this.state.pageStates[page] = "error";
          return { ok: false, errorCode: "catalog_version_mixed" };
        }

        this.applyPage(res, page);
        entry.status = "ok";
        entry.httpStatus = 200;
        entry.totalPages = res.totalPages;
        entry.version = res.version;
        if (attempt > 1) entry.note = `第 ${attempt} 次尝试成功（逐页重试）`;
        this.state.pageStates[page] = "ok";
        this.emit();
        return { ok: true };
      } catch (e) {
        const err = e as { name?: string; status?: number; code?: string; message?: string };
        entry.endedAt = this.opts.now();
        entry.durationMs = Math.round(entry.endedAt - startedAt);
        const stale = epoch !== this.epoch;
        const externallyAborted = !!externalSignal?.aborted;

        if (stale || externallyAborted) {
          entry.status = timedOut ? "timeout" : externallyAborted && !stale ? "aborted" : "discarded";
          entry.errorCode = err?.code;
          entry.note = stale
            ? `旧世代(epoch=${epoch})第 ${page} 页请求在切换后结束，按世代丢弃`
            : "请求随世代切换被取消";
          if (stale) this.state.discarded += 1;
          else this.state.aborted += 1;
          this.emit();
          return { ok: false, discarded: true };
        }

        entry.status = timedOut ? "timeout" : "error";
        entry.httpStatus = err?.status;
        entry.errorCode = err?.code ?? (timedOut ? "catalog_timeout" : "catalog_request_failed");
        entry.note = timedOut ? `第 ${page} 页请求超过 ${this.opts.timeoutMs}ms：超时按失败处理并逐页重试，不当作不存在` : err?.message;

        if (attempt < maxAttempts) {
          entry.note = `${entry.note ?? "请求失败"}；第 ${attempt} 次失败，将逐页重试（不重拉其他页）`;
          this.state.retries += 1;
          this.emit();
          await this.opts.sleep(this.opts.retryBackoffMs * attempt);
          if (epoch !== this.epoch) return { ok: false, discarded: true };
          continue;
        }
        this.state.pageStates[page] = "error";
        this.state.lastError = `第 ${page} 页多次请求失败：${entry.errorCode ?? "unknown"}`;
        this.emit();
        return { ok: false, errorCode: entry.errorCode };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        externalSignal?.removeEventListener("abort", onExternalAbort);
      }
    }
  }
}
