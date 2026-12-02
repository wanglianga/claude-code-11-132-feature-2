# 条件登记表设计与填写平台

业务人员自行设计一份**会随答案变化的登记表**：填写者改动前面的选项后，后面不再适用的答案不会继续生效。
React + TypeScript 前端、FastAPI 后端、PostgreSQL 存储，自带虚构登记样例、本地账号与提交列表，**不连接任何外部政务系统**。

---

## 1. 功能与语义（实现要点）

### 字段与条件
- 字段类型：`text` 文本、`boolean` 布尔、`single_select` 单选、`decimal` 十进制定点数（声明 `scale` 小数位）、`remote_options` 依赖式远程选项（绑定固定本地目录，见下节）。
- 每个字段有**稳定身份 `id`**（发布后不可改语义）、顺序 `position`、类型、`required`、显示条件 `condition`。
- 条件表达式只允许：`equals` 相等、`num` 数值大小（`lt/le/gt/ge`）、`isEmpty` 为空、`and/or/not`。**不执行任何脚本**。
- `condition = null` 表示始终显示。

### 依赖式远程选项字段（`remote_options` / 协议 `catalog-page-v1`）
- 字段通过 `remote: {catalogId, parentFieldId, mode, candidatePages, maxRetries, timeoutMs}` 绑定**服务端注册的固定目录**；父字段必须是 `single_select`，过滤值做类型/字符核验；**不拼接任意 URL、不执行代码、不接外部账号**。
- 随项目分发的本地目录 `backend/app/catalog/data/service_points.json` 含两个目录版本（`sp-cat-v1`/`sp-cat-v2`）× 两个城市（`city_a`/`city_b`）× 各三页；每页返回选项**身份 `id`、显示名 `label`、有效资格 `eligible`、总页数 `totalPages`**。不同城市有同名项“街道便民服务中心”（`SP-A-002` vs `SP-B-002`），v2 中该名对应新身份 `SP-A-010`；并含 `eligible:false` 的不可选网点。
- 一次加载固定“父有效值 + 目录版本”，用**世代令牌**隔离父值变更/模式切换；支持串行逐页与并行候选页（按页游标顺序合并）两种组织，两路都**逐页重试且不重复项目**；乱序回包按页归位、版本/过滤不符的回包拒绝合并、重复身份去重；部分页到达即可展示但只有 `eligible` 已获项可选；未回包前 `totalPages=null`，不伪造总数；超时按失败逐页重试，不当作不存在。
- 父字段改变**立即**把子选择置为“待重选”：草稿可显示旧标签与失效原因，但旧身份从有效答案移除、不参与下游条件；新目录确认**同一身份且资格成立**后才提供显式“恢复同一身份”，**不按显示名自动匹配**。
- 刷新恢复分三态：**已选且待复核**（挂载即调 `/verify`）、**部分加载**、**就绪**。
- 提交时服务端按表单定义用**引擎权威父答案**与同版本凭证做目录复核：伪造身份、跨城市身份、凭证缺失/不匹配、父值已变（`catalog_parent_changed`）、版本退役（`catalog_version_retired`，明确要求重选并回带 `currentVersion`）一律 `422` 字段级错误；不用当前同名项代替。
- 完整协议见 [`docs/CATALOG_PROTOCOL.md`](docs/CATALOG_PROTOCOL.md)；浏览器演练台在左侧导航“**目录竞态演练**”（`#/catalog`），命令行演练见 `backend/scripts/catalog_demo.py`。

### 显示状态计算
- 依赖图按**拓扑顺序**求值：字段只在它引用的字段求值之后才计算。排序键为 `(position, id)`，前端与后端一致。
- 被隐藏字段**视为空值**参与下游条件：`isEmpty(隐藏字段)` 为真，`equals` / `num` 与该字段比较为假。
- 被隐藏字段**不进入当前有效答案集合**，**不触发必填校验**。

### 空值语义（关键）
- **空 ≠ 0 ≠ false ≠ ""**。空（未填写 / 隐藏）是一个独立状态。
- 仅 `isEmpty` 对空成立；`equals`、`num` 遇空一律为 `false`（`and`/`or`/`not` 照常组合）。
- 隐藏前的输入可暂存在本机（localStorage），重新显示时可一键恢复；但**服务端正式提交只接受提交当时显示且通过校验的字段**。

### 十进制（拒绝二进制浮点）
- 值以**整数 minor units + 声明 scale** 保存（例如 `0.10` @ scale=2 → `10`），前后端都用整数/BigInt 运算。
- 输入小数位超过声明精度直接**拒绝**（错误码 `decimal_precision`），绝不静默舍入；输入浮点数或指数表示同样拒绝。
- 呈现时按 scale 还原为 `"0.10"` 这样的精确字符串。

### 求值策略（解释 vs 编译）
- **解释模式**：每次填写重新遍历条件定义求值，易跟随新定义，但大表反复解析。
- **编译模式**：发布时把每个字段的条件编译成后缀指令序列（`ISEMPTY/EQ/NUM/AND/OR/NOT`），同版复用；发布或引擎语义变化（`ENGINE_VERSION` / 定义哈希变化）时自动判定计划过期并需重建。
- 发布时同时用**随机 + 边界探针**对照解释语义核对编译计划，不一致则拒绝发布。
- **设计预览、填写、服务端复核三处使用同一引擎语义**，产出相同有效集合。

### 版本与提交
- 发布生成**不可变表单版本**（`form_version`），草稿绑定其 `version_id`；设计改稿不影响已填记录。
- 提交携带：`requestNo` 请求号、`draftRevision` 草稿修订、`versionId`。
  - **同请求号同内容**重试 → 返回原提交结果（`idempotentReplay: true`）。
  - **同请求号不同内容** → `409 request_conflict`。
  - 草稿版本已非最新发布版 → `409 stale_version`（旧版提交被拒）。
  - 草稿修订号过期 / 两端同时保存 → `409 draft_conflict`（乐观锁）。

---

## 2. 目录

```
backend/
  app/
    core/model.py        # 定义校验：id/类型/操作数类型/未知引用/环检测/拓扑；remote_options 绑定校验
    core/decimal_util.py # 精确定点解析（整数 minor units）；remote_options 身份标量
    core/engine.py       # 解释求值 + 编译计划 + 探针核对
    core/seed.py         # 虚构样例“家用辅助器具登记表” + “城市→办事点”远程目录样例表单
    catalog/             # 固定目录协议 catalog-page-v1
      service.py         # 目录数据/分页/故障剧本/版本换版/权威复核/提交闸门
      routes.py          # /api/catalogs/* 与 /api/catalog-sim/* 路由
      data/service_points.json  # 随项目分发的三页×两城市×两版本本地目录
    services/            # forms / drafts / submissions / bench
    main.py              # FastAPI 路由（API + 可选托管前端）
    openapi.py           # OpenAPI 3.1 标签化文档 + Swagger UI
  tests/test_api.py      # 18 个后端语义测试
  tests/test_catalog.py  # 20 个远程目录/竞态协议/提交复核测试
  scripts/gen_parity.py  # 生成跨引擎一致性夹具
  scripts/catalog_demo.py# 对活服务跑两组场景的命令行演练（真实请求时间线）
frontend/
  src/engine.ts          # 与后端逐字对齐的 TS 引擎（解释 + 编译）
  src/decimal.ts         # BigInt 精确定点
  src/remote/catalog.ts  # 框架无关的分页加载状态机：世代令牌/串行并行/逐页重试/去重/顺序
  src/remote/httpTransport.ts
  src/components/RemoteOptionsField.tsx # 远程选项字段：分页UI/待复核/失效原因/身份恢复/请求日志
  src/pages/CatalogLabPage.tsx           # 目录竞态与换版退役演练台（#/catalog）
  src/pages/             # 总览 / 设计 / 填写 / 提交列表 / 验证实验室 / 目录竞态演练
  src/__tests__/          # 9 引擎语义 + 264 跨引擎夹具 + 1 计数自检 + 14 加载器 + 3 组件冒烟
shared/parity-fixtures.json
docs/CATALOG_PROTOCOL.md # catalog-page-v1 协议与语义完整说明
Dockerfile / docker-compose.yml
```

---

## 3. 本地启动（容器内已预装运行时）

### 方式 A：Docker Compose（评审环境含 Docker 时）
```bash
docker compose up --build
# 前端+API: http://localhost:8000   Swagger: http://localhost:8000/docs
```
Compose 会起 PostgreSQL 18 与单服务（FastAPI 同时托管构建后的 SPA）。
> 说明：当前开发容器内没有 docker CLI，因此 Compose 镜像构建未在本轮实测；本轮实测走的是方式 B 的直接运行与完整测试。

### 方式 B：本机直接运行（本仓库默认预装了 PG）
```bash
# 1) 后端
cd backend
/opt/python-3.12/bin/python3 -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
DATABASE_URL=postgresql://ccdev:ccdev@127.0.0.1:5432/ccdev FORMS_SCHEMA=forms_dev \
  .venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port 8000
# 表结构在启动时自动建立（draft.catalog_claims 列幂等迁移）；两个样例表单自动 seed 并发布 v1：
#   家用辅助器具登记表（条件引擎）、社区办事点预约登记（城市→远程办事点目录竞态演示）

# 2) 前端（开发热更新，代理 /api 到 8000）
cd frontend
/opt/node-22/bin/npm install
/opt/node-22/bin/npm run dev   # http://localhost:5173
```
> 只跑单服务也可：`cd frontend && npm run build` 后，FastAPI 会托管 `frontend/dist`，直接访问 `http://localhost:8000`。

---

## 4. 本地账号（虚构）

| 用户名 | 密码 | 角色 |
| --- | --- | --- |
| `admin` | `admin123` | 设计者（建表/发布） |
| `clerk` | `clerk123` | 填写员 |
| `reviewer` | `review123` | 复核员 |

页面左下角可切换身份（通过 `X-User` 请求头传递）。所有数据为虚构样例。

---

## 5. 验证方式

### 自动化测试（已实际执行通过）
```bash
# 后端 38 个测试（test_api 18 + test_catalog 20；使用隔离 schema forms_test / forms_catalog_test，自动重建）
cd backend
FORMS_SCHEMA=forms_test .venv/bin/python -m pytest tests -q
# 实测 => 38 passed

# 前端 291 个测试（9 引擎语义 + 264 跨引擎夹具 + 1 夹具计数自检 + 14 目录加载器竞态 + 3 组件 SSR 冒烟）
cd frontend
/opt/node-22/bin/npm test        # 实测 vitest run => 291 passed（4 个测试文件）
/opt/node-22/bin/npm run typecheck
/opt/node-22/bin/npm run build   # tsc -b && vite build 通过
```
跨引擎一致性夹具由 `backend/scripts/gen_parity.py` 生成，后端与前端同一组 264 个用例逐一比对 `visible/effective/errors/ignoredHidden`，确保三处（预览/填写/复核）语义一致。

目录特性的自动化覆盖：
- 后端 `tests/test_catalog.py`：三页身份/总数、过滤值与页号类型核验、同名异身份（`SP-A-002`/`SP-B-002`）、资格无效、伪造身份、剧本失败一次后重试、重复回包标记、reset 恢复、版本退役复核、**提交成功 / 伪造身份 422 / 跨城市身份 422 / 父值变更旧凭证 422 / 缺凭证 422 / 退役 422 并列出 `service_point` 字段后 v2 新身份重选成功**、草稿凭证持久化、设计器拒绝未注册目录与错误父类型、样例表单编译计划 ready。
- 前端 `catalogLoader.test.ts`：第 2 页先回仍按页游标合并、部分页即展示、失败逐页重试不重复、A→B 切换丢弃迟到旧回包、串行顺序、并行并发 3 页、重复身份去重、版本混包拒绝与逐页恢复、超时按失败重试、耗尽后手动重试、按身份而非显示名恢复匹配、首页前 `totalPages=null`；以及 `remote_options` 与共享引擎的必填/条件/类型语义。

### 场景演练（已实际执行）
```bash
# 先起后端（frontend/dist 已 build 时，:8000 同时托管界面）
cd backend
FORMS_SCHEMA=forms .venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port 8000
# 另开终端运行命令行演练（真实 HTTP + 线程并发 + 世代丢弃）
backend/.venv/bin/python backend/scripts/catalog_demo.py --base-url http://127.0.0.1:8000
```
本轮实测输出要点：场景一时间线中 page1 首次 `HTTP 500 catalog_page_failed`（约 108ms）→ page2 成功（约 260ms，先于 page1 重试成功约 353ms）→ page1 第 2 次尝试成功 → 观测到条件后约 486ms 切换 A→B → B 三页合并 9 个 `SP-B-*` 身份 → A 第 3 页迟到回包（约 720ms）记录 `DISCARDED`；4 项断言全 True。场景二：v1 `SP-A-002` 退役后提交返回 `422`，错误字段 `service_point [catalog_version_retired]` 并带 `currentVersion=sp-cat-v2`；改用 v2 同名新身份 `SP-A-010` 提交 `200`。
浏览器内可在左侧“**目录竞态演练**”（`http://localhost:8000/#/catalog` 或 dev `:5173/#/catalog`）一键运行同样的并行/串行编排，页面展示事件流、请求时间线表、5 项断言与换版失败/恢复记录；在“填写”页打开“社区办事点预约登记（远程目录竞态演示）”可手工复现城市切换、旧列表丢弃、刷新待复核与提交复核。

### 已实测验证的结论（本次迭代）
- 后端 pytest 全量：**38 passed**（`test_api.py` 18 + `test_catalog.py` 20，两隔离 schema 同进程共存通过）；改动前基线为 18 passed。
- 前端 vitest 全量：**291 passed（4 个文件）**；`npm run typecheck`（`tsc -b --noEmit`）无错误；`npm run build` 成功产出 `dist`（主包约 329 kB）。改动前基线为 274 passed。
- 直接运行 uvicorn（`FORMS_SCHEMA=forms`，本机 PG）启动成功并自动 seed 两个已发布样例表单（含远程目录表单 v1、编译计划 ready）；`/api/health`、`/api/meta`（含 `catalogFormId`）、`/api/catalogs`、分页/复核接口与 `/openapi.json`（8 个 catalog 路径、`catalog`/`catalog-sim` 标签）均实测 200；`/` 托管的 SPA 引用最新构建产物。
- `backend/scripts/catalog_demo.py` 对活服务实测跑通两组场景：乱序/失败重试/A→B 丢弃在途（4 项断言 True）；v1 退役提交 422 `catalog_version_retired` 且字段为 `service_point`，v2 同名新身份 `SP-A-010` 重选提交 200（输出 `CATALOG_DEMO_OK`）。
- 起始基线复核：改动前后端 18 passed、前端 274 passed，确认在既有平台上增量开发、未破坏原语义。
- 说明：当前开发容器无 docker CLI 与可用浏览器，Compose 镜像构建与 Playwright 浏览器点击本轮未执行；Dockerfile/Compose 已随新目录包与新前端构建自动覆盖（`COPY backend/app` 含 `catalog/data/*.json`，前端构建含新页面）。

### 手工验证脚本（浏览器中）
打开 `http://localhost:8000`，按下列步骤复现题目要求：

1. **“先填设备再改否”**：进入样例“填写”页 → 开始填写 → “是否携带设备”选“是”，填设备编号与类别 → 改回“否”。
   → 设备字段隐藏，输入进入右侧“本机草稿暂存”；提交后“已丢弃的隐藏字段”含 `device_no/device_kind`，正式有效答案中不含设备号。
2. **金额 0 / 空 / false / 0.10**：`设备数量=0` 或留空都会让“申请补贴金额”隐藏；数量=2 时填 `0.100` 会被拒绝（精度），`0.10` 原样保留。
3. **设计预览**：设计页切到“预览”，与填写页、服务端复核得到相同有效集合。
4. **验证实验室**（左侧导航）一键运行全部：
   - 客户端伪造隐藏值 → 服务端丢弃；
   - 循环条件 → 发布被拒（`a → b → a`）；
   - 未知字段 / 类型不符 → 被拒（`unknown_ref`、`operand_type`）；
   - 旧版草稿提交 → `409 stale_version`；
   - 两端同时保存 → 一方成功、一方 `409 draft_conflict`；
   - 20 分支重复填写性能对照（解释 vs 编译）。
5. **远程目录竞态与换版**（左侧导航“目录竞态演练” `#/catalog`）：
   - 点“运行竞态演练”（可切并行/串行）：观察事件流与请求时间线——第 2 页先返回、第 1 页首次 500 后逐页重试、加载中自动 A→B、旧 A 第 3 页晚到被标记“已丢弃”，5 项断言全过；
   - 点“运行换版退役演练”：看到 v1 选择在退役后提交返回 `422 catalog_version_retired` 并列出待处理字段 `service_point`，随后用 v2 同名新身份 `SP-A-010` 重选提交成功；
   - 进入“社区办事点预约登记（远程目录竞态演示）”填写页：选城市 A 后可看到三页分页与请求日志；加载中改选城市 B，旧列表回包不会复活 A 的选择；选一个办事点 → 保存草稿 → 刷新页面，字段显示“已选待复核”并自动权威核验；设计页可添加“远程目录选项”字段并配置目录/父字段/加载模式。

### OpenAPI / Swagger UI
- 文档：`http://localhost:8000/docs`（OpenAPI 3.1，按 `meta/forms/engine/drafts/submissions/catalog/catalog-sim` 分组，含本地账号安全方案 `X-User`；catalog 组即固定目录协议）。

---

## 6. 关键 API 速览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/forms` · `/api/forms/{id}` | 列表 / 详情（含依赖图与版本） |
| PUT | `/api/forms/{id}/draft` | 保存设计草稿（校验失败 422） |
| POST | `/api/forms/{id}/validate` | 仅校验定义，返回依赖图 |
| POST | `/api/forms/{id}/publish` | 发布不可变版本 + 编译并核对条件计划 |
| POST | `/api/forms/{id}/preview` | 用当前定义（解释语义）预览有效集合 |
| POST | `/api/versions/{vid}/evaluate` | 服务端复核任意答案的有效集合 |
| POST | `/api/versions/{vid}/plan/rebuild` | 重建并核对编译计划 |
| POST | `/api/drafts` | 基于版本创建草稿 |
| PUT | `/api/drafts/{id}` | 乐观锁保存（`expectedRevision`） |
| POST | `/api/drafts/{id}/submit` | 正式提交（幂等请求号 + 版本 + 修订） |
| GET | `/api/submissions` | 提交列表（服务端复核快照） |
| POST | `/api/versions/{vid}/bench` | 20 分支解释/编译性能对照 |
| GET | `/api/catalogs` · `/api/catalogs/{cid}` | 已注册固定目录清单 / 版本清单（catalog-page-v1） |
| GET | `/api/catalogs/{cid}/pages?filter=&version=&page=&simId=` | 显式页号分页：身份/显示名/资格/总页数（支持剧本延迟/失败/重复） |
| POST | `/api/catalogs/{cid}/verify` | 按同版本+过滤值权威复核选项身份资格 |
| POST | `/api/catalog-sim/scripts` · `/reset` · `/catalogs/{cid}/versions` · `GET /state` | 本地故障注入：乱序/延迟/逐页失败/重复回包/目录换版退役（仅演示测试） |

---

## 7. 设计取舍说明

- **发布即编译**：每次发布同时编译条件计划并用解释引擎对拍，保证两者一致后才可发布；引擎版本或定义哈希变化时计划自动失效。
- **三处同源**：前端 `engine.ts` 与后端 `engine.py` 采用相同的数据形状与拓扑排序，264 条夹具用例逐条比对锁定一致性。
- **十进制无浮点**：全链路整数 minor units（Python `int` / TS `BigInt`），超精度拒绝而非舍入。
- **隐藏值不可伪造**：服务端以自身求值结果为准，客户端塞入的隐藏字段一律丢弃并记录于 `ignoredHidden`。
