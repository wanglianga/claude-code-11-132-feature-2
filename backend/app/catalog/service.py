"""Dependency remote-options catalog: fixed local directory + protocol + authority.

This module is the *catalog side* of the ``catalog-page-v1`` protocol used by the
``remote_options`` field type:

* The catalog is a fixed directory shipped inside the project
  (``app/catalog/data/*.json``). Field bindings name a registered ``catalogId``;
  the API never builds URLs from user input and never executes code.
* A page request is pinned by ``(catalogId, filter=parent valid value, version,
  page)`` and returns option identity ``id``, display name ``label``, eligibility
  ``eligible`` and the authoritative ``totalPages``.
* One load generation pins filter + version; responses that do not match the pin
  are rejected by the client (and the server only ever serves the requested pin).
* Submission re-checks the chosen identity against the *same* version and the
  server-evaluated parent answer. A retired version is a hard failure that demands
  re-selection; a same display name in the current version is never substituted.

The ``sim`` controls (``/api/catalog-sim/*``) are a local fault-injection harness
for the race / out-of-order / retry / version-swap scenarios. They hold no external
accounts and are reset between demos/tests.
"""
from __future__ import annotations

import asyncio
import json
import re
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

PROTOCOL = "catalog-page-v1"
DATA_DIR = Path(__file__).resolve().parent / "data"

FILTER_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
VERSION_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
CATALOG_ID_RE = re.compile(r"^[a-z0-9_-]{1,64}$")
MAX_PAGE = 100
MAX_DELAY_MS = 10_000


class CatalogError(Exception):
    """Protocol/validation error rendered as an HTTP error by the router."""

    def __init__(self, status: int, code: str, message: str, **extra: Any):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra


# ----------------------------------------------------------------- data loading


def _load_catalogs() -> dict[str, dict]:
    raw = json.loads((DATA_DIR / "service_points.json").read_text(encoding="utf-8"))
    registry: dict[str, dict] = {}
    for cat in raw["catalogs"]:
        cid = cat["catalogId"]
        if not CATALOG_ID_RE.match(cid):
            raise RuntimeError(f"invalid catalogId in bundled data: {cid!r}")
        registry[cid] = cat
    return registry


CATALOGS: dict[str, dict] = _load_catalogs()

# Runtime version state. The bundled data declares released versions and a default
# active one; the sim harness may retire/activate versions to reproduce a swap.
_state_lock = threading.RLock()
_STATE: dict[str, dict[str, Any]] = {
    cid: {
        "activeVersion": cat.get("defaultActiveVersion") or cat["versions"][0]["version"],
        "retiredVersions": set(),
    }
    for cid, cat in CATALOGS.items()
}


def reset_runtime() -> None:
    """Restore bundled active/retired state and drop all simulation scripts."""
    with _state_lock:
        for cid, cat in CATALOGS.items():
            _STATE[cid] = {
                "activeVersion": cat.get("defaultActiveVersion") or cat["versions"][0]["version"],
                "retiredVersions": set(),
            }
        SIM_SCRIPTS.clear()


# --------------------------------------------------------------------- manifests


def _version_meta(cat: dict, version: str) -> dict | None:
    for v in cat.get("versions", []):
        if v["version"] == version:
            return v
    return None


def version_status(catalog_id: str, version: str) -> str:
    """``active`` | ``retired`` | ``available`` (known but not active) | ``unknown``."""
    cat = CATALOGS.get(catalog_id)
    if cat is None or _version_meta(cat, version) is None:
        return "unknown"
    st = _STATE[catalog_id]
    if version in st["retiredVersions"]:
        return "retired"
    if version == st["activeVersion"]:
        return "active"
    return "available"


def manifest(catalog_id: str) -> dict:
    cat = require_catalog(catalog_id)
    with _state_lock:
        st = _STATE[catalog_id]
        versions = []
        for v in cat["versions"]:
            status = "retired" if v["version"] in st["retiredVersions"] else (
                "active" if v["version"] == st["activeVersion"] else "available"
            )
            versions.append({**v, "status": status})
        return {
            "protocol": PROTOCOL,
            "catalogId": catalog_id,
            "title": cat["title"],
            "description": cat.get("description", ""),
            "pageSize": cat.get("pageSize", 3),
            "filterField": cat.get("filterField"),
            "filters": [
                {"value": k, "label": v.get("label", k)} for k, v in cat.get("filters", {}).items()
            ],
            "activeVersion": st["activeVersion"],
            "versions": versions,
        }


def list_catalogs() -> list[dict]:
    return [manifest(cid) for cid in sorted(CATALOGS)]


def require_catalog(catalog_id: str) -> dict:
    cat = CATALOGS.get(catalog_id)
    if cat is None:
        raise CatalogError(404, "catalog_not_found", f"固定目录不存在：{catalog_id}（只允许使用已注册目录）")
    return cat


def validate_filter(filter_value: Any) -> str:
    if not isinstance(filter_value, str) or not FILTER_RE.match(filter_value):
        raise CatalogError(
            400,
            "catalog_filter_invalid",
            "目录过滤值（父字段有效值）必须是 1..64 位字母/数字/_/- 的字符串，已拒绝类型/字符核验",
            receivedType=type(filter_value).__name__,
        )
    return filter_value


def validate_version(version: Any) -> str:
    if not isinstance(version, str) or not VERSION_RE.match(version):
        raise CatalogError(400, "catalog_version_invalid", "目录版本号格式不合法")
    return version


def _pages_for(cat: dict, version: str, filter_value: str) -> list[list[dict]]:
    vdata = (cat.get("data") or {}).get(version)
    if vdata is None:
        raise CatalogError(404, "catalog_version_unknown", f"目录 {cat['catalogId']} 不存在版本 {version}",
                           version=version)
    pages = vdata.get(filter_value)
    if pages is None:
        raise CatalogError(400, "catalog_filter_unknown",
                            f"目录版本 {version} 没有过滤值 {filter_value} 对应的分页数据",
                            filter=filter_value, version=version)
    return pages


# ----------------------------------------------------------------- simulation

@dataclass
class PageRule:
    delay_ms: int = 0
    fail_attempts: int = 0
    http_error: int = 500
    duplicate_items: bool = False


@dataclass
class SimScript:
    sim_id: str
    catalog_id: str
    # key: f"{filter}|{page}" then fallback f"*|{page}"
    rules: dict[str, PageRule] = field(default_factory=dict)
    attempts: dict[str, int] = field(default_factory=dict)
    created_at: float = field(default_factory=time.time)

    def rule_for(self, filter_value: str, page: int) -> PageRule:
        return self.rules.get(f"{filter_value}|{page}") or self.rules.get(f"*|{page}") or PageRule()

    def next_attempt(self, filter_value: str, page: int) -> int:
        key = f"{filter_value}|{page}"
        self.attempts[key] = self.attempts.get(key, 0) + 1
        return self.attempts[key]


SIM_SCRIPTS: dict[str, SimScript] = {}

# Choreographed presets used by the Lab page and scripts/catalog_demo.py.
PRESETS: dict[str, dict] = {
    # Three pages; page 2 is fastest (returns first); page 1 fails once then the
    # client retries it; page 3 is slow enough to still be in flight when the
    # caller switches city A -> B and its late response must be discarded.
    "race": {
        "rules": {
            "city_a|1": {"delayMs": 90, "failAttempts": 1, "httpError": 500},
            "city_a|2": {"delayMs": 240},
            "city_a|3": {"delayMs": 700},
            "city_b|1": {"delayMs": 60},
            "city_b|2": {"delayMs": 90},
            "city_b|3": {"delayMs": 120},
        }
    },
    # Fast variant for automated tests / quick checks.
    "race-fast": {
        "rules": {
            "city_a|1": {"delayMs": 15, "failAttempts": 1, "httpError": 500},
            "city_a|2": {"delayMs": 45},
            "city_a|3": {"delayMs": 90},
            "city_b|1": {"delayMs": 10},
            "city_b|2": {"delayMs": 15},
            "city_b|3": {"delayMs": 20},
        }
    },
    "duplicate": {
        "rules": {
            "*|1": {"duplicateItems": True},
        }
    },
}


def configure_script(catalog_id: str, body: dict) -> dict:
    require_catalog(catalog_id)
    preset = body.get("preset")
    raw_rules: dict[str, dict] = {}
    if preset:
        if preset not in PRESETS:
            raise CatalogError(400, "sim_preset_unknown", f"未知模拟剧本：{preset}", presets=sorted(PRESETS))
        raw_rules = json.loads(json.dumps(PRESETS[preset]["rules"]))  # deep copy
    for key, rule in (body.get("rules") or {}).items():
        if not isinstance(key, str) or "|" not in key:
            raise CatalogError(422, "sim_rule_key", "规则键必须是 'filter|page' 或 '*|page'")
        raw_rules[key] = rule
    rules: dict[str, PageRule] = {}
    for key, r in raw_rules.items():
        try:
            delay = int(r.get("delayMs", 0))
            fails = int(r.get("failAttempts", 0))
            http_error = int(r.get("httpError", 500))
        except (TypeError, ValueError):
            raise CatalogError(422, "sim_rule_shape", "规则的 delayMs/failAttempts/httpError 必须是整数")
        if not (0 <= delay <= MAX_DELAY_MS and 0 <= fails <= 10):
            raise CatalogError(422, "sim_rule_range", "delayMs 需在 0..10000，failAttempts 需在 0..10")
        rules[key] = PageRule(
            delay_ms=delay,
            fail_attempts=fails,
            http_error=http_error if http_error in (400, 404, 409, 500, 503) else 500,
            duplicate_items=bool(r.get("duplicateItems", False)),
        )
    sim_id = "sim-" + uuid.uuid4().hex[:12]
    script = SimScript(sim_id=sim_id, catalog_id=catalog_id, rules=rules)
    SIM_SCRIPTS[sim_id] = script
    return {"simId": sim_id, "catalogId": catalog_id, "preset": preset, "rules": _rules_out(rules)}


def _rules_out(rules: dict[str, PageRule]) -> dict:
    return {
        k: {"delayMs": r.delay_ms, "failAttempts": r.fail_attempts,
            "httpError": r.http_error, "duplicateItems": r.duplicate_items}
        for k, r in rules.items()
    }


def sim_state() -> dict:
    with _state_lock:
        return {
            "catalogs": {
                cid: {"activeVersion": st["activeVersion"], "retiredVersions": sorted(st["retiredVersions"])}
                for cid, st in _STATE.items()
            },
            "scripts": [
                {"simId": s.sim_id, "catalogId": s.catalog_id, "rules": _rules_out(s.rules),
                 "attempts": dict(s.attempts)}
                for s in SIM_SCRIPTS.values()
            ],
        }


def set_version_state(catalog_id: str, body: dict) -> dict:
    cat = require_catalog(catalog_id)
    active = body.get("activeVersion")
    retire = body.get("retireVersion")
    activate = body.get("activateVersion") or active
    with _state_lock:
        st = _STATE[catalog_id]
        for rv in ([retire] if retire else []) + list(body.get("retireVersions") or []):
            validate_version(rv)
            if _version_meta(cat, rv) is None:
                raise CatalogError(404, "catalog_version_unknown", f"版本 {rv} 不存在")
            st["retiredVersions"].add(rv)
        if activate:
            validate_version(activate)
            if _version_meta(cat, activate) is None:
                raise CatalogError(404, "catalog_version_unknown", f"版本 {activate} 不存在")
            if activate in st["retiredVersions"] and not body.get("unretire"):
                raise CatalogError(409, "catalog_version_retired",
                                   f"不能把已退役版本 {activate} 设为当前版本")
            st["retiredVersions"].discard(activate)
            st["activeVersion"] = activate
        return manifest(catalog_id)


# ----------------------------------------------------------------- page serving


def _page_payload(catalog_id: str, filter_value: str, version: str, page: int) -> dict:
    cat = require_catalog(catalog_id)
    pages = _pages_for(cat, version, filter_value)
    total_pages = len(pages)
    if page < 1:
        raise CatalogError(422, "catalog_page_invalid", "页号必须从 1 开始")
    if page > total_pages:
        raise CatalogError(404, "catalog_page_out_of_range",
                           f"第 {page} 页超出总页数 {total_pages}",
                           page=page, totalPages=total_pages)
    items = [dict(o) for o in pages[page - 1]]
    return {
        "protocol": PROTOCOL,
        "catalogId": catalog_id,
        "version": version,
        "versionStatus": version_status(catalog_id, version),
        "filter": filter_value,
        "filterLabel": (cat.get("filters", {}).get(filter_value) or {}).get("label", filter_value),
        "page": page,
        "totalPages": total_pages,
        "pageSize": cat.get("pageSize", len(items)),
        "items": items,
    }


async def get_page(
    catalog_id: str,
    filter_value: str,
    version: str | None,
    page: int,
    sim_id: str | None = None,
) -> dict:
    """Serve one explicit page, applying scripted delay / failure / duplication."""
    filter_value = validate_filter(filter_value)
    cat = require_catalog(catalog_id)
    if version is None or version == "":
        version = _STATE[catalog_id]["activeVersion"]
    version = validate_version(version)
    if not isinstance(page, int) or isinstance(page, bool) or page < 1 or page > MAX_PAGE:
        raise CatalogError(422, "catalog_page_invalid", f"页号必须是 1..{MAX_PAGE} 的整数")

    script = SIM_SCRIPTS.get(sim_id) if sim_id else None
    rule = script.rule_for(filter_value, page) if script else PageRule()
    attempt = script.next_attempt(filter_value, page) if script else 1

    if rule.delay_ms:
        await asyncio.sleep(rule.delay_ms / 1000.0)

    if script and attempt <= rule.fail_attempts:
        raise CatalogError(
            rule.http_error,
            "catalog_page_failed",
            f"模拟故障：目录第 {page} 页第 {attempt} 次请求失败（剧本注入，可逐页重试）",
            page=page, attempt=attempt, simId=sim_id,
        )

    payload = _page_payload(catalog_id, filter_value, version, page)
    if rule.duplicate_items:
        payload["items"] = payload["items"] + [dict(o) for o in payload["items"]]
        payload["duplicated"] = True
    payload["sim"] = {"simId": sim_id, "attempt": attempt, "delayMs": rule.delay_ms} if script else None
    return payload


# ----------------------------------------------------------------- authority


def _find_option(catalog_id: str, filter_value: str, version: str, option_id: str) -> tuple[dict | None, int | None]:
    cat = require_catalog(catalog_id)
    pages = _pages_for(cat, version, filter_value)
    for idx, page_items in enumerate(pages, start=1):
        for o in page_items:
            if o.get("id") == option_id:
                return o, idx
    return None, None


def check_selection(catalog_id: str, filter_value: str, version: str | None, option_id: str) -> dict:
    """Authoritative catalog-side check of one chosen identity.

    Returns a structured result (never raises for a *business* rejection such as a
    retired version or forged id); protocol/shape errors still raise CatalogError.
    """
    filter_value = validate_filter(filter_value)
    option_id = validate_option_id(option_id)
    cat = require_catalog(catalog_id)
    current_version = _STATE[catalog_id]["activeVersion"]
    if version is None or version == "":
        version = current_version
    version = validate_version(version)
    status = version_status(catalog_id, version)

    base = {
        "catalogId": catalog_id,
        "filter": filter_value,
        "version": version,
        "versionStatus": status,
        "currentVersion": current_version,
        "optionId": option_id,
        "valid": False,
        "code": "catalog_rejected",
        "message": "",
        "option": None,
    }
    if status == "unknown":
        base.update(code="catalog_version_unknown",
                    message=f"目录版本 {version} 不存在，无法复核该选择")
        return base
    if status == "retired":
        base.update(
            code="catalog_version_retired",
            message=(
                f"目录版本 {version} 已退役（当前版本 {current_version}）；请按当前版本重新加载目录并"
                f"显式重选办事点，系统不会用当前版本中的同名项自动代替原身份。"
            ),
        )
        return base

    try:
        option, page_no = _find_option(catalog_id, filter_value, version, option_id)
    except CatalogError as e:
        base.update(code=e.code, message=e.message)
        return base
    if option is None:
        base.update(
            code="catalog_option_unknown",
            message=(
                f"在目录版本 {version}、过滤值 {filter_value} 的任何页中都找不到选项身份 {option_id}；"
                "该身份可能是伪造的、属于其他城市，或来自已换版目录。"
            ),
        )
        return base
    base["option"] = {
        "id": option["id"], "label": option["label"], "eligible": bool(option.get("eligible")),
        "qualification": option.get("qualification", ""),
        "address": option.get("address", ""), "page": page_no,
        "eligibilityReason": option.get("eligibilityReason"),
    }
    if not option.get("eligible", False):
        base.update(
            code="catalog_option_ineligible",
            message=f"选项 {option['id']}（{option['label']}）当前资格无效：{option.get('eligibilityReason') or '目录标记为不可选'}",
        )
        return base
    base.update(valid=True, code="ok",
                message=f"身份 {option['id']}（{option['label']}）在版本 {version} / {filter_value} 下资格成立")
    return base


def validate_option_id(option_id: Any) -> str:
    if not isinstance(option_id, str) or not re.match(r"^[A-Za-z0-9._-]{1,96}$", option_id):
        raise CatalogError(400, "catalog_option_id_invalid", "选项身份必须是 1..96 位字母/数字/._- 字符串")
    return option_id


def verify_claims_for_definition(definition: dict, visible: list[str], effective: dict,
                                 claims: dict | None) -> list[dict]:
    """Server-side submission gate for every visible ``remote_options`` field.

    Uses the engine's authoritative ``effective`` parent answer as the filter and
    the effective option identity as the chosen id; the client-supplied claim only
    supplies the pinned catalog version / receipt. This prevents filter tampering,
    stale pins after a parent change, forged identities and retired versions.
    """
    claims = claims or {}
    fields_by_id = {f["id"]: f for f in (definition.get("fields") or []) if isinstance(f, dict)}
    errors: list[dict] = []
    visible_set = set(visible)
    for f in definition.get("fields") or []:
        if not isinstance(f, dict) or f.get("type") != "remote_options":
            continue
        fid = f["id"]
        if fid not in visible_set:
            continue
        chosen = effective.get(fid)
        if chosen is None:
            continue  # required check / emptiness handled by the engine
        binding = f.get("remote") or {}
        catalog_id = binding.get("catalogId")
        parent_id = binding.get("parentFieldId")
        if not isinstance(catalog_id, str) or not catalog_id:
            errors.append({"fieldId": fid, "code": "catalog_binding",
                           "message": f"字段 {f.get('label', fid)} 缺少有效的目录绑定 catalogId"})
            continue
        claim = claims.get(fid)
        if not isinstance(claim, dict):
            errors.append({"fieldId": fid, "code": "catalog_claim_missing",
                           "message": f"“{f.get('label', fid)}”缺少目录加载凭证（catalogClaims），请重新选择办事点"})
            continue
        if claim.get("catalogId") != catalog_id:
            errors.append({"fieldId": fid, "code": "catalog_claim_binding",
                           "message": f"“{f.get('label', fid)}”的目录凭证与字段绑定不一致，请重新选择"})
            continue
        parent_value = effective.get(parent_id) if parent_id else None
        if parent_value is None:
            errors.append({"fieldId": fid, "code": "catalog_parent_missing",
                           "message": f"“{f.get('label', fid)}”依赖的父字段没有有效答案，无法复核目录选择"})
            continue
        # The authoritative parent answer (server engine) is the only filter allowed.
        if claim.get("filter") != parent_value:
            errors.append({
                "fieldId": fid,
                "code": "catalog_parent_changed",
                "message": (
                    f"“{f.get('label', fid)}”的选择来自旧父值 {claim.get('filter')!r}，"
                    f"但父字段当前有效答案是 {parent_value!r}；父字段改变后子选择必须重选，"
                    "旧标签/旧身份不得继续生效"
                ),
                "claimFilter": claim.get("filter"),
                "authoritativeParent": parent_value,
            })
            continue
        if claim.get("optionId") != chosen:
            errors.append({
                "fieldId": fid,
                "code": "catalog_claim_option_mismatch",
                "message": "目录凭证中的选项身份与提交答案不一致，已拒绝（请重新选择）",
                "claimOptionId": claim.get("optionId"),
                "answerOptionId": chosen,
            })
            continue
        check = check_selection(catalog_id, parent_value, claim.get("version"), chosen)
        if not check["valid"]:
            err = {"fieldId": fid, "code": check["code"], "message": check["message"]}
            for k in ("currentVersion", "version", "versionStatus", "optionId"):
                if k in check:
                    err[k] = check[k]
            if check.get("option"):
                err["optionLabel"] = check["option"].get("label")
            errors.append(err)
    errors.sort(key=lambda e: next((f.get("position", 0) for f in definition.get("fields") or []
                                    if isinstance(f, dict) and f.get("id") == e["fieldId"]), 0))
    return errors
