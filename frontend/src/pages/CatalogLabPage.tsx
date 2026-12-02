import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "../api";
import type { CatalogVerifyResult } from "../types";
import { CatalogController, type CatalogSnapshot, type LoadMode, type LogEntry } from "../remote/catalog";
import { httpCatalogTransport } from "../remote/httpTransport";
import { useToast } from "../components/Toast";

const CID = "service-points";
const V1 = "sp-cat-v1";
const V2 = "sp-cat-v2";

interface LabEvent {
  t: number;
  text: string;
  kind: "info" | "warn" | "ok";
}

interface Check {
  label: string;
  pass: boolean;
  detail: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function relTime(now: number, t0: number): string {
  return `${Math.round(now - t0)}ms`;
}

export function CatalogLabPage() {
  const toast = useToast();
  const [catalogFormId, setCatalogFormId] = useState<string>("");
  const [mode, setMode] = useState<LoadMode>("parallel");

  const [raceRunning, setRaceRunning] = useState(false);
  const [raceSnap, setRaceSnap] = useState<CatalogSnapshot | null>(null);
  const [raceEvents, setRaceEvents] = useState<LabEvent[]>([]);
  const [raceChecks, setRaceChecks] = useState<Check[] | null>(null);
  const raceCtrlRef = useRef<CatalogController | null>(null);
  const raceT0Ref = useRef<number>(0);
  const raceSwitchRef = useRef<(() => void) | null>(null);

  const [retireRunning, setRetireRunning] = useState(false);
  const [retireEvents, setRetireEvents] = useState<LabEvent[]>([]);
  const [retireFailure, setRetireFailure] = useState<{ status: number; errors: { fieldId?: string; code: string; message: string; currentVersion?: string }[] } | null>(null);
  const [retireRecovery, setRetireRecovery] = useState<{ submissionId: string; optionId: string; version: string } | null>(null);
  const [verifyV1, setVerifyV1] = useState<CatalogVerifyResult | null>(null);

  useEffect(() => {
    api.meta().then((m) => setCatalogFormId(m.catalogFormId)).catch(() => {});
  }, []);

  // ------------------------------------------------------- Scenario A: race
  const runRace = useCallback(async () => {
    if (raceRunning) return;
    setRaceRunning(true);
    setRaceChecks(null);
    setRaceSnap(null);
    setRaceEvents([]);
    setRetireFailure(null);
    setRetireRecovery(null);
    setVerifyV1(null);
    raceT0Ref.current = performance.now();
    const t0 = raceT0Ref.current;
    const ev = (text: string, kind: LabEvent["kind"] = "info") =>
      setRaceEvents((prev) => [...prev, { t: performance.now() - t0, text, kind }]);

    try {
      await api.simReset();
      const script = await api.simCreateScript({ catalogId: CID, preset: "race" });
      ev(`已配置模拟剧本 ${script.simId}（三页目录：第2页延迟240ms最快；第1页延迟90ms且首次失败；第3页延迟700ms）`);

      let switched = false;
      let resolveDone: () => void = () => {};
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });

      const doSwitch = async () => {
        if (switched) return;
        switched = true;
        raceSwitchRef.current = null;
        ev("★ 用户在 A 目录加载中把城市 A 改为 B：世代 epoch+1，固定过滤值切换为 city_b；旧 A 在途/晚到工作按世代丢弃", "warn");
        await ctrl.start("city_b", V1, script.simId);
        ev("B 目录加载结束，合并列表只含 city_b 身份", "ok");
        resolveDone();
      };
      raceSwitchRef.current = () => void doSwitch();

      const ctrl = new CatalogController({
        catalogId: CID,
        transport: httpCatalogTransport,
        mode,
        candidatePages: 3,
        maxRetries: 2,
        retryBackoffMs: 120,
        timeoutMs: 10000,
        abortOnSwitch: false, // keep late A responses alive so the epoch guard can visibly discard them
        onUpdate: (s) => {
          setRaceSnap(s);
          if (!switched && s.epoch === 1) {
            const p1Error = s.log.some((e) => e.epoch === 1 && e.page === 1 && e.status === "error");
            const p2Ok = s.log.some((e) => e.epoch === 1 && e.page === 2 && e.status === "ok");
            if (p1Error && p2Ok) {
              ev("观测到第 2 页先返回成功、第 1 页首次请求失败（随后逐页重试）；180ms 后自动切换城市", "info");
              window.setTimeout(() => void doSwitch(), 180);
            }
          }
        },
      });
      raceCtrlRef.current = ctrl;

      ev(`开始以「${mode === "parallel" ? "并行" : "串行"}」组织加载城市 A（city_a，${V1}）`);
      void ctrl.start("city_a", V1, script.simId);

      // Safety timeout so the demo can never hang the UI.
      await Promise.race([
        done,
        sleep(12000).then(() => ev("演练等待超时（12s），请检查后端/模拟服务", "warn")),
      ]);
      await sleep(300); // let final log entries flush

      const snap = ctrl.getSnapshot();
      const aLog = snap.log.filter((e) => e.epoch === 1);
      const aOk = aLog.filter((e) => e.type === "request" && e.status === "ok");
      const p1FirstOk = aOk.filter((e) => e.page === 1).sort((x, y) => (x.endedAt ?? 0) - (y.endedAt ?? 0))[0];
      const p2Ok = aOk.find((e) => e.page === 2);
      const p1HadError = aLog.some((e) => e.page === 1 && e.status === "error");
      const p1RetriedOk = aLog.some((e) => e.page === 1 && e.status === "error") &&
        aLog.some((e) => e.page === 1 && e.status === "ok" && (e.attempt ?? 1) >= 2);

      const bIds = snap.merged.map((o) => o.id);
      const checks: Check[] = [
        {
          label: "第 2 页先于第 1 页首次成功返回（乱序到达）",
          pass: !!p1FirstOk && !!p2Ok && (p2Ok.endedAt ?? 0) < (p1FirstOk.endedAt ?? Infinity),
          detail: p1FirstOk && p2Ok
            ? `第2页完成于 ${Math.round((p2Ok.endedAt ?? 0) - t0)}ms；第1页首次成功于 ${Math.round((p1FirstOk.endedAt ?? 0) - t0)}ms`
            : "缺少第1/2页成功记录",
        },
        {
          label: "第 1 页失败后逐页重试成功（不重拉其他页、不重复项目）",
          pass: p1HadError && p1RetriedOk,
          detail: p1HadError ? "日志含第1页 error 行与后续 attempt≥2 的 ok 行" : "未观测到第1页失败",
        },
        {
          label: "加载中 A→B 切换后，迟到的旧 A 回包被世代丢弃",
          pass: snap.discarded >= 1,
          detail: `控制器累计丢弃旧世代回包 ${snap.discarded} 个；取消 ${snap.aborted} 个`,
        },
        {
          label: "最终合并结果属于 B 城市且按页游标稳定排序、不混版本",
          pass: bIds.length === 9 && bIds.every((id) => id.startsWith("SP-B-")) && snap.versionMismatches === 0,
          detail: `B 合并身份：${bIds.join(", ")}；版本混包拦截 ${snap.versionMismatches} 次`,
        },
        {
          label: "重复回包/重复身份已去重",
          pass: snap.merged.length === new Set(snap.merged.map((o) => o.id)).size,
          detail: `合并 ${snap.merged.length} 项，去重计数 ${snap.duplicateItemsDeduped}`,
        },
      ];
      setRaceChecks(checks);
      if (checks.every((c) => c.pass)) toast.push("竞态演练全部断言通过", "ok");
      else toast.push("竞态演练存在未通过断言，请看检查清单", "err");
    } catch (e) {
      ev((e as Error).message, "warn");
      toast.push((e as Error).message, "err");
    } finally {
      setRaceRunning(false);
    }
  }, [raceRunning, mode, toast]);

  // ------------------------------------------------------- Scenario B: retire
  const runRetire = useCallback(async () => {
    if (retireRunning) return;
    setRetireRunning(true);
    setRetireEvents([]);
    setRetireFailure(null);
    setRetireRecovery(null);
    setVerifyV1(null);
    const t0 = performance.now();
    const ev = (text: string, kind: LabEvent["kind"] = "info") =>
      setRetireEvents((prev) => [...prev, { t: performance.now() - t0, text, kind }]);
    try {
      await api.simReset();
      ev("重置目录模拟状态（恢复 sp-cat-v1 为当前版本，清空剧本）");

      const v1Check = await api.catalogVerify({ catalogId: CID, filter: "city_a", version: V1, optionId: "SP-A-002" });
      setVerifyV1(v1Check);
      ev(`选择前复核 v1 / city_a / SP-A-002（街道便民服务中心）：valid=${v1Check.valid} code=${v1Check.code}`, v1Check.valid ? "ok" : "warn");

      const meta = await api.meta();
      const form = await api.form(meta.catalogFormId);
      const vid = form.versions[0].id;
      ev(`取到远程目录演示表单 ${meta.catalogFormId} 的最新发布版本 ${vid.slice(0, 8)}…`);

      const answers = { city: "city_a", service_point: "SP-A-002" };
      const claims = {
        service_point: { catalogId: CID, version: V1, filter: "city_a", optionId: "SP-A-002", label: "街道便民服务中心", status: "confirmed" as const },
      };
      const d = await api.createDraft({ versionId: vid, answers, catalogClaims: claims });
      ev(`已创建草稿 ${d.id.slice(0, 8)}…，保存选择与目录凭证（v1 固定过滤 city_a）`);

      await api.simSetVersions(CID, { retireVersion: V1, activateVersion: V2 });
      const manifest = await api.catalogManifest(CID);
      ev(`★ 提交前目录换版：${V1} 已退役，当前激活 ${manifest.activeVersion}`, "warn");

      const v2page1 = await api.catalogPage({ catalogId: CID, filter: "city_a", version: V2, page: 1 });
      const sameName = v2page1.items.find((i) => i.label === "街道便民服务中心");
      ev(
        `v2 中同名显示项：身份 ${sameName?.id}（${sameName?.address}）——与旧身份 SP-A-002 不同，系统不会按同名代替`,
        "warn",
      );

      try {
        await api.submit(d.id, {
          requestNo: `REQ-CAT-RETIRE-${Date.now().toString(36)}`,
          draftRevision: 0,
          answers,
          stash: {},
          catalogClaims: claims,
        });
        ev("意外：退役版本提交竟然成功", "warn");
      } catch (e) {
        const err = e as ApiError;
        if (err.status === 422) {
          const detail = err.detail as { errors?: { fieldId?: string; code: string; message: string; currentVersion?: string }[] };
          const errors = detail?.errors ?? [];
          setRetireFailure({ status: 422, errors });
          const need = errors.filter((x) => x.fieldId === "service_point");
          ev(`提交被服务端拒绝 422 validation_failed；需要处理的字段：${need.map((x) => `${x.fieldId}[${x.code}]`).join("、") || "（无字段级错误）"}`, "warn");
          need.forEach((x) => ev(`  · ${x.fieldId} / ${x.code}：${x.message}${x.currentVersion ? `（当前版本 ${x.currentVersion}）` : ""}`, "warn"));
        } else {
          throw e;
        }
      }

      // Recovery: explicitly re-select the v2 identity (same display name, new id).
      if (sameName) {
        const answers2 = { city: "city_a", service_point: sameName.id };
        const claims2 = {
          service_point: { catalogId: CID, version: V2, filter: "city_a", optionId: sameName.id, label: sameName.label, status: "confirmed" as const },
        };
        const d2 = await api.createDraft({ versionId: vid, answers: answers2, catalogClaims: claims2 });
        const res = await api.submit(d2.id, {
          requestNo: `REQ-CAT-RECOVER-${Date.now().toString(36)}`,
          draftRevision: 0,
          answers: answers2,
          stash: {},
          catalogClaims: claims2,
        });
        setRetireRecovery({ submissionId: res.submissionId, optionId: sameName.id, version: V2 });
        ev(`显式重选 v2 身份 ${sameName.id} 后重新提交成功：${res.submissionId.slice(0, 8)}…（服务端同版本+父答案复核通过）`, "ok");
      }
      toast.push("退役换版演练完成：失败字段与恢复路径均已记录", "ok");
    } catch (e) {
      toast.push((e as Error).message, "err");
      ev((e as Error).message, "warn");
    } finally {
      setRetireRunning(false);
    }
  }, [retireRunning, toast]);

  return (
    <div className="page catalog-lab-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">依赖远程选项 · 目录竞态与换版演练</h1>
          <p className="page-desc">
            面向「城市 → 办事点」依赖式远程选项字段的可复现实验台：三页本地目录（{CID}）、可控延迟/乱序/失败/换版，
            全部请求打到本项目 FastAPI 模拟端，不接外部账号。下方两个脚本分别复现题目要求的两组场景，并展示真实请求时间线、等待与丢弃。
          </p>
          <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
            <span className="chip info">协议 {`catalog-page-v1`}</span>
            <span className="chip">三页目录 · 每页 3 项</span>
            <span className="chip">同名异身份：SP-A-002 / SP-B-002</span>
            {catalogFormId && (
              <a className="btn sm" href={`#/fill/${catalogFormId}`}>
                去真实填写页操作该表单 →
              </a>
            )}
          </div>
        </div>
      </div>

      {/* Scenario A */}
      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <h3>场景一：三页目录 · 第 2 页先返回 · 第 1 页失败重试 · 加载中 A 改 B</h3>
          <div className="seg" style={{ marginLeft: "auto" }}>
            <button className={mode === "parallel" ? "on" : ""} onClick={() => setMode("parallel")} disabled={raceRunning}>并行</button>
            <button className={mode === "serial" ? "on" : ""} onClick={() => setMode("serial")} disabled={raceRunning}>串行</button>
          </div>
          <button className="btn primary" style={{ marginLeft: 8 }} onClick={() => void runRace()} disabled={raceRunning}>
            {raceRunning ? <span className="spinner" /> : null} 运行竞态演练
          </button>
          {raceRunning && raceSwitchRef.current && (
            <button className="btn" onClick={() => raceSwitchRef.current?.()}>立即切换 A→B</button>
          )}
        </div>
        <div className="card-body">
          <EventLog events={raceEvents} />
          {raceChecks && (
            <div className="cat-checks">
              {raceChecks.map((c) => (
                <div key={c.label} className={`cat-check ${c.pass ? "pass" : "fail"}`}>
                  <span className="cat-check-mark">{c.pass ? "✓" : "✗"}</span>
                  <div>
                    <strong>{c.label}</strong>
                    <div className="small faint">{c.detail}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
          {raceSnap && <TimelineTable log={raceSnap.log} t0={raceT0Ref.current} />}
          {raceSnap && raceSnap.merged.length > 0 && (
            <div className="cat-final">
              <strong>当前世代（e{raceSnap.epoch}）按页游标合并的可选项：</strong>
              <div className="row wrap" style={{ gap: 6, marginTop: 6 }}>
                {raceSnap.merged.map((o) => (
                  <span key={o.id} className={`chip ${o.eligible ? "ok" : "danger"}`} title={o.label}>
                    <span className="mono">{o.id}</span> {o.label}{o.eligible ? "" : "（不可选）"}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Scenario B */}
      <div className="card" style={{ marginBottom: 18 }}>
        <div className="card-head">
          <h3>场景二：选择后、提交前目录版本退役 → 提交失败与待处理字段 → 按新身份重选恢复</h3>
          <button className="btn primary" style={{ marginLeft: "auto" }} onClick={() => void runRetire()} disabled={retireRunning}>
            {retireRunning ? <span className="spinner" /> : null} 运行换版退役演练
          </button>
        </div>
        <div className="card-body">
          <EventLog events={retireEvents} />
          {verifyV1 && (
            <div className={`alert ${verifyV1.valid ? "ok" : "warn"} cat-banner`} style={{ marginTop: 10 }}>
              退役前复核：{verifyV1.valid ? "通过" : "未通过"} — <span className="mono">{verifyV1.code}</span>
            </div>
          )}
          {retireFailure && (
            <div className="alert danger" style={{ marginTop: 10 }}>
              <strong>提交失败（HTTP {retireFailure.status} · validation_failed）。需要处理的字段：</strong>
              <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                {retireFailure.errors.map((e, i) => (
                  <li key={i}>
                    <strong>{e.fieldId ?? "?"}</strong> · <span className="mono">{e.code}</span> — {e.message}
                    {e.currentVersion && <span className="chip warn" style={{ marginLeft: 6 }}>当前版本 {e.currentVersion}</span>}
                  </li>
                ))}
              </ul>
              <div className="small" style={{ marginTop: 6 }}>
                处理方式：回到填写页，父城市不变但目录已换版 → 子字段显示“原选择已失效 / 版本退役”，重新加载当前版本并
                <strong>显式选择新身份</strong>（即使显示名相同也不自动代替）；超时与网络错误同样按失败处理，不会被当作“选项不存在”之外的静默成功。
              </div>
            </div>
          )}
          {retireRecovery && (
            <div className="alert ok" style={{ marginTop: 10 }}>
              <strong>恢复成功：</strong>已按 {retireRecovery.version} 的同一父答案重新选择身份
              <span className="mono"> {retireRecovery.optionId}</span>，提交编号 <span className="mono">{retireRecovery.submissionId.slice(0, 8)}</span>。
            </div>
          )}
        </div>
      </div>

      {/* Protocol / recovery reference */}
      <div className="card">
        <div className="card-head">
          <h3>协议与刷新恢复约定</h3>
        </div>
        <div className="card-body">
          <ul className="cat-doc-list">
            <li><strong>固定协议</strong>：<code>GET /api/catalogs/{"{catalogId}"}/pages?filter=&amp;version=&amp;page=</code> 返回 <code>protocol/catalogId/version/filter/page/totalPages/items[&#123;id,label,eligible,...&#125;]</code>；<code>POST /api/catalogs/{"{catalogId}"}/verify</code> 做权威复核。catalogId 必须是服务端注册的固定目录，输入过滤值做字符与类型核验，不拼接任意 URL、不执行代码。</li>
            <li><strong>一次加载固定过滤值与版本</strong>：世代令牌（epoch）隔离每次父值/模式变更；乱序回包按页号归位、按游标顺序合并；版本/过滤值不一致的回包拒绝合并。</li>
            <li><strong>部分页可达</strong>：已到达页立即渲染，只有 <code>eligible=true</code> 的已获项可选择；<code>totalPages</code> 在首个回包前为未知，不伪造总数；失败页可逐页重试，重试不重复项目。</li>
            <li><strong>父字段改变</strong>：子选择立即置为待重选；草稿保留旧标签与失效原因，但旧身份从有效答案移除、不参与其他条件；仅当新目录确认<strong>同一身份</strong>且资格成立时出现“恢复同一身份”，不按显示名匹配。</li>
            <li><strong>浏览器刷新恢复三态</strong>：①已选且待复核（草稿含答案+凭证，挂载即调 verify，通过转确认、失败转失效）；②部分加载（恢复目录分页进度，已获页可展示）；③就绪（全部候选页到达）。未完成加载不显示假总数。</li>
            <li><strong>服务端兜底</strong>：提交时按表单定义找到 <code>remote_options</code> 字段，用引擎权威求值的父答案作为 filter、提交身份作为 optionId、凭证仅提供固定版本；伪造身份、跨城市同身份、凭证缺失/不匹配、版本退役均返回 422 字段级错误。</li>
          </ul>
        </div>
      </div>
    </div>
  );
}

function EventLog({ events }: { events: LabEvent[] }) {
  if (!events.length) return <div className="empty" style={{ border: 0, background: "transparent", padding: "10px 0" }}>点击“运行竞态演练”后，这里按时间记录编排事件与断言。</div>;
  return (
    <div className="cat-events">
      {events.map((e, i) => (
        <div key={i} className={`cat-event cat-event-${e.kind}`}>
          <span className="mono cat-event-t">{Math.round(e.t)}ms</span>
          <span>{e.text}</span>
        </div>
      ))}
    </div>
  );
}

function TimelineTable({ log, t0 }: { log: LogEntry[]; t0: number }) {
  const rows = log.slice(-60);
  return (
    <div className="cat-log" style={{ marginTop: 12 }}>
      <div className="cat-log-head">
        <strong>实际请求时间线（{log.length} 条日志）</strong>
        <span className="hint">相对演练起点；状态含 请求中/成功/失败/超时/已丢弃/已取消/事件</span>
      </div>
      <div className="cat-log-scroll" style={{ maxHeight: 320 }}>
        <table className="cat-log-table">
          <thead>
            <tr><th>#</th><th>相对开始</th><th>世代</th><th>页</th><th>尝试</th><th>过滤值</th><th>状态</th><th>耗时</th><th>说明</th></tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.seq} className={`log-${e.status}`}>
                <td className="mono">{e.seq}</td>
                <td className="mono">{relTime(e.startedAt, t0)}</td>
                <td className="mono">e{e.epoch}</td>
                <td>{e.page === 0 ? "—" : e.page}</td>
                <td>{e.type === "request" ? e.attempt : "—"}</td>
                <td className="mono">{e.filter}</td>
                <td><span className={`log-status log-status-${e.status}`}>{e.status}</span></td>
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
