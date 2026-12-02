import { describe, expect, it } from "vitest";
import {
  CatalogController,
  CATALOG_PROTOCOL,
  findIdentityInSnapshot,
  type CatalogTransport,
  type PageRequest,
} from "../remote/catalog";
import type { CatalogPage } from "../types";
import { evaluate, type Definition } from "../engine";

/* ------------------------------------------------------------------ helpers */

function page(
  filter: string,
  version: string,
  pageNo: number,
  totalPages: number,
  ids: string[],
  opts: { version?: string; duplicateItems?: boolean; sameLabel?: boolean } = {},
): CatalogPage {
  const items = ids.map((id) => ({
    id,
    label: opts.sameLabel ? "街道便民服务中心" : `名称-${id}`,
    eligible: true,
    qualification: "可办理事项",
    address: `${id} 地址`,
  }));
  return {
    protocol: CATALOG_PROTOCOL,
    catalogId: "service-points",
    version: opts.version ?? version,
    filter,
    page: pageNo,
    totalPages,
    items: opts.duplicateItems ? [...items, ...items] : items,
  };
}

const A_IDS: Record<number, string[]> = {
  1: ["SP-A-001", "SP-A-002", "SP-A-003"],
  2: ["SP-A-004", "SP-A-005", "SP-A-006"],
  3: ["SP-A-007", "SP-A-008", "SP-A-009"],
};
const B_IDS: Record<number, string[]> = {
  1: ["SP-B-001", "SP-B-002", "SP-B-003"],
  2: ["SP-B-004", "SP-B-005", "SP-B-006"],
  3: ["SP-B-007", "SP-B-008", "SP-B-009"],
};

function tick(ms = 15): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function failError(status: number, code: string): Error {
  const e = new Error(code) as Error & { status?: number; code?: string; name?: string };
  e.status = status;
  e.code = code;
  return e;
}

/** Transport that fails the first `fail` attempts of a key, then serves pages. */
function scriptedTransport(opts: {
  fail?: Record<string, number>;
  delayMs?: number;
  calls?: PageRequest[];
  maxInFlight?: { n: number };
  onRequest?: (req: PageRequest, attempt: number) => void;
}): CatalogTransport {
  const attempts = new Map<string, number>();
  return async (req, signal) => {
    opts.calls?.push(req);
    const key = `${req.filter}|${req.page}`;
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    opts.onRequest?.(req, attempt);
    if (opts.maxInFlight) opts.maxInFlight.n = Math.max(opts.maxInFlight.n, 1);
    const delay = opts.delayMs ?? 5;
    await new Promise((r) => setTimeout(r, delay));
    if (opts.maxInFlight) opts.maxInFlight.n = Math.max(opts.maxInFlight.n, 0);
    const failTimes = opts.fail?.[key] ?? opts.fail?.[`*|${req.page}`] ?? 0;
    if (attempt <= failTimes) {
      throw failError(500, "catalog_page_failed");
    }
    const ids = req.filter === "city_b" ? B_IDS[req.page] : A_IDS[req.page];
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    return page(req.filter, req.version || "sp-cat-v1", req.page, 3, ids);
  };
}

function makeController(transport: CatalogTransport, mode: "serial" | "parallel" = "parallel", extra: Record<string, unknown> = {}) {
  return new CatalogController({
    catalogId: "service-points",
    transport,
    mode,
    candidatePages: 3,
    maxRetries: 2,
    retryBackoffMs: 0,
    sleep: async () => {},
    timeoutMs: 5000,
    ...extra,
  });
}

/* ------------------------------------------------------------------ tests */

describe("CatalogController ordering and merging", () => {
  it("merges received pages in cursor order even when page 2 arrives first (partial display)", async () => {
    const d1 = deferred<CatalogPage>();
    const transport: CatalogTransport = async (req) => {
      if (req.page === 1) return d1.promise; // page 1 held back
      if (req.page === 2) return page("city_a", "v1", 2, 3, A_IDS[2]); // first to arrive
      return page("city_a", "v1", 3, 3, A_IDS[3]);
    };
    const ctrl = makeController(transport);
    const run = ctrl.start("city_a", "v1");
    await tick(20);

    // Pages 2 and 3 arrived while page 1 is still pending: stable cursor order
    // and a real totalPages=3 (from the responses), not a fabricated complete list.
    let snap = ctrl.getSnapshot();
    expect(snap.totalPages).toBe(3);
    expect(snap.merged.map((o) => o.id)).toEqual(["SP-A-004", "SP-A-005", "SP-A-006", "SP-A-007", "SP-A-008", "SP-A-009"]);
    expect(snap.pageStates[1]).toBe("loading");

    d1.resolve(page("city_a", "v1", 1, 3, A_IDS[1]));
    await run;
    snap = ctrl.getSnapshot();
    expect(snap.status).toBe("ready");
    expect(snap.merged.map((o) => o.id)).toEqual([...A_IDS[1], ...A_IDS[2], ...A_IDS[3]]);
  });

  it("retries a failed page independently and succeeds without duplicating items", async () => {
    const calls: PageRequest[] = [];
    const transport = scriptedTransport({ fail: { "city_a|1": 1 }, calls, delayMs: 2 });
    const ctrl = makeController(transport);
    await ctrl.start("city_a", "sp-cat-v1");
    const snap = ctrl.getSnapshot();
    expect(calls.filter((c) => c.page === 1)).toHaveLength(2); // first fail + retry
    expect(snap.pageStates[1]).toBe("ok");
    expect(snap.pageStates[2]).toBe("ok");
    expect(snap.pageStates[3]).toBe("ok");
    expect(snap.merged.map((o) => o.id)).toEqual([...A_IDS[1], ...A_IDS[2], ...A_IDS[3]]);
    expect(snap.retries).toBeGreaterThanOrEqual(1);
    const p1Log = snap.log.filter((e) => e.page === 1 && e.type === "request");
    expect(p1Log[0].status).toBe("error");
    expect(p1Log[p1Log.length - 1].status).toBe("ok");
  });

  it("discards late responses from a superseded generation when switching A->B mid-load", async () => {
    const heldA3 = deferred<CatalogPage>();
    const transport: CatalogTransport = async (req) => {
      if (req.filter === "city_a" && req.page === 3) return heldA3.promise;
      const ids = req.filter === "city_b" ? B_IDS[req.page] : A_IDS[req.page];
      return page(req.filter, "v1", req.page, 3, ids, { sameLabel: req.page === 1 });
    };
    const ctrl = makeController(transport, "parallel", { abortOnSwitch: false });
    const runA = ctrl.start("city_a", "v1");
    await tick(20); // A pages 1,2 settled; page 3 in flight

    await ctrl.start("city_b", "v1"); // user switches city while A is loading
    await tick(20); // B fully loads

    const bSnap = ctrl.getSnapshot();
    expect(bSnap.epoch).toBe(2);
    expect(bSnap.merged.every((o) => o.id.startsWith("SP-B-"))).toBe(true);
    expect(bSnap.merged).toHaveLength(9);

    // The late A page-3 response arrives after the switch and must be dropped.
    heldA3.resolve(page("city_a", "v1", 3, 3, A_IDS[3]));
    await runA;
    await tick(10);
    const snap = ctrl.getSnapshot();
    expect(snap.discarded).toBeGreaterThanOrEqual(1);
    expect(snap.merged.every((o) => o.id.startsWith("SP-B-"))).toBe(true);
    expect(snap.merged).toHaveLength(9);
    expect(snap.log.some((e) => e.epoch === 1 && e.status === "discarded")).toBe(true);
  });

  it("serial mode fetches pages one round-trip at a time in page order", async () => {
    const calls: PageRequest[] = [];
    const transport = scriptedTransport({ calls, delayMs: 2 });
    const ctrl = makeController(transport, "serial");
    await ctrl.start("city_a", "v1");
    const order = calls.filter((c) => c.filter === "city_a").map((c) => c.page);
    expect(order).toEqual([1, 2, 3]);
    expect(ctrl.getSnapshot().status).toBe("ready");
  });

  it("parallel mode fans all candidate pages out concurrently", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const transport: CatalogTransport = async (req) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      const ids = req.filter === "city_b" ? B_IDS[req.page] : A_IDS[req.page];
      return page(req.filter, "v1", req.page, 3, ids);
    };
    const ctrl = makeController(transport, "parallel");
    await ctrl.start("city_a", "v1");
    expect(maxInFlight).toBe(3);
  });

  it("deduplicates repeated identities from duplicated payloads", async () => {
    const transport: CatalogTransport = async (req) => {
      const ids = A_IDS[req.page];
      return page("city_a", "v1", req.page, 3, ids, { duplicateItems: req.page === 1 });
    };
    const ctrl = makeController(transport);
    await ctrl.start("city_a", "v1");
    const snap = ctrl.getSnapshot();
    expect(snap.merged).toHaveLength(9);
    expect(new Set(snap.merged.map((o) => o.id)).size).toBe(9);
    expect(snap.duplicateItemsDeduped).toBe(3); // page 1's three duplicated rows
  });

  it("rejects responses whose version disagrees with the pinned generation and recovers via page retry", async () => {
    let page1Calls = 0;
    const transport: CatalogTransport = async (req) => {
      if (req.page === 1) {
        page1Calls += 1;
        const correct = page1Calls > 3; // automatic retries all see the wrong version; manual retry fixes
        return page("city_a", correct ? "v1" : "v999-foreign", 1, 3, A_IDS[1], {
          version: correct ? "v1" : "v999-foreign",
        });
      }
      return page("city_a", "v1", req.page, 3, A_IDS[req.page]);
    };
    const ctrl = makeController(transport);
    await ctrl.start("city_a", "v1");
    let snap = ctrl.getSnapshot();
    expect(snap.pageStates[1]).toBe("error");
    expect(snap.versionMismatches).toBe(3);
    expect(snap.merged.map((o) => o.id)).toEqual([...A_IDS[2], ...A_IDS[3]]);

    await ctrl.retryPage(1);
    snap = ctrl.getSnapshot();
    expect(snap.pageStates[1]).toBe("ok");
    expect(snap.merged.map((o) => o.id)).toEqual([...A_IDS[1], ...A_IDS[2], ...A_IDS[3]]);
  });

  it("treats a timed-out page as a failure and retries it (never silently missing)", async () => {
    let page1Attempt = 0;
    const transport: CatalogTransport = async (req, signal) => {
      if (req.page === 1) {
        page1Attempt += 1;
        if (page1Attempt === 1) {
          // Hang until the controller's timeout aborts the request.
          return new Promise<CatalogPage>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
          });
        }
        return page("city_a", "v1", 1, 3, A_IDS[1]);
      }
      return page("city_a", "v1", req.page, 3, A_IDS[req.page]);
    };
    const ctrl = makeController(transport, "parallel", { timeoutMs: 30, maxRetries: 2 });
    await ctrl.start("city_a", "v1");
    const snap = ctrl.getSnapshot();
    expect(snap.pageStates[1]).toBe("ok");
    expect(snap.log.some((e) => e.page === 1 && e.status === "timeout")).toBe(true);
    expect(snap.merged).toHaveLength(9);
  });

  it("manual retry recovers a page whose automatic retries were exhausted", async () => {
    let fail = true;
    const transport: CatalogTransport = async (req) => {
      if (req.page === 1 && fail) throw failError(503, "catalog_page_failed");
      const ids = req.filter === "city_b" ? B_IDS[req.page] : A_IDS[req.page];
      return page(req.filter, "v1", req.page, 3, ids);
    };
    const ctrl = makeController(transport);
    await ctrl.start("city_a", "v1");
    expect(ctrl.getSnapshot().pageStates[1]).toBe("error");

    fail = false;
    await ctrl.retryPage(1);
    expect(ctrl.getSnapshot().pageStates[1]).toBe("ok");
    expect(ctrl.getSnapshot().merged.map((o) => o.id)).toContain("SP-A-002");
  });

  it("identity recovery matches by stable id, never by shared display name", async () => {
    const transport: CatalogTransport = async (req) => {
      const ids = req.filter === "city_b" ? B_IDS[req.page] : A_IDS[req.page];
      return page(req.filter, "v1", req.page, 3, ids, { sameLabel: req.page === 1 });
    };
    const ctrl = makeController(transport);
    await ctrl.start("city_b", "v1");
    const snap = ctrl.getSnapshot();
    const sameNameA = findIdentityInSnapshot(snap, "SP-A-002");
    const sameNameB = findIdentityInSnapshot(snap, "SP-B-002");
    expect(sameNameA).toBeNull(); // A identity is not in the B catalog
    expect(sameNameB?.label).toBe("街道便民服务中心");
    expect(sameNameB?.id).toBe("SP-B-002");
  });

  it("exposes null totalPages before any page response (no fabricated total)", () => {
    const ctrl = makeController(scriptedTransport({}));
    expect(ctrl.getSnapshot().totalPages).toBeNull();
    expect(ctrl.getSnapshot().merged).toEqual([]);
  });
});

describe("remote_options in the shared engine", () => {
  const def: Definition = {
    schemaVersion: 1,
    fields: [
      {
        id: "city", label: "城市", position: 0, type: "single_select", required: true, condition: null,
        options: [{ value: "city_a", label: "城市A" }, { value: "city_b", label: "城市B" }],
      },
      {
        id: "service_point", label: "办事点", position: 1, type: "remote_options", required: true, condition: null,
        remote: { catalogId: "service-points", parentFieldId: "city", mode: "parallel", candidatePages: 3 },
      },
      {
        id: "point_note", label: "特定说明", position: 2, type: "text", required: false,
        condition: { kind: "equals", fieldId: "service_point", operand: "SP-A-001" },
      },
    ],
  };

  it("treats the catalog identity as a scalar value and drives downstream conditions", () => {
    const r = evaluate(def, { city: "city_a", service_point: "SP-A-001" });
    expect(r.visible).toContain("service_point");
    expect(r.visible).toContain("point_note");
    expect(r.effective.service_point).toBe("SP-A-001");
    expect(r.errors).toEqual([]);
  });

  it("flags the required remote field when empty and keeps the downstream condition false", () => {
    const r = evaluate(def, { city: "city_b" });
    expect(r.visible).toContain("service_point");
    expect(r.visible).not.toContain("point_note");
    expect(r.errors.some((e) => e.fieldId === "service_point" && e.code === "required")).toBe(true);
  });

  it("rejects non-string remote values through canonicalization", () => {
    const r = evaluate(def, { city: "city_a", service_point: 123 as unknown as string });
    expect(r.errors.some((e) => e.fieldId === "service_point" && e.code === "remote_value")).toBe(true);
  });
});
