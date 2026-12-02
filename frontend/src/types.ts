export type FieldType = "text" | "boolean" | "single_select" | "decimal" | "remote_options";

export interface FieldOption {
  value: string;
  label: string;
}

export type RemoteLoadMode = "serial" | "parallel";

/** Fixed binding of a remote_options field to a registered local catalog. */
export interface RemoteBinding {
  catalogId: string;
  parentFieldId: string;
  mode?: RemoteLoadMode;
  candidatePages?: number;
  maxRetries?: number;
  timeoutMs?: number;
}

/** Receipt pinned at catalog load time; carried with the draft/submission. */
export interface CatalogClaim {
  catalogId: string;
  version: string;
  filter: string;
  optionId: string;
  label?: string;
  status?: "confirmed" | "stale";
  reason?: string;
}

export interface CatalogOption {
  id: string;
  label: string;
  eligible: boolean;
  qualification?: string;
  address?: string;
  eligibilityReason?: string;
  page?: number;
}

export interface CatalogPage {
  protocol: string;
  catalogId: string;
  version: string;
  versionStatus?: string;
  filter: string;
  filterLabel?: string;
  page: number;
  totalPages: number;
  pageSize?: number;
  items: CatalogOption[];
  duplicated?: boolean;
  sim?: { simId?: string; attempt?: number; delayMs?: number } | null;
}

export interface CatalogVersionInfo {
  version: string;
  label?: string;
  releasedAt?: string;
  status: "active" | "retired" | "available" | "unknown";
}

export interface CatalogManifest {
  protocol: string;
  catalogId: string;
  title: string;
  description?: string;
  pageSize: number;
  filterField?: string;
  filters?: { value: string; label: string }[];
  activeVersion: string;
  versions: CatalogVersionInfo[];
}

export interface CatalogVerifyResult {
  catalogId: string;
  filter: string;
  version: string;
  versionStatus: string;
  currentVersion: string;
  optionId: string;
  valid: boolean;
  code: string;
  message: string;
  option: (CatalogOption & { page?: number }) | null;
}

export type CondExpr =
  | { kind: "and"; items: CondExpr[] }
  | { kind: "or"; items: CondExpr[] }
  | { kind: "not"; item: CondExpr }
  | { kind: "isEmpty"; fieldId: string }
  | { kind: "equals"; fieldId: string; operand: unknown }
  | { kind: "num"; fieldId: string; op: "lt" | "le" | "gt" | "ge"; operand: unknown };

export interface FieldDef {
  id: string;
  label: string;
  position: number;
  type: FieldType;
  required: boolean;
  condition: CondExpr | null;
  options?: FieldOption[];
  scale?: number;
  remote?: RemoteBinding;
}

export interface Definition {
  schemaVersion: 1;
  fields: FieldDef[];
}

export interface ValidationError {
  code: string;
  message: string;
  fieldId?: string;
  refId?: string;
  cycle?: string[];
}

export interface FormSummary {
  id: string;
  name: string;
  description: string;
  revision: number;
  status: string;
  updated_at: string;
  updated_by: string;
  versionCount: number;
  latestVersionRevision: number | null;
}

export interface VersionSummary {
  id: string;
  revision: number;
  created_at: string;
  definition_hash: string;
  published_engine?: string;
}

export interface FormDetail extends FormSummary {
  definition: Definition | null;
  validationErrors: ValidationError[];
  graph: { deps: Record<string, string[]>; order: string[] };
  versions: VersionSummary[];
}

export interface VersionDetail {
  id: string;
  formId: string;
  revision: number;
  definition: Definition;
  definition_hash: string;
  created_at: string;
  graph: { deps: Record<string, string[]>; order: string[] };
  planStatus: string;
  evalMode: "compiled" | "interpreted";
}

export interface Evaluation {
  visible: string[];
  effective: Record<string, string | boolean | null>;
  errors: { fieldId: string; code: string; message: string }[];
  ignoredHidden: string[];
  ignoredUnknown: string[];
}

export interface Draft {
  id: string;
  formId: string;
  versionId: string;
  versionRevision: number;
  answers: Record<string, unknown>;
  stash: Record<string, unknown>;
  catalogClaims?: Record<string, CatalogClaim>;
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  evaluation?: Evaluation;
}

export interface SubmissionSummary {
  id: string;
  formId: string;
  form_name: string;
  versionId: string;
  version_revision: number;
  request_no: string;
  engine_used: string;
  created_by: string;
  createdAt: string;
  effective: Record<string, string | boolean | null>;
}

export interface Account {
  username: string;
  displayName: string;
  role: string;
  password: string;
}
