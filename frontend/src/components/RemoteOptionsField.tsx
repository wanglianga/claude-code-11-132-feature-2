import { useEffect, useRef, useState } from "react";
import type { CatalogClaim, CatalogOption } from "../types";
import type { FieldDef } from "../engine";
import { api } from "../api";
import {
  CatalogController,
  findIdentityInSnapshot,
  type CatalogSnapshot,
  type LoadMode,
  type LogEntry,
} from "../remote/catalog";
import { httpCatalogTransport } from "../remote/httpTransport";

type ReviewState = "idle" | "checking" | "ok" | "stale" | "unreachable";

interface StaleInfo {
  label: string;
  optionId: string;
  reason: string;
  code: string;
}

const STATUS_TEXT: Record<LogEntry["status"], string> = {
  request: "请求中",
  ok: "成功",
  error: "失败",
  timeout: "超时",
  discarded: "已丢弃",
  aborted: "已取消",
  event: "事件",
};

export function RemoteOptionsField({
  field,
  value,
  claim,
  parentValue,
  parentLabel,
  onChange,
  onClaim,
  disabled,
}: {
  field: FieldDef;
  value: unknown;
  claim?: CatalogClaim | null;
  parentValue: unknown;
  parentLabel?: string;
  onChange: (v: unknown) => void;
  onClaim: (claim: CatalogClaim | null) => void;
  disabled?: boolean;
}) {
  const rb = field.remote!;
  const catalogId = rb.catalogId;
  const candidatePages = rb.candidatePages ?? 3;
  const maxRetries = rb.maxRetries ?? 2;
  const timeoutMs = rb.timeoutMs ?? 9000;
  const initialMode: LoadMode = rb.mode === "serial" ? "serial" : "parallel";

  const parentKey = typeof parentValue === "string" ? parentValue : "";
  const selectedId = typeof value === "string" ? value : null;

  const ctrlRef = useRef<CatalogController | null>(null);
  if (!ctrlRef.current) {
    ctrlRef.current = new CatalogController({
      catalogId,
      transport: httpCatalogTransport,
      mode: initialMode,
      candidatePages,
      maxRetries,
      timeoutMs,
      abortOnSwitch: true,
    });
  }
  const ctrl = ctrlRef.current;
  const [snap, setSnap] = useState<CatalogSnapshot>(() => ctrl.getSnapshot());
  const [mode, setMode] = useState<LoadMode>(initialMode);
  // A persisted selection starts in the "pending review" state on first paint
  // (the mount effect runs the authoritative verify and transitions it).
  const [review, setReview] = useState<ReviewState>(selectedId ? "checking" : "idle");
  const [staleInfo, setStaleInfo] = useState<StaleInfo | null>(null);
  const [logOpen, setLogOpen] = useState(false);

  useEffect(() => ctrl.subscribe(setSnap), [ctrl]);

  // Latest props for the parent-change effect without re-triggering on each render.
  const latestRef = useRef({ selectedId, claim, onChange, onClaim, parentLabel });
  latestRef.current = { selectedId, claim, onChange, onClaim, parentLabel };

  // ---- Load (or reload on parent value / mode change), pinned by the manifest version.
  useEffect(() => {
    if (!parentKey) {
      ctrl.cancel();
      return;
    }
    let alive = true;
    (async () => {
      let version: string | undefined;
      try {
        const m = await api.catalogManifest(catalogId);
        version = m.activeVersion;
      } catch {
        version = undefined; // page endpoint falls back to the active version
      }
      if (!alive) return;
      ctrl.setMode(mode);
      await ctrl.start(parentKey, version);
    })();
    return () => {
      alive = false;
    };
  }, [parentKey, mode, catalogId, ctrl]);

  // ---- Parent value change immediately invalidates the child selection.
  const prevParentRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevParentRef.current;
    prevParentRef.current = parentKey;
    if (prev === null || prev === parentKey) return; // mount handled by review effect
    const cur = latestRef.current;
    if (cur.selectedId) {
      setStaleInfo({
        label: cur.claim?.label ?? cur.selectedId,
        optionId: cur.selectedId,
        reason: parentKey
          ? `上级字段已改为「${latestRef.current.parentLabel ?? parentKey}」（旧过滤值 ${prev} → 新过滤值 ${parentKey}）。原办事点立即置为待重选，旧标签仅作提示，旧身份不再参与任何条件。`
          : `上级字段「${latestRef.current.parentLabel ?? "城市"}」已清空，办事点必须重新选择。`,
        code: "parent_changed",
      });
      cur.onChange(null);
      cur.onClaim(cur.claim ? { ...cur.claim, status: "stale", reason: "parent_changed" } : null);
      setReview("idle");
    }
  }, [parentKey]);

  // ---- Browser refresh recovery: a persisted selection starts as "pending review".
  const reviewRanRef = useRef(false);
  useEffect(() => {
    if (reviewRanRef.current) return;
    reviewRanRef.current = true;
    if (!selectedId) {
      setReview("idle");
      return;
    }
    if (!claim) {
      setReview("stale");
      setStaleInfo({
        label: selectedId,
        optionId: selectedId,
        reason: "草稿中的远程选择缺少目录凭证（版本/过滤值），无法证明身份仍有效，请重新选择。",
        code: "catalog_claim_missing",
      });
      onChange(null);
      onClaim(null);
      return;
    }
    let alive = true;
    const runVerify = () => {
      setReview("checking");
      api
        .catalogVerify({
          catalogId,
          filter: claim.filter,
          version: claim.version,
          optionId: claim.optionId || selectedId,
        })
        .then((r) => {
          if (!alive) return;
          if (r.valid) {
            setReview("ok");
            setStaleInfo(null);
            onClaim({ ...claim, status: "confirmed", label: r.option?.label ?? claim.label });
          } else {
            setReview("stale");
            setStaleInfo({
              label: claim.label ?? claim.optionId ?? selectedId,
              optionId: claim.optionId ?? selectedId,
              reason: r.message,
              code: r.code,
            });
            onChange(null);
            onClaim({ ...claim, status: "stale", reason: r.code });
          }
        })
        .catch(() => {
          if (alive) setReview("unreachable");
        });
    };
    runVerify();
    return () => {
      alive = false;
    };
    // Mount-only recovery review; subsequent changes are driven by user actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = (opt: CatalogOption) => {
    if (disabled || !opt.eligible) return;
    onChange(opt.id);
    onClaim({
      catalogId,
      version: snap.version ?? "",
      filter: snap.filter ?? parentKey,
      optionId: opt.id,
      label: opt.label,
      status: "confirmed",
    });
    setStaleInfo(null);
    setReview("ok");
  };

  // Identity-based recovery offer: only when the NEW catalog generation contains
  // the exact same identity AND it is eligible. Never matched by display name.
  const restoreMatch = staleInfo ? findIdentityInSnapshot(snap, staleInfo.optionId) : null;
  const canRestore = !!restoreMatch && restoreMatch.eligible && !disabled;
  const restoreSameIdentity = () => {
    if (!staleInfo || !restoreMatch || !restoreMatch.eligible) return;
    onChange(restoreMatch.id);
    onClaim({
      catalogId,
      version: snap.version ?? "",
      filter: snap.filter ?? parentKey,
      optionId: restoreMatch.id,
      label: restoreMatch.label,
      status: "confirmed",
    });
    setStaleInfo(null);
    setReview("ok");
  };

  const switchMode = (m: LoadMode) => setMode(m); // effect restarts the load

  const pageNos = Array.from(
    new Set([
      ...Array.from({ length: candidatePages }, (_, i) => i + 1),
      ...Object.keys(snap.pageStates).map(Number),
      ...snap.failedPages,
    ]),
  )
    .filter((p) => p >= 1 && p <= 12)
    .sort((a, b) => a - b);

  const arrivedPages = Object.values(snap.pageStates).filter((s) => s === "ok").length;
  const totalLabel = snap.totalPages == null ? "未知（等待首页回包，不伪造总数）" : `${snap.totalPages} 页`;

  return (
    <div className="catalog-field" id={`f_${field.id}`} data-catalog={catalogId}>
      <div className="cat-toolbar">
        <span className="cat-title">
          <span aria-hidden>🗂</span> 依赖远程目录
          <span className="mono faint small">{catalogId}</span>
        </span>
        <span className="chip accent">{snap.version ? `版本 ${snap.version}` : "版本确认中…"}</span>
        <span className="chip info">父过滤值：{parentKey ? <span className="mono">{parentKey}</span> : "未选择"}</span>
        <div className="seg cat-mode" role="group" aria-label="分页加载组织">
          <button type="button" className={mode === "parallel" ? "on" : ""} onClick={() => switchMode("parallel")} disabled={disabled} title="并行准备多个候选页，再按页游标顺序合并；父值快速变化时可能浪费更多请求">
            并行拉取
          </button>
          <button type="button" className={mode === "serial" ? "on" : ""} onClick={() => switchMode("serial")} disabled={disabled} title="串行逐页往返，在途请求少但等待逐页延迟；每页可独立重试">
            串行逐页
          </button>
        </div>
      </div>

      <div className="cat-statusline">
        <span className="small">
          {parentKey
            ? snap.status === "loading"
              ? `加载中：已到达 ${arrivedPages}/${snap.totalPages == null ? "?" : snap.totalPages} 页 · 总页数 ${totalLabel}`
              : snap.status === "error"
                ? `部分页失败：已到达 ${arrivedPages} 页 · 总页数 ${totalLabel}`
                : `目录就绪：${arrivedPages} 页 · 共 ${totalLabel} · ${snap.merged.length} 个身份`
            : "等待父字段有效值"}
        </span>
        <span className="row wrap" style={{ gap: 6 }}>
          {snap.discarded > 0 && <span className="chip warn" title="旧世代晚到回包已被丢弃，未参与合并">{snap.discarded} 个过期回包已丢弃</span>}
          {snap.aborted > 0 && <span className="chip">{snap.aborted} 个在途请求已取消</span>}
          {snap.retries > 0 && <span className="chip info">逐页重试 {snap.retries} 次</span>}
          {snap.duplicateItemsDeduped > 0 && <span className="chip">去重 {snap.duplicateItemsDeduped} 项</span>}
          {snap.versionMismatches > 0 && <span className="chip danger">版本混包拦截 {snap.versionMismatches}</span>}
          {snap.failedPages.length > 0 && (
            <button type="button" className="btn sm" onClick={() => void ctrl.retryAllFailed()} disabled={disabled}>
              重试失败页（{snap.failedPages.join("、")}）
            </button>
          )}
          <button type="button" className="btn sm ghost" onClick={() => setLogOpen((v) => !v)}>
            {logOpen ? "收起请求日志" : `实际请求日志（${snap.log.length}）`}
          </button>
        </span>
      </div>

      {review === "checking" && claim && (
        <div className="alert info cat-banner">
          <span className="spinner" />
          <span>
            已选「<strong>{claim.label ?? claim.optionId}</strong>」（身份 <span className="mono">{claim.optionId}</span>）刷新后待复核：
            正在按目录版本 <span className="mono">{claim.version}</span> 与父值 <span className="mono">{claim.filter}</span> 做权威核验…
          </span>
        </div>
      )}
      {review === "ok" && selectedId && (
        <div className="cat-review-ok small">
          ✓ 已选身份 <span className="mono">{selectedId}</span> 经目录端复核：同版本 / 同父答案下资格成立。
        </div>
      )}
      {review === "unreachable" && claim && (
        <div className="alert warn cat-banner">
          <span>目录复核请求未完成（网络或超时）——超时不会被当作“不存在”。当前选择暂保留，正式提交时服务端仍会按同版本与父答案权威复核。</span>
          <button type="button" className="btn sm" onClick={() => {
            setReview("checking");
            api
              .catalogVerify({ catalogId, filter: claim.filter, version: claim.version, optionId: claim.optionId || (selectedId ?? "") })
              .then((r) => {
                if (r.valid) {
                  setReview("ok");
                  onClaim({ ...claim, status: "confirmed", label: r.option?.label ?? claim.label });
                } else {
                  setReview("stale");
                  setStaleInfo({ label: claim.label ?? claim.optionId ?? "", optionId: claim.optionId ?? "", reason: r.message, code: r.code });
                  onChange(null);
                  onClaim({ ...claim, status: "stale", reason: r.code });
                }
              })
              .catch(() => setReview("unreachable"));
          }}>
            重新复核
          </button>
        </div>
      )}
      {staleInfo && (
        <div className="alert warn cat-banner cat-stale">
          <div>
            <strong>原选择已失效，需重新选择办事点：</strong>
            <div className="small" style={{ marginTop: 3 }}>
              旧标签「{staleInfo.label}」 · 旧身份 <span className="mono">{staleInfo.optionId}</span>
              {staleInfo.code && <span className="chip" style={{ marginLeft: 6 }}>{staleInfo.code}</span>}
            </div>
            <div className="small" style={{ marginTop: 4 }}>{staleInfo.reason}</div>
            {canRestore && restoreMatch && (
              <div className="cat-restore">
                新目录在<strong>同一身份</strong> <span className="mono">{restoreMatch.id}</span>（显示名「{restoreMatch.label}」）下确认资格成立，
                可显式恢复（不会按相同显示名自动匹配）：
                <button type="button" className="btn sm primary" onClick={restoreSameIdentity} disabled={disabled}>
                  恢复同一身份选择
                </button>
              </div>
            )}
            {!canRestore && staleInfo.code !== "parent_changed" && (
              <div className="small faint" style={{ marginTop: 4 }}>当前目录中未确认到同一身份且资格成立的项；同名项视为不同身份，请勿直接沿用。</div>
            )}
          </div>
        </div>
      )}

      {!parentKey ? (
        <div className="cat-empty">请先选择上级「{parentLabel ?? rb.parentFieldId}」；目录只按父字段的有效取值加载，父值为空时不发起目录请求。</div>
      ) : (
        <div className="cat-pages">
          {pageNos.map((p) => {
            const state = snap.pageStates[p] ?? "pending";
            const data = snap.pages[p];
            return (
              <div className={`cat-page cat-page-${state}`} key={p} data-page={p}>
                <div className="cat-page-head">
                  <span className="cat-page-no">第 {p} 页</span>
                  {state === "ok" && data && <span className="chip ok">{data.items.length} 项 · 游标顺序</span>}
                  {state === "loading" && <span className="chip warn"><span className="spinner" /> 加载中</span>}
                  {state === "pending" && <span className="chip">排队中</span>}
                  {state === "error" && <span className="chip danger">本页失败</span>}
                  {state === "missing" && <span className="chip">无此页</span>}
                  {state === "error" && (
                    <button type="button" className="btn sm" style={{ marginLeft: "auto" }} onClick={() => void ctrl.retryPage(p)} disabled={disabled}>
                      重试第 {p} 页
                    </button>
                  )}
                </div>
                {data ? (
                  <div className="cat-options" role="radiogroup" aria-label={`${field.label} 第 ${p} 页`}>
                    {data.items.map((o) => {
                      const active = selectedId === o.id;
                      const clickable = o.eligible && !disabled;
                      return (
                        <div
                          key={`${p}-${o.id}`}
                          className={`cat-opt ${active ? "sel" : ""} ${!o.eligible ? "ineligible" : ""}`}
                          role="radio"
                          aria-checked={active}
                          aria-disabled={!o.eligible || !!disabled}
                          tabIndex={clickable ? 0 : -1}
                          onClick={() => choose(o)}
                          onKeyDown={(e) => {
                            if (e.key === " " || e.key === "Enter") {
                              e.preventDefault();
                              choose(o);
                            }
                          }}
                        >
                          <span className="mark" />
                          <div className="cat-opt-main">
                            <div className="cat-opt-label">
                              {o.label}
                              {!o.eligible && <span className="chip danger">资格无效·不可选</span>}
                              {active && <span className="chip ok">当前答案</span>}
                            </div>
                            <div className="cat-opt-meta">
                              <span className="mono">{o.id}</span>
                              {o.address && <span> · {o.address}</span>}
                              {o.page != null && <span> · 目录第 {o.page} 页</span>}
                            </div>
                            {o.qualification && <div className="cat-opt-qual">{o.qualification}</div>}
                            {!o.eligible && o.eligibilityReason && (
                              <div className="cat-opt-reason">⚠ {o.eligibilityReason}</div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : state === "error" ? (
                  <div className="cat-page-error">第 {p} 页请求失败（已按页重试 {maxRetries} 次仍未成功）；其他页的已获选项仍可查看，但本页不会伪造数据。</div>
                ) : (
                  <div className="cat-skeletons">
                    {[0, 1, 2].map((i) => (
                      <div className="cat-skeleton" key={i}>
                        <span className="sk-mark" />
                        <span className="sk-line w70" />
                        <span className="sk-line w40" />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {logOpen && <CatalogLog log={snap.log} />}
    </div>
  );
}

function CatalogLog({ log }: { log: LogEntry[] }) {
  const rows = log.slice(-80).reverse();
  return (
    <div className="cat-log">
      <div className="cat-log-head">
        <strong>实际请求 / 世代日志</strong>
        <span className="hint">按时间倒序；同一页的每次尝试各占一行，旧世代回包标记为“已丢弃”。</span>
      </div>
      <div className="cat-log-scroll">
        <table className="cat-log-table">
          <thead>
            <tr>
              <th>#</th><th>世代</th><th>页</th><th>尝试</th><th>过滤值</th><th>版本</th><th>状态</th><th>耗时</th><th>说明</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.seq} className={`log-${e.status}`}>
                <td className="mono">{e.seq}</td>
                <td className="mono">e{e.epoch}</td>
                <td>{e.page === 0 ? "—" : e.page}</td>
                <td>{e.type === "request" ? e.attempt : "—"}</td>
                <td className="mono">{e.filter}</td>
                <td className="mono">{e.version ?? "?"}</td>
                <td><span className={`log-status log-status-${e.status}`}>{STATUS_TEXT[e.status]}</span></td>
                <td className="mono">{e.durationMs != null ? `${e.durationMs}ms` : "…"}</td>
                <td className="log-note">{e.note ?? e.errorCode ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
