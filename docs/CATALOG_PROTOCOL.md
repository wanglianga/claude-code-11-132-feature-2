# 依赖式远程选项字段 · 固定目录协议 `catalog-page-v1`

本文件定义题目要求的“依赖式远程选项字段”的发布协议、字段绑定、加载组织、竞态与换版语义、刷新恢复和服务端复核。实现位于：

- 后端目录与协议：`backend/app/catalog/`（`service.py` 数据/权威复核、`routes.py` HTTP、`data/service_points.json` 随项目分发的本地三页目录）
- 前端加载状态机：`frontend/src/remote/catalog.ts`（框架无关、可注入传输）
- 前端字段组件：`frontend/src/components/RemoteOptionsField.tsx`
- 场景演练台：`frontend/src/pages/CatalogLabPage.tsx`（导航“目录竞态演练” `#/catalog`）
- 命令行演练：`backend/scripts/catalog_demo.py`
- 测试：`backend/tests/test_catalog.py`（20 例）、`frontend/src/__tests__/catalogLoader.test.ts`（14 例）、`RemoteOptionsField.ssr.test.tsx`（3 例）

**不连接任何外部账号/政务系统**；目录是项目内固定数据，服务端只允许访问已注册的 `catalogId`，客户端不拼接任意 URL、不执行代码。

---

## 1. 字段绑定（表单定义中的 `remote`）

```jsonc
{
  "id": "service_point",          // 字段稳定身份
  "label": "办事点（远程分页目录）",
  "type": "remote_options",
  "required": true,
  "condition": null,              // 仍可参与既有显示条件引擎
  "remote": {
    "catalogId": "service-points",          // 必须是服务端已注册固定目录
    "parentFieldId": "city",                // 父字段；必须是 single_select（固定有效值集合）
    "mode": "parallel",                     // "serial" | "parallel"，初始加载组织（UI 可切换）
    "candidatePages": 3,                    // 固定配置的候选页（并行扇出宽度/串行上限），1..12
    "maxRetries": 2,                        // 每页失败后的额外逐页重试次数，0..5
    "timeoutMs": 9000                       // 单页超时，500..60000
  }
}
```

设计期校验（`backend/app/core/model.py`）：类型已加入 `FIELD_TYPES`；`remote` 结构、取值范围、`catalogId` 已注册（否则 `remote_catalog_unknown`）、父字段存在且为 `single_select`（否则 `remote_parent_unknown` / `remote_parent_type` / `remote_parent_self`）。条件中对 `remote_options` 的 `equals` 操作数按“非空身份字符串”核验（身份随目录版本变化，不在设计期 cross-check 目录）。

答案值（`answers[fieldId]`）是**选项身份字符串**（如 `"SP-A-002"`），与 `single_select` 的 value 一样参与条件引擎与必填校验；目录凭证单独存放在 `catalogClaims[fieldId]`：

```jsonc
{
  "catalogId": "service-points",
  "version": "sp-cat-v1",     // 本次加载固定的目录版本
  "filter": "city_a",         // 本次加载固定的父字段有效值
  "optionId": "SP-A-002",     // 选中的选项身份
  "label": "街道便民服务中心", // 显示名快照（仅用于草稿旧标签展示）
  "status": "confirmed" | "stale",
  "reason": "..."             // 失效原因（可选）
}
```

凭证随草稿持久化（`draft.catalog_claims` JSONB 列，启动时幂等 `ADD COLUMN IF NOT EXISTS`），并随提交上送。

## 2. HTTP 协议

所有接口带本地账号头 `X-User`（`admin/clerk/reviewer`，均为虚构账号），返回统一 `{"detail": {"code", "message", ...}}` 错误体。

### 2.1 目录清单

- `GET /api/catalogs` → `{ protocol, catalogs: [Manifest] }`
- `GET /api/catalogs/{catalogId}` → Manifest：

```json
{
  "protocol": "catalog-page-v1",
  "catalogId": "service-points",
  "title": "社区办事点目录（项目本地模拟目录）",
  "pageSize": 3,
  "filters": [{ "value": "city_a", "label": "城市A · 东城区" }, { "value": "city_b", "label": "城市B · 西城区" }],
  "activeVersion": "sp-cat-v1",
  "versions": [
    { "version": "sp-cat-v1", "label": "2026 春季版", "status": "active" },
    { "version": "sp-cat-v2", "label": "2026 冬季版", "status": "available" }
  ]
}
```

版本状态：`active` / `available`（已知未激活）/ `retired` / `unknown`。

### 2.2 分页读取（页可独立请求）

`GET /api/catalogs/{catalogId}/pages?filter=<父有效值>&version=<版本>&page=<从1开始>&simId=<可选模拟剧本>`

响应：

```json
{
  "protocol": "catalog-page-v1",
  "catalogId": "service-points",
  "version": "sp-cat-v1",
  "versionStatus": "active",
  "filter": "city_a",
  "filterLabel": "城市A · 东城区",
  "page": 1,
  "totalPages": 3,
  "pageSize": 3,
  "items": [
    { "id": "SP-A-001", "label": "东城区政务服务中心", "eligible": true,
      "qualification": "可办理社保、医保、民政综合事项", "address": "东城区幸福路 12 号" },
    { "id": "SP-A-004", "label": "景山街道办事站", "eligible": false,
      "eligibilityReason": "系统升级中，预计 2026-12-05 恢复取号", "qualification": "", "address": "..." }
  ],
  "sim": null
}
```

- `filter` 做类型/字符核验：必须匹配 `^[A-Za-z0-9_-]{1,64}$`，且在该版本目录中存在 → 否则 `400 catalog_filter_invalid` / `catalog_filter_unknown`。
- `version` 匹配 `^[A-Za-z0-9._-]{1,64}$`；未知版本 `404 catalog_version_unknown`；省略时取当前激活版本并在回包回显。
- `page` 为 `>=1` 整数（FastAPI 校验，非法 `422`）；超出 `totalPages` → `404 catalog_page_out_of_range`。
- 每个选项同时给出**身份 `id`、显示名 `label`、有效资格 `eligible`（+ `eligibilityReason`）**。显示名相同仍以身份区分：城市 A 与城市 B 都有“街道便民服务中心”，身份分别为 `SP-A-002`、`SP-B-002`；v2 中该显示名对应新身份 `SP-A-010`（旧 `SP-A-002` 在 v2 不存在）。

### 2.3 权威复核

`POST /api/catalogs/{catalogId}/verify`，体 `{filter, version, optionId}` →

```json
{ "valid": false, "code": "catalog_version_retired",
  "catalogId": "service-points", "filter": "city_a", "version": "sp-cat-v1",
  "versionStatus": "retired", "currentVersion": "sp-cat-v2", "optionId": "SP-A-002",
  "message": "目录版本 sp-cat-v1 已退役（当前版本 sp-cat-v2）；请……显式重选……不会用当前版本中的同名项自动代替原身份。",
  "option": null }
```

业务拒绝返回 **200 + `valid:false`**（供前端“待复核”使用）；协议/形状错误返回 4xx。`code` 取值：`ok`、`catalog_version_retired`、`catalog_version_unknown`、`catalog_option_unknown`（伪造身份/跨城市身份/版本中不存在）、`catalog_option_ineligible`。

### 2.4 本地故障注入模拟端（仅演示/测试）

- `POST /api/catalog-sim/scripts`：`{catalogId, preset?: "race"|"race-fast"|"duplicate", rules?: {"city_a|1": {delayMs, failAttempts, httpError, duplicateItems}}}` → `{simId}`。规则键为 `filter|page` 或 `*|page`；页请求带 `simId` 后按剧本延迟、前 N 次失败（默认 500 `catalog_page_failed`）、或回包重复项。
- `POST /api/catalog-sim/reset`：清空剧本并把版本状态恢复为打包默认（v1 active）。
- `GET /api/catalog-sim/state`：当前版本状态与剧本/尝试计数。
- `POST /api/catalog-sim/catalogs/{catalogId}/versions`：`{retireVersion, activateVersion}` 复现目录换版/退役。

## 3. 加载组织与竞态保证（前端 `CatalogController`）

- **世代令牌 epoch**：每次 `start(filter, version)`（父值或模式变化）递增 epoch 并固定本代的 `filter` 与 `version`。所有回包/失败在落库前检查 epoch；旧世代晚到的成功回包标记 `discarded` 并计数，绝不合并；切换时默认 `AbortController` 取消旧在途请求（Lab 演练用 `abortOnSwitch:false` 让迟到成功回包真正到达并被世代丢弃，以展示“丢弃在途工作”）。
- **两种组织，同一套逐页重试**：
  - `parallel`：对固定候选页 `1..candidatePages` 并发请求；每页独立重试（`maxRetries+1` 次尝试，退避）；结果按页号存入 `pages[page]`，合并时始终按**页游标顺序** `1,2,3…` 遍历，因此第 2 页先返回也不会乱序。
  - `serial`：先请求第 1 页（其回包给出 `totalPages`），再逐页串行；某页耗尽重试后链路暂停，`retryPage(p)` 只重拉该页并从断点继续。
  - 两路都**逐页重试、不重拉其他页**；页以页号为键整体替换，合并按选项 `id` 去重，重复回包/重复行不会产生重复项目。
- **版本/过滤不混包**：回包的 `protocol/catalogId/filter` 必须与本代 pin 一致；版本与 pin 不一致时拒绝合并并计 `versionMismatches`，按失败重试。
- **部分页可展示、可选性受控**：已到达页立即渲染其选项；只有 `eligible===true` 的已获项可点击/键盘选择；不可选项置灰并展示原因。`totalPages` 在首个页回包前为 `null`，UI 显示“未知（等待首页回包，不伪造总数）”；失败页显示错误并提供“重试第 N 页/重试失败页”。
- **超时不是不存在**：单页 `timeoutMs` 后中止该请求并记 `timeout`，按失败进入逐页重试；全部尝试失败则该页 `error`，其他页不受影响。
- **请求日志**：每次尝试一行（世代/页/尝试/过滤值/版本/状态/耗时/说明），组件内可折叠查看；Lab 时间线跨世代保留完整历史。

## 4. 父字段变更、失效与恢复

1. 父值变化的同一渲染周期，子字段若有已选身份：立即写入 `staleInfo`（旧显示名 + 旧身份 + 原因 `parent_changed`），调用 `onChange(null)` 把身份从 `answers` 移除——因此本地引擎/必填/下游条件立即视为空（旧值不参与任何条件）；旧凭证保留为 `status:"stale"` 草稿。
2. 新目录加载完成后，仅当当前快照中存在**同一身份 `id` 且 `eligible=true`** 时显示“恢复同一身份选择”按钮（`findIdentityInSnapshot` 按 id 查找）；点击才以**新代的 version/filter** 写回凭证与答案。**绝不按显示名自动匹配**；同名不同身份不会触发恢复。
3. 父值为空时不发起目录请求，显示引导。

## 5. 浏览器刷新恢复三态

草稿（含 `answers` 与 `catalogClaims`）加载后，`RemoteOptionsField` 挂载即：

- **已选且待复核**：存在 `value` + `claim` → 首屏即“待复核”横幅，挂载 effect 调 `POST /verify`：`valid` → 转确认并回写 `confirmed`；业务拒绝（退役/伪造/不合格）→ 转失效、展示旧标签与原因、清空答案并把凭证标 `stale`；网络/超时 → `unreachable`，保留选择并提供“重新复核”，最终由提交端兜底。
- **部分加载**：凭证父值对应的目录重新加载，已到达页可展示；未完成页显示骨架/重试；总数未回包前不伪造。
- **就绪**：候选页全部 `ok`，合并完整，可正常选择。

## 6. 提交时服务端权威复核（不可绕过）

`POST /api/drafts/{id}/submit` 在引擎求值后、持久化前调用 `catalog.service.verify_claims_for_definition`：

1. 仅检查定义中 `type=remote_options` 且**当前可见**的字段（隐藏字段由引擎剔除）。
2. 取引擎权威求值的 `effective[parentFieldId]` 作为唯一过滤值（不信任凭证里的 filter），取 `effective[fid]`（规范化后的身份字符串）作为提交身份。
3. 校验凭证存在、`catalogId` 与绑定一致、`claim.filter === 权威父答案`（不一致 → `catalog_parent_changed`，对应“城市改了旧列表/旧选择复活”）、`claim.optionId === 答案身份`（不一致 → `catalog_claim_option_mismatch`）。
4. 调用 `check_selection(catalogId, 权威父值, claim.version, 提交身份)`：版本退役 → `catalog_version_retired`（要求重选并回带 `currentVersion`）；身份不在该版本+父值页内 → `catalog_option_unknown`（伪造/跨城市）；`eligible=false` → `catalog_option_ineligible`。
5. 任何目录错误与引擎错误合并为 `422 validation_failed`，`detail.errors` 每项带 `fieldId/code/message`（及 `currentVersion` 等），前端按字段展示并在演练台汇总“需要处理的字段”。

幂等请求号、草稿乐观锁、表单版本 `stale_version` 等既有机制保持不变；目录复核在这些检查之后、落库之前执行。

## 7. 本次场景复现

- 浏览器：打开 `#/catalog` → “运行竞态演练”（默认并行；可切串行）→ 自动编排并展示时间线、5 项断言与最终合并；再运行“换版退役演练”→ 展示 422 字段清单与 v2 重选成功。
- 命令行（先启动后端 `cd backend && .venv/bin/python -m uvicorn app.main:app --port 8000`，前端已 build 时同端口托管）：
  ```bash
  backend/.venv/bin/python backend/scripts/catalog_demo.py
  ```
  实测时间线（2026-12-02 本轮执行）：page1 首次 500（~108ms）→ page2 成功（~260ms，先于 page1 重试成功 ~353ms）→ page1 重试成功 → ~486ms 切换 A→B → B 三页合并 9 个 SP-B 身份 → A 第 3 页晚到（~720ms）被标记 `DISCARDED`；场景 B 中 v1 提交返回 422 `catalog_version_retired`（字段 `service_point`，当前 `sp-cat-v2`），改用 v2 同名新身份 `SP-A-010` 提交 200。
- 自动化：`cd backend && FORMS_SCHEMA=forms_test .venv/bin/python -m pytest tests -q`（38 passed）；`cd frontend && npm test`（291 passed）、`npm run typecheck`、`npm run build`。
