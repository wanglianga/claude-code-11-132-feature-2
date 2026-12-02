"""Tests for the dependent remote-options catalog protocol and submit authority.

Uses an isolated schema ``forms_catalog_test`` so it can run alongside
``test_api.py`` (which owns ``forms_test``) in the same pytest process.
"""
import os
import sys
import uuid

os.environ["FORMS_SCHEMA"] = "forms_catalog_test"

import psycopg  # noqa: E402
import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app import db as appdb  # noqa: E402
from app import main as appmain  # noqa: E402
from app.catalog import service as catsvc  # noqa: E402
from app.core.seed import CATALOG_FORM_ID  # noqa: E402

appdb.FORMS_SCHEMA = "forms_catalog_test"

H_CLERK = {"X-User": "clerk"}
H_ADMIN = {"X-User": "admin"}
CID = "service-points"
V1 = "sp-cat-v1"
V2 = "sp-cat-v2"


@pytest.fixture(scope="session")
def client():
    appdb.close_pool()
    with psycopg.connect(appdb.DATABASE_URL, autocommit=True) as conn:
        with conn.cursor() as cur:
            cur.execute(f"DROP SCHEMA IF EXISTS {appdb.FORMS_SCHEMA} CASCADE")
    with TestClient(appmain.app) as c:
        yield c


@pytest.fixture(autouse=True)
def reset_catalog_runtime():
    catsvc.reset_runtime()
    yield
    catsvc.reset_runtime()


@pytest.fixture(scope="session")
def catalog_version(client):
    meta = client.get("/api/meta").json()
    assert meta["catalogFormId"] == str(CATALOG_FORM_ID)
    detail = client.get(f"/api/forms/{CATALOG_FORM_ID}").json()
    return detail["versions"][0]["id"]


def claim(fid, filter_value, version, option_id, label=None):
    return {
        "catalogId": CID,
        "version": version,
        "filter": filter_value,
        "optionId": option_id,
        "label": label or option_id,
    }


def make_catalog_draft(client, version_id, answers, claims):
    r = client.post(
        "/api/drafts",
        json={"versionId": version_id, "answers": answers, "catalogClaims": claims},
        headers=H_CLERK,
    )
    assert r.status_code == 201, r.text
    return r.json()


def submit(client, draft_id, answers, claims, revision=0):
    return client.post(
        f"/api/drafts/{draft_id}/submit",
        json={
            "requestNo": "REQ-CAT-" + uuid.uuid4().hex,
            "draftRevision": revision,
            "answers": answers,
            "catalogClaims": claims,
        },
        headers=H_CLERK,
    )


# ------------------------------------------------------------- protocol reads


def test_catalog_manifest_lists_fixed_versions(client):
    r = client.get("/api/catalogs", headers=H_CLERK)
    assert r.status_code == 200, r.text
    catalogs = {c["catalogId"]: c for c in r.json()["catalogs"]}
    assert CID in catalogs
    m = catalogs[CID]
    assert m["protocol"] == "catalog-page-v1"
    assert m["activeVersion"] == V1
    assert [v["version"] for v in m["versions"]] == [V1, V2]
    assert {f["value"] for f in m["filters"]} == {"city_a", "city_b"}

    m2 = client.get(f"/api/catalogs/{CID}", headers=H_CLERK).json()
    assert m2["catalogId"] == CID


def test_three_pages_return_stable_identities_and_total(client):
    seen = []
    for page in (1, 2, 3):
        r = client.get(
            f"/api/catalogs/{CID}/pages",
            params={"filter": "city_a", "version": V1, "page": page},
            headers=H_CLERK,
        )
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["totalPages"] == 3
        assert body["page"] == page
        assert body["version"] == V1
        assert body["filter"] == "city_a"
        assert len(body["items"]) == 3
        seen.extend(i["id"] for i in body["items"])
    assert seen == [f"SP-A-00{i}" for i in range(1, 10)]
    assert len(set(seen)) == 9


def test_filter_and_page_type_validation(client):
    r = client.get(f"/api/catalogs/{CID}/pages", params={"filter": "city_a!", "page": 1}, headers=H_CLERK)
    assert r.status_code == 400
    assert r.json()["detail"]["code"] == "catalog_filter_invalid"

    r2 = client.get(f"/api/catalogs/{CID}/pages", params={"filter": "city_a", "page": 0}, headers=H_CLERK)
    assert r2.status_code == 422

    r3 = client.get(f"/api/catalogs/{CID}/pages", params={"filter": "city_x", "page": 1}, headers=H_CLERK)
    assert r3.status_code == 400
    assert r3.json()["detail"]["code"] == "catalog_filter_unknown"

    r4 = client.get("/api/catalogs/not-a-catalog/pages",
                    params={"filter": "city_a", "page": 1}, headers=H_CLERK)
    assert r4.status_code == 404
    assert r4.json()["detail"]["code"] == "catalog_not_found"


def test_same_display_name_is_distinct_by_identity_and_city(client):
    a2 = client.get(f"/api/catalogs/{CID}/pages",
                     params={"filter": "city_a", "version": V1, "page": 1}, headers=H_CLERK).json()
    b2 = client.get(f"/api/catalogs/{CID}/pages",
                    params={"filter": "city_b", "version": V1, "page": 1}, headers=H_CLERK).json()
    a_same = next(i for i in a2["items"] if i["label"] == "街道便民服务中心")
    b_same = next(i for i in b2["items"] if i["label"] == "街道便民服务中心")
    assert a_same["id"] == "SP-A-002"
    assert b_same["id"] == "SP-B-002"
    assert a_same["id"] != b_same["id"]

    ok_a = client.post(f"/api/catalogs/{CID}/verify",
                       json={"filter": "city_a", "version": V1, "optionId": "SP-A-002"},
                       headers=H_CLERK).json()
    assert ok_a["valid"] is True

    cross = client.post(f"/api/catalogs/{CID}/verify",
                        json={"filter": "city_b", "version": V1, "optionId": "SP-A-002"},
                        headers=H_CLERK).json()
    assert cross["valid"] is False
    assert cross["code"] == "catalog_option_unknown"

    ok_b = client.post(f"/api/catalogs/{CID}/verify",
                       json={"filter": "city_b", "version": V1, "optionId": "SP-B-002"},
                       headers=H_CLERK).json()
    assert ok_b["valid"] is True


def test_ineligible_option_is_not_selectable_by_authority(client):
    r = client.post(f"/api/catalogs/{CID}/verify",
                    json={"filter": "city_a", "version": V1, "optionId": "SP-A-004"},
                    headers=H_CLERK).json()
    assert r["valid"] is False
    assert r["code"] == "catalog_option_ineligible"
    assert r["option"]["eligible"] is False
    assert r["option"]["eligibilityReason"]


def test_forged_identity_rejected_by_catalog(client):
    r = client.post(f"/api/catalogs/{CID}/verify",
                    json={"filter": "city_a", "version": V1, "optionId": "SP-FAKE-999"},
                    headers=H_CLERK).json()
    assert r["valid"] is False
    assert r["code"] == "catalog_option_unknown"


# ------------------------------------------------------------- sim harness


def test_sim_fail_once_then_retry_succeeds(client):
    script = client.post(
        "/api/catalog-sim/scripts",
        json={
            "catalogId": CID,
            "rules": {
                "city_a|1": {"delayMs": 10, "failAttempts": 1, "httpError": 500},
                "city_a|2": {"delayMs": 5},
                "city_a|3": {"delayMs": 5},
            },
        },
        headers=H_ADMIN,
    )
    assert script.status_code == 200, script.text
    sim_id = script.json()["simId"]

    first = client.get(f"/api/catalogs/{CID}/pages",
                      params={"filter": "city_a", "version": V1, "page": 1, "simId": sim_id},
                      headers=H_CLERK)
    assert first.status_code == 500
    assert first.json()["detail"]["code"] == "catalog_page_failed"

    second = client.get(f"/api/catalogs/{CID}/pages",
                        params={"filter": "city_a", "version": V1, "page": 1, "simId": sim_id},
                        headers=H_CLERK)
    assert second.status_code == 200, second.text
    assert second.json()["sim"]["attempt"] == 2
    assert len(second.json()["items"]) == 3


def test_sim_duplicate_payload_marks_duplication(client):
    script = client.post(
        "/api/catalog-sim/scripts",
        json={"catalogId": CID, "rules": {"*|1": {"duplicateItems": True}}},
        headers=H_ADMIN,
    ).json()
    sim_id = script["simId"]
    body = client.get(f"/api/catalogs/{CID}/pages",
                      params={"filter": "city_a", "version": V1, "page": 1, "simId": sim_id},
                      headers=H_CLERK).json()
    assert body["duplicated"] is True
    ids = [i["id"] for i in body["items"]]
    assert len(ids) == 6 and len(set(ids)) == 3


def test_sim_reset_restores_active_version(client):
    client.post("/api/catalog-sim/catalogs/{cid}/versions".replace("{cid}", CID),
                json={"retireVersion": V1, "activateVersion": V2}, headers=H_ADMIN)
    m = client.get(f"/api/catalogs/{CID}", headers=H_CLERK).json()
    assert m["activeVersion"] == V2
    assert next(v["status"] for v in m["versions"] if v["version"] == V1) == "retired"

    r = client.post("/api/catalog-sim/reset", headers=H_ADMIN)
    assert r.status_code == 200
    m2 = client.get(f"/api/catalogs/{CID}", headers=H_CLERK).json()
    assert m2["activeVersion"] == V1
    assert all(v["status"] != "retired" for v in m2["versions"])


def test_retired_version_verify_requires_reselect(client):
    client.post("/api/catalog-sim/catalogs/{cid}/versions".replace("{cid}", CID),
                json={"retireVersion": V1, "activateVersion": V2}, headers=H_ADMIN)
    old = client.post(f"/api/catalogs/{CID}/verify",
                      json={"filter": "city_a", "version": V1, "optionId": "SP-A-002"},
                      headers=H_CLERK).json()
    assert old["valid"] is False
    assert old["code"] == "catalog_version_retired"
    assert old["currentVersion"] == V2

    # v2 ships the SAME display name with a NEW identity; it must not be substituted
    # for the retired v1 identity.
    new = client.post(f"/api/catalogs/{CID}/verify",
                      json={"filter": "city_a", "version": V2, "optionId": "SP-A-010"},
                      headers=H_CLERK).json()
    assert new["valid"] is True
    assert new["option"]["label"] == "街道便民服务中心"
    assert new["option"]["id"] != "SP-A-002"

    stale_id_in_v2 = client.post(f"/api/catalogs/{CID}/verify",
                                 json={"filter": "city_a", "version": V2, "optionId": "SP-A-002"},
                                 headers=H_CLERK).json()
    assert stale_id_in_v2["valid"] is False
    assert stale_id_in_v2["code"] == "catalog_option_unknown"


# ------------------------------------------------------------- submit authority


def test_submit_valid_catalog_selection_persists(client, catalog_version):
    answers = {"city": "city_a", "service_point": "SP-A-001"}
    claims = {"service_point": claim("service_point", "city_a", V1, "SP-A-001", "东城区政务服务中心")}
    d = make_catalog_draft(client, catalog_version, answers, claims)
    got = client.get(f"/api/drafts/{d['id']}", headers=H_CLERK).json()
    assert got["catalogClaims"]["service_point"]["optionId"] == "SP-A-001"

    r = submit(client, d["id"], answers, claims)
    assert r.status_code == 200, r.text
    assert r.json()["effective"]["service_point"] == "SP-A-001"
    assert r.json()["effective"]["city"] == "city_a"


def test_submit_city_b_same_name_identity_ok(client, catalog_version):
    answers = {"city": "city_b", "service_point": "SP-B-002"}
    claims = {"service_point": claim("service_point", "city_b", V1, "SP-B-002", "街道便民服务中心")}
    d = make_catalog_draft(client, catalog_version, answers, claims)
    r = submit(client, d["id"], answers, claims)
    assert r.status_code == 200, r.text


def test_submit_forged_catalog_identity_blocked(client, catalog_version):
    answers = {"city": "city_a", "service_point": "SP-FAKE-999"}
    claims = {"service_point": claim("service_point", "city_a", V1, "SP-FAKE-999")}
    d = make_catalog_draft(client, catalog_version, answers, claims)
    r = submit(client, d["id"], answers, claims)
    assert r.status_code == 422
    errs = r.json()["detail"]["errors"]
    cat_err = next(e for e in errs if e["fieldId"] == "service_point")
    assert cat_err["code"] == "catalog_option_unknown"


def test_submit_cross_city_identity_blocked(client, catalog_version):
    # Answer uses city_b as parent but carries city_a's same-named identity.
    answers = {"city": "city_b", "service_point": "SP-A-002"}
    claims = {"service_point": claim("service_point", "city_b", V1, "SP-A-002")}
    d = make_catalog_draft(client, catalog_version, answers, claims)
    r = submit(client, d["id"], answers, claims)
    assert r.status_code == 422
    codes = {e["code"] for e in r.json()["detail"]["errors"] if e["fieldId"] == "service_point"}
    assert "catalog_option_unknown" in codes


def test_submit_parent_changed_stale_pin_blocked(client, catalog_version):
    # Parent is now city_b with a valid B choice, but the receipt still pins city_a.
    answers = {"city": "city_b", "service_point": "SP-B-002"}
    claims = {"service_point": claim("service_point", "city_a", V1, "SP-A-002")}
    d = make_catalog_draft(client, catalog_version, answers, claims)
    r = submit(client, d["id"], answers, claims)
    assert r.status_code == 422
    err = next(e for e in r.json()["detail"]["errors"] if e["fieldId"] == "service_point")
    assert err["code"] == "catalog_parent_changed"
    assert err["authoritativeParent"] == "city_b"


def test_submit_missing_claim_blocked(client, catalog_version):
    answers = {"city": "city_a", "service_point": "SP-A-001"}
    d = make_catalog_draft(client, catalog_version, answers, {})
    r = submit(client, d["id"], answers, {})
    assert r.status_code == 422
    err = next(e for e in r.json()["detail"]["errors"] if e["fieldId"] == "service_point")
    assert err["code"] == "catalog_claim_missing"


def test_submit_retired_version_fails_and_lists_field_then_reselect_v2_succeeds(
    client, catalog_version
):
    client.post("/api/catalog-sim/reset", headers=H_ADMIN)
    client.post("/api/catalog-sim/catalogs/{cid}/versions".replace("{cid}", CID),
                json={"retireVersion": V1, "activateVersion": V2}, headers=H_ADMIN)

    # Stage 1: selection made under v1 before retirement; submit after swap -> hard fail.
    answers_v1 = {"city": "city_a", "service_point": "SP-A-002"}
    claims_v1 = {"service_point": claim("service_point", "city_a", V1, "SP-A-002", "街道便民服务中心")}
    d1 = make_catalog_draft(client, catalog_version, answers_v1, claims_v1)
    r1 = submit(client, d1["id"], answers_v1, claims_v1)
    assert r1.status_code == 422, r1.text
    errors = r1.json()["detail"]["errors"]
    needs = [e for e in errors if e["fieldId"] == "service_point"]
    assert len(needs) == 1
    assert needs[0]["code"] == "catalog_version_retired"
    assert needs[0]["currentVersion"] == V2
    assert "重选" in needs[0]["message"]

    # Stage 2: explicit re-selection in v2 with the NEW identity (same display name)
    # and a fresh receipt -> accepted. No name-based substitution happened.
    answers_v2 = {"city": "city_a", "service_point": "SP-A-010"}
    claims_v2 = {"service_point": claim("service_point", "city_a", V2, "SP-A-010", "街道便民服务中心")}
    d2 = make_catalog_draft(client, catalog_version, answers_v2, claims_v2)
    r2 = submit(client, d2["id"], answers_v2, claims_v2)
    assert r2.status_code == 200, r2.text
    assert r2.json()["effective"]["service_point"] == "SP-A-010"


def test_draft_save_updates_catalog_claims(client, catalog_version):
    d = make_catalog_draft(client, catalog_version, {"city": "city_a"}, {})
    claims = {"service_point": claim("service_point", "city_a", V1, "SP-A-001")}
    r = client.put(
        f"/api/drafts/{d['id']}",
        json={"expectedRevision": 0, "answers": {"city": "city_a", "service_point": "SP-A-001"},
              "stash": {}, "catalogClaims": claims},
        headers=H_CLERK,
    )
    assert r.status_code == 200, r.text
    saved = r.json()
    assert saved["revision"] == 1
    assert saved["catalogClaims"]["service_point"]["optionId"] == "SP-A-001"


# ------------------------------------------------------------- definition binding


def test_designer_cannot_bind_unregistered_catalog_or_bad_parent(client):
    bad_catalog = {
        "schemaVersion": 1,
        "fields": [
            {"id": "city", "label": "城市", "position": 0, "type": "single_select", "required": True,
             "condition": None,
             "options": [{"value": "city_a", "label": "A"}]},
            {"id": "sp", "label": "点", "position": 1, "type": "remote_options", "required": False,
             "condition": None,
             "remote": {"catalogId": "https://evil.example/catalog", "parentFieldId": "city",
                        "mode": "parallel", "candidatePages": 3}},
        ],
    }
    r = client.post("/api/forms", json={"name": "坏绑定", "definition": bad_catalog}, headers=H_ADMIN)
    assert r.status_code == 422
    codes = {e["code"] for e in r.json()["detail"]["errors"]}
    assert "remote_catalog_unknown" in codes

    bad_parent = {
        "schemaVersion": 1,
        "fields": [
            {"id": "note", "label": "备注", "position": 0, "type": "text", "required": False, "condition": None},
            {"id": "sp", "label": "点", "position": 1, "type": "remote_options", "required": False,
             "condition": None,
             "remote": {"catalogId": CID, "parentFieldId": "note", "mode": "serial", "candidatePages": 3}},
        ],
    }
    r2 = client.post("/api/forms", json={"name": "坏父字段", "definition": bad_parent}, headers=H_ADMIN)
    assert r2.status_code == 422
    codes2 = {e["code"] for e in r2.json()["detail"]["errors"]}
    assert "remote_parent_type" in codes2


def test_catalog_form_published_with_compiled_plan(client, catalog_version):
    v = client.get(f"/api/versions/{catalog_version}", headers=H_CLERK).json()
    assert v["evalMode"] == "compiled"
    assert v["planStatus"] == "ready"
    f = next(x for x in v["definition"]["fields"] if x["id"] == "service_point")
    assert f["type"] == "remote_options"
    assert f["remote"]["catalogId"] == CID
