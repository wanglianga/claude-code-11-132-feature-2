#!/usr/bin/env python3
"""End-to-end demonstration for the dependent remote-options catalog feature.

Runs against a LIVE FastAPI server (default http://127.0.0.1:8000) using only
httpx + stdlib. It reproduces the two required scenarios with real HTTP requests
and timings:

  Scenario A: three-page catalog, page 2 returns first, page 1 fails once and is
              retried, and while city A is still loading the user switches A -> B;
              late A responses are discarded by the generation (epoch) guard.
  Scenario B: after selecting an option under sp-cat-v1, the catalog version is
              retired before submit; the server rejects the submission with
              field-level catalog_version_retired; explicit re-selection under
              sp-cat-v2 (same display name, new identity) succeeds.

Usage:
  cd backend
  .venv/bin/python scripts/catalog_demo.py                 # against http://127.0.0.1:8000
  .venv/bin/python scripts/catalog_demo.py --base-url URL  # other host
"""
from __future__ import annotations

import argparse
import threading
import time
import uuid
from dataclasses import dataclass, field

import httpx

CID = "service-points"
V1 = "sp-cat-v1"
V2 = "sp-cat-v2"
PAGE_COUNT = 3


@dataclass
class Row:
    seq: int
    rel_ms: int
    epoch: int
    kind: str
    page: int
    attempt: int
    status: str
    detail: str = ""


class DemoClient:
    """Minimal mirror of the frontend CatalogController epoch semantics."""

    def __init__(self, base_url: str):
        self.http = httpx.Client(base_url=base_url, timeout=15.0, headers={"X-User": "clerk"})
        self.t0 = time.perf_counter()
        self.rows: list[Row] = []
        self._seq = 0
        self._lock = threading.Lock()
        self.epoch = 0

    def _rel(self) -> int:
        return int((time.perf_counter() - self.t0) * 1000)

    def record(self, epoch: int, kind: str, page: int, attempt: int, status: str, detail: str = ""):
        with self._lock:
            self._seq += 1
            self.rows.append(Row(self._seq, self._rel(), epoch, kind, page, attempt, status, detail))

    def reset_sim(self):
        r = self.http.post("/api/catalog-sim/reset")
        r.raise_for_status()

    def create_race_script(self, preset: str = "race") -> str:
        r = self.http.post("/api/catalog-sim/scripts", json={"catalogId": CID, "preset": preset})
        r.raise_for_status()
        return r.json()["simId"]

    def page_worker(self, gen_epoch: int, filter_value: str, version: str, sim_id: str, page: int):
        """Fetch one page with independent per-page retries."""
        for attempt in range(1, 4):
            t = time.perf_counter()
            try:
                r = self.http.get(
                    f"/api/catalogs/{CID}/pages",
                    params={"filter": filter_value, "version": version, "page": page, "simId": sim_id},
                )
                dur = int((time.perf_counter() - t) * 1000)
                if r.status_code >= 400:
                    code = (r.json().get("detail") or {}).get("code", "error")
                    self.record(gen_epoch, "request", page, attempt, f"HTTP {r.status_code} {code}", f"{dur}ms")
                    if attempt < 3:
                        time.sleep(0.15)
                        continue
                    return None
                body = r.json()
                if gen_epoch != self.epoch:
                    self.record(gen_epoch, "request", page, attempt, "DISCARDED",
                                f"{dur}ms 旧世代回包晚到（当前 e{self.epoch}），不合并")
                    return "discarded"
                ids = [i["id"] for i in body["items"]]
                self.record(gen_epoch, "request", page, attempt, "OK",
                            f"{dur}ms totalPages={body['totalPages']} ids={','.join(ids)}")
                return body
            except Exception as e:  # network/timeout is a failure, never "missing"
                dur = int((time.perf_counter() - t) * 1000)
                self.record(gen_epoch, "request", page, attempt, "TIMEOUT/ERROR", f"{dur}ms {type(e).__name__}: {e}")
                if attempt < 3:
                    time.sleep(0.15)
        return None

    def run_generation(self, epoch: int, filter_value: str, version: str, sim_id: str):
        self.epoch = epoch
        self.record(epoch, "event", 0, 0, "START", f"加载目录 filter={filter_value} version={version} 并行 {PAGE_COUNT} 页")
        results: dict[int, dict] = {}
        discarded = 0
        threads = []

        def worker(p):
            nonlocal discarded
            res = self.page_worker(epoch, filter_value, version, sim_id, p)
            if res == "discarded":
                discarded += 1
            elif isinstance(res, dict):
                results[p] = res

        for p in range(1, PAGE_COUNT + 1):
            th = threading.Thread(target=worker, args=(p,))
            threads.append(th)
            th.start()
        for th in threads:
            th.join()

        if epoch != self.epoch:
            self.record(epoch, "event", 0, 0, "SUPERSEDED",
                        f"该世代已被 e{self.epoch} 取代；成功页 {sorted(results)} 不进入当前合并；丢弃 {discarded}")
            return
        merged = []
        seen = set()
        for p in sorted(results):
            for item in results[p]["items"]:
                if item["id"] not in seen:
                    seen.add(item["id"])
                    merged.append(item["id"])
        self.record(epoch, "event", 0, 0, "MERGED", f"按页游标合并 {len(merged)} 个身份: {','.join(merged)}")


def wait_for_condition(client: DemoClient, predicate, timeout: float = 6.0) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        if predicate(client.rows):
            return True
        time.sleep(0.03)
    return predicate(client.rows)


def scenario_a(client: DemoClient) -> None:
    print("\n" + "=" * 78)
    print("场景 A：三页目录 / 第2页先回 / 第1页失败重试 / 加载中城市 A→B")
    print("=" * 78)
    client.reset_sim()
    sim_id = client.create_race_script("race")
    print(f"[setup] 模拟剧本 simId={sim_id}（page2 延迟240ms；page1 延迟90ms 且首次500；page3 延迟700ms）")

    gen_a = threading.Thread(target=client.run_generation, args=(1, "city_a", V1, sim_id))
    gen_a.start()

    # Choreograph the switch exactly when page 2 has succeeded and page 1 failed once.
    saw = wait_for_condition(
        client,
        lambda rows: any(r.epoch == 1 and r.page == 2 and r.status == "OK" for r in rows)
        and any(r.epoch == 1 and r.page == 1 and r.status.startswith("HTTP 500") for r in rows),
    )
    time.sleep(0.2)  # let page 3 remain in flight
    client.record(2, "event", 0, 0, "SWITCH", "用户把城市 A 改为 B：epoch 1 -> 2（固定过滤值切换）")
    gen_b = threading.Thread(target=client.run_generation, args=(2, "city_b", V1, sim_id))
    gen_b.start()

    gen_a.join(timeout=10)
    gen_b.join(timeout=10)

    print("\n实际请求 / 事件时间线（相对演练起点）：")
    print(f"{'#':>2} {'相对ms':>7} {'世代':>4} {'页':>2} {'尝试':>4} {'状态':<22} 说明")
    for r in client.rows:
        print(f"{r.seq:>2} {r.rel_ms:>7} e{r.epoch:>3} {r.page:>2} {r.attempt:>4} {r.status:<22} {r.detail}")

    discarded = [r for r in client.rows if r.status == "DISCARDED"]
    b_merged = [r for r in client.rows if r.kind == "event" and r.status == "MERGED" and r.epoch == 2]
    p2_before_p1ok = False
    a_ok = [r for r in client.rows if r.epoch == 1 and r.kind == "request" and r.status == "OK"]
    p1_ok = [r for r in a_ok if r.page == 1]
    p2_ok = [r for r in a_ok if r.page == 2]
    if p1_ok and p2_ok:
        p2_before_p1ok = p2_ok[0].rel_ms < p1_ok[0].rel_ms
    print(f"\n[断言] 第2页先于第1页成功: {p2_before_p1ok}")
    print(f"[断言] 第1页出现 500 后重试成功: "
          f"{any(r.page == 1 and r.status.startswith('HTTP 500') for r in client.rows) and bool(p1_ok)}")
    print(f"[断言] 切换后迟到 A 回包被丢弃: {len(discarded)} 个 -> {[r.detail for r in discarded]}")
    print(f"[断言] B 世代合并结果: {b_merged[-1].detail if b_merged else '缺失'}")


def scenario_b(client: DemoClient) -> None:
    print("\n" + "=" * 78)
    print("场景 B：选择后提交前目录版本退役 -> 提交失败并列出待处理字段 -> 按新身份重选")
    print("=" * 78)
    client.reset_sim()

    v1_check = client.http.post(
        f"/api/catalogs/{CID}/verify",
        json={"filter": "city_a", "version": V1, "optionId": "SP-A-002"},
    ).json()
    print(f"[1] 退役前复核 v1 SP-A-002（街道便民服务中心）: valid={v1_check['valid']} code={v1_check['code']}")

    meta = client.http.get("/api/meta").json()
    form = client.http.get(f"/api/forms/{meta['catalogFormId']}").json()
    vid = form["versions"][0]["id"]
    print(f"[2] 远程目录演示表单 {meta['catalogFormId']} -> 版本 {vid[:8]}…")

    answers = {"city": "city_a", "service_point": "SP-A-002"}
    claims = {
        "service_point": {
            "catalogId": CID, "version": V1, "filter": "city_a",
            "optionId": "SP-A-002", "label": "街道便民服务中心", "status": "confirmed",
        }
    }
    d = client.http.post("/api/drafts", json={"versionId": vid, "answers": answers, "catalogClaims": claims}).json()
    print(f"[3] 创建草稿 {d['id'][:8]}… 并保存 v1 目录凭证")

    rs = client.http.post(
        f"/api/catalog-sim/catalogs/{CID}/versions",
        json={"retireVersion": V1, "activateVersion": V2},
    )
    rs.raise_for_status()
    manifest = client.http.get(f"/api/catalogs/{CID}").json()
    print(f"[4] 目录换版：{V1} 退役，当前激活 {manifest['activeVersion']}")

    v2p1 = client.http.get(
        f"/api/catalogs/{CID}/pages", params={"filter": "city_a", "version": V2, "page": 1}
    ).json()
    same_name = next(i for i in v2p1["items"] if i["label"] == "街道便民服务中心")
    print(f"[5] v2 同名显示项身份为 {same_name['id']}（地址：{same_name['address']}）——与旧身份 SP-A-002 不同，不自动代替")

    req_no = "REQ-CAT-DEMO-" + uuid.uuid4().hex[:10]
    r = client.http.post(
        f"/api/drafts/{d['id']}/submit",
        json={"requestNo": req_no, "draftRevision": 0, "answers": answers, "stash": {}, "catalogClaims": claims},
    )
    print(f"[6] 旧凭证提交 -> HTTP {r.status_code}")
    if r.status_code == 422:
        errors = r.json()["detail"]["errors"]
        need = [e for e in errors if e.get("fieldId") == "service_point"]
        for e in need:
            print(f"    ✗ 待处理字段 {e['fieldId']} [{e['code']}]: {e['message']}")
            if e.get("currentVersion"):
                print(f"      服务端给出当前版本：{e['currentVersion']}")
    else:
        print("    意外成功：", r.text[:300])

    answers2 = {"city": "city_a", "service_point": same_name["id"]}
    claims2 = {
        "service_point": {
            "catalogId": CID, "version": V2, "filter": "city_a",
            "optionId": same_name["id"], "label": same_name["label"], "status": "confirmed",
        }
    }
    d2 = client.http.post("/api/drafts", json={"versionId": vid, "answers": answers2, "catalogClaims": claims2}).json()
    r2 = client.http.post(
        f"/api/drafts/{d2['id']}/submit",
        json={"requestNo": "REQ-CAT-DEMO-OK-" + uuid.uuid4().hex[:10], "draftRevision": 0,
              "answers": answers2, "stash": {}, "catalogClaims": claims2},
    )
    print(f"[7] 按 v2 新身份 {same_name['id']} 显式重选后提交 -> HTTP {r2.status_code}")
    if r2.status_code == 200:
        body = r2.json()
        print(f"    ✓ 提交成功 {body['submissionId'][:8]}… effective.service_point={body['effective'].get('service_point')}")
        print("\nCATALOG_DEMO_OK")
    else:
        print("    恢复提交失败：", r2.text[:500])
        raise SystemExit(1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", default="http://127.0.0.1:8000")
    args = ap.parse_args()
    client = DemoClient(args.base_url.rstrip("/"))
    health = client.http.get("/api/health")
    health.raise_for_status()
    print(f"连接服务 {args.base_url} OK：{health.json()}")
    scenario_a(client)
    scenario_b(client)


if __name__ == "__main__":
    main()
