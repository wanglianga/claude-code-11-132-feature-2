import type { CatalogManifest, CatalogPage, CatalogVerifyResult } from "./types";

const BASE = import.meta.env.VITE_API_BASE ?? "/api";

export class ApiError extends Error {
  status: number;
  detail: unknown;
  constructor(status: number, detail: unknown, message: string) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

export function currentUser(): string {
  return localStorage.getItem("cf.user") ?? "admin";
}

export function setCurrentUser(u: string) {
  localStorage.setItem("cf.user", u);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-User": currentUser(),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const detail = body?.detail;
    const msg =
      (typeof detail === "string" && detail) ||
      detail?.message ||
      detail?.[0]?.msg ||
      `请求失败 (${res.status})`;
    throw new ApiError(res.status, detail, msg);
  }
  return body as T;
}

export const api = {
  meta: () =>
    request<{
      agency: string;
      noticeNo: string;
      engine: string;
      sampleFormId: string;
      catalogFormId: string;
      catalogProtocol: string;
    }>("/meta"),
  accounts: () => request<{ accounts: import("./types").Account[] }>("/accounts"),
  me: () => request<{ username: string; displayName: string; role: string }>("/me"),
  forms: () => request<{ forms: import("./types").FormSummary[] }>("/forms"),
  form: (id: string) => request<import("./types").FormDetail>(`/forms/${id}`),
  createForm: (body: { name: string; description: string; definition: unknown }) =>
    request<import("./types").FormDetail>("/forms", { method: "POST", body: JSON.stringify(body) }),
  saveFormDraft: (id: string, body: { name?: string; description?: string; definition: unknown }) =>
    request<import("./types").FormDetail>(`/forms/${id}/draft`, { method: "PUT", body: JSON.stringify(body) }),
  validateForm: (id: string, definition: unknown) =>
    request<{ errors: import("./types").ValidationError[]; graph: { deps: Record<string, string[]>; order: string[] } }>(
      `/forms/${id}/validate`,
      { method: "POST", body: JSON.stringify({ definition }) },
    ),
  publish: (id: string) =>
    request<import("./types").VersionDetail & { plan: { status: string; buildMs: number; verifiedProbes: number } }>(
      `/forms/${id}/publish`,
      { method: "POST" },
    ),
  version: (id: string) => request<import("./types").VersionDetail>(`/versions/${id}`),
  evaluateVersion: (id: string, answers: Record<string, unknown>) =>
    request<import("./types").Evaluation>(`/versions/${id}/evaluate`, {
      method: "POST",
      body: JSON.stringify({ answers }),
    }),
  preview: (id: string, answers: Record<string, unknown>) =>
    request<import("./types").Evaluation>(`/forms/${id}/preview`, {
      method: "POST",
      body: JSON.stringify({ answers }),
    }),
  createDraft: (body: {
    versionId: string;
    answers: Record<string, unknown>;
    stash?: Record<string, unknown>;
    catalogClaims?: Record<string, import("./types").CatalogClaim>;
  }) => request<import("./types").Draft>("/drafts", { method: "POST", body: JSON.stringify(body) }),
  draft: (id: string) => request<import("./types").Draft>(`/drafts/${id}`),
  saveDraft: (
    id: string,
    body: {
      expectedRevision: number;
      answers: Record<string, unknown>;
      stash: Record<string, unknown>;
      catalogClaims?: Record<string, import("./types").CatalogClaim>;
    },
  ) => request<import("./types").Draft>(`/drafts/${id}`, { method: "PUT", body: JSON.stringify(body) }),
  submit: (
    id: string,
    body: {
      requestNo: string;
      draftRevision: number;
      versionId?: string;
      answers: Record<string, unknown>;
      stash: Record<string, unknown>;
      catalogClaims?: Record<string, import("./types").CatalogClaim>;
    },
  ) =>
    request<{
      submissionId: string;
      idempotentReplay: boolean;
      effective: Record<string, string | boolean | null>;
      versionRevision: number;
      engineUsed?: string;
      ignoredHidden?: string[];
    }>(`/drafts/${id}/submit`, { method: "POST", body: JSON.stringify(body) }),
  submissions: (formId?: string) =>
    request<{ submissions: import("./types").SubmissionSummary[] }>(
      `/submissions${formId ? `?form_id=${formId}` : ""}`,
    ),
  submission: (id: string) => request<Record<string, unknown>>(`/submissions/${id}`),
  rebuildPlan: (versionId: string) =>
    request<{ status: string; buildMs: number; verifiedProbes: number }>(`/versions/${versionId}/plan/rebuild`, {
      method: "POST",
    }),
  bench: (versionId: string, fills: number) =>
    request<{ fills: number; branches: number; interpretedMs: number; compiledMs: number; speedup: number; consistent: boolean }>(
      `/versions/${versionId}/bench`,
      { method: "POST", body: JSON.stringify({ fills }) },
    ),
  benchHistory: () =>
    request<{ runs: { id: string; mode: string; fills: number; branches: number; totalMs: number; perFillMs: number; createdAt: string }[] }>(
      "/bench",
    ),

  // ------------------------------------------------------- fixed catalog protocol
  catalogs: () => request<{ protocol: string; catalogs: CatalogManifest[] }>("/catalogs"),
  catalogManifest: (catalogId: string) =>
    request<CatalogManifest>(`/catalogs/${encodeURIComponent(catalogId)}`),
  catalogPage: (
    p: { catalogId: string; filter: string; page: number; version?: string; simId?: string },
    signal?: AbortSignal,
  ) => {
    const q = new URLSearchParams({ filter: p.filter, page: String(p.page) });
    if (p.version) q.set("version", p.version);
    if (p.simId) q.set("simId", p.simId);
    return request<CatalogPage>(
      `/catalogs/${encodeURIComponent(p.catalogId)}/pages?${q.toString()}`,
      { signal },
    );
  },
  catalogVerify: (body: { catalogId: string; filter: string; version?: string; optionId: string }) =>
    request<CatalogVerifyResult>(`/catalogs/${encodeURIComponent(body.catalogId)}/verify`, {
      method: "POST",
      body: JSON.stringify({ filter: body.filter, version: body.version, optionId: body.optionId }),
    }),

  // ------------------------------------------------------------- local sim controls
  simCreateScript: (body: {
    catalogId: string;
    preset?: string;
    rules?: Record<string, { delayMs?: number; failAttempts?: number; httpError?: number; duplicateItems?: boolean }>;
  }) =>
    request<{ simId: string; catalogId: string; preset?: string; rules: Record<string, unknown> }>(
      "/catalog-sim/scripts",
      { method: "POST", body: JSON.stringify(body) },
    ),
  simReset: () => request<{ ok: boolean; state: unknown }>("/catalog-sim/reset", { method: "POST" }),
  simState: () => request<unknown>("/catalog-sim/state"),
  simSetVersions: (
    catalogId: string,
    body: { activeVersion?: string; activateVersion?: string; retireVersion?: string; retireVersions?: string[] },
  ) =>
    request<CatalogManifest>(`/catalog-sim/catalogs/${encodeURIComponent(catalogId)}/versions`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
};
