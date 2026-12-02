"""HTTP routes for the fixed catalog-page-v1 protocol and its local sim harness."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field

from .. import auth
from . import service as cat

catalog_router = APIRouter(prefix="/api/catalogs", tags=["catalog"])
sim_router = APIRouter(prefix="/api/catalog-sim", tags=["catalog-sim"])


class VerifyBody(BaseModel):
    filter: str = Field(min_length=1, max_length=64)
    version: str | None = Field(default=None, max_length=64)
    optionId: str = Field(min_length=1, max_length=96)


class ScriptBody(BaseModel):
    catalogId: str = Field(min_length=1, max_length=64)
    preset: str | None = None
    rules: dict[str, dict[str, Any]] | None = None


class VersionStateBody(BaseModel):
    activeVersion: str | None = None
    activateVersion: str | None = None
    retireVersion: str | None = None
    retireVersions: list[str] | None = None
    unretire: bool = False


# ------------------------------------------------------- published fixed protocol


@catalog_router.get("")
def list_catalogs(user=Depends(auth.current_user)):
    return {"protocol": cat.PROTOCOL, "catalogs": cat.list_catalogs()}


@catalog_router.get("/{catalog_id}")
def get_manifest(catalog_id: str, user=Depends(auth.current_user)):
    return cat.manifest(catalog_id)


@catalog_router.get("/{catalog_id}/pages")
async def get_page(
    catalog_id: str,
    filter: str = Query(..., description="父字段的有效过滤值，做字符/类型核验"),
    page: int = Query(1, ge=1, le=cat.MAX_PAGE, description="显式页号，从 1 开始"),
    version: str | None = Query(default=None, description="目录版本；省略时用当前激活版本"),
    simId: str | None = Query(default=None, description="可选：模拟剧本 id（故障注入）"),
    user=Depends(auth.current_user),
):
    return await cat.get_page(catalog_id, filter, version, page, simId)


@catalog_router.post("/{catalog_id}/verify")
def verify_option(catalog_id: str, body: VerifyBody, user=Depends(auth.current_user)):
    """Authoritative catalog-side re-check of one identity under a pinned version."""
    return cat.check_selection(catalog_id, body.filter, body.version, body.optionId)


# ------------------------------------------------------------- local sim controls


@sim_router.post("/scripts")
def create_script(body: ScriptBody, user=Depends(auth.current_user)):
    return cat.configure_script(body.catalogId, body.model_dump())


@sim_router.post("/reset")
def reset_sim(user=Depends(auth.current_user)):
    cat.reset_runtime()
    return {"ok": True, "state": cat.sim_state()}


@sim_router.get("/state")
def sim_state(user=Depends(auth.current_user)):
    return cat.sim_state()


@sim_router.post("/catalogs/{catalog_id}/versions")
def set_versions(catalog_id: str, body: VersionStateBody, user=Depends(auth.current_user)):
    return cat.set_version_state(catalog_id, body.model_dump(exclude_none=True))
