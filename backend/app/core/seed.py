"""Fictional registration sample: household assistive-device registry."""
import uuid

HOUSEHOLD_FORM_ID = uuid.UUID("00000000-0000-4000-8000-000000000001")
CATALOG_FORM_ID = uuid.UUID("00000000-0000-4000-8000-000000000002")

HOUSEHOLD_FIELDS = [
    {
        "id": "carry_device",
        "label": "是否携带设备",
        "position": 0,
        "type": "boolean",
        "required": True,
        "condition": None,
    },
    {
        "id": "device_no",
        "label": "设备编号",
        "position": 1,
        "type": "text",
        "required": True,
        "condition": {"kind": "equals", "fieldId": "carry_device", "operand": True},
    },
    {
        "id": "device_kind",
        "label": "设备类别",
        "position": 2,
        "type": "single_select",
        "required": True,
        "condition": {"kind": "equals", "fieldId": "carry_device", "operand": True},
        "options": [
            {"value": "wheelchair", "label": "轮椅"},
            {"value": "walker", "label": "助行器"},
            {"value": "other", "label": "其他"},
        ],
    },
    {
        "id": "quantity",
        "label": "设备数量",
        "position": 3,
        "type": "decimal",
        "required": False,
        "scale": 0,
        "condition": None,
    },
    {
        "id": "subsidy_amount",
        "label": "申请补贴金额（元，两位小数）",
        "position": 4,
        "type": "decimal",
        "required": False,
        "scale": 2,
        "condition": {"kind": "num", "fieldId": "quantity", "op": "gt", "operand": "0"},
    },
    {
        "id": "needs_delivery",
        "label": "是否需要送货上门",
        "position": 5,
        "type": "boolean",
        "required": True,
        "condition": {
            "kind": "and",
            "items": [
                {"kind": "equals", "fieldId": "carry_device", "operand": True},
                {"kind": "num", "fieldId": "quantity", "op": "ge", "operand": "1"},
            ],
        },
    },
    {
        "id": "contact_note",
        "label": "备注",
        "position": 6,
        "type": "text",
        "required": False,
        "condition": None,
    },
    {
        "id": "emergency_contact",
        "label": "紧急联系人电话（仅在不携带设备时需要）",
        "position": 7,
        "type": "text",
        "required": True,
        "condition": {
            "kind": "and",
            "items": [
                {"kind": "not", "item": {"kind": "equals", "fieldId": "carry_device", "operand": True}},
                {"kind": "isEmpty", "fieldId": "contact_note"},
            ],
        },
    },
]


def sample_definition():
    return {
        "schemaVersion": 1,
        "fields": HOUSEHOLD_FIELDS,
    }


# ---------------------------------------------------------------------------
# Dependent remote-options demo: city (fixed single_select) -> service point
# (remote_options backed by the bundled 3-page local catalog). The catalog data
# lives in app/catalog/data/service_points.json and is served by app/catalog.
# ---------------------------------------------------------------------------

CATALOG_FIELDS = [
    {
        "id": "city",
        "label": "所在城市",
        "position": 0,
        "type": "single_select",
        "required": True,
        "condition": None,
        "options": [
            {"value": "city_a", "label": "城市A · 东城区"},
            {"value": "city_b", "label": "城市B · 西城区"},
        ],
    },
    {
        "id": "service_point",
        "label": "办事点（远程分页目录）",
        "position": 1,
        "type": "remote_options",
        "required": True,
        "condition": None,
        "remote": {
            "catalogId": "service-points",
            "parentFieldId": "city",
            # Default loading organization: parallel fan-out over the fixed
            # candidate pages, merged back in page-cursor order. The field UI also
            # offers a serial mode; both retry pages independently.
            "mode": "parallel",
            "candidatePages": 3,
            "maxRetries": 2,
            "timeoutMs": 9000,
        },
    },
    {
        "id": "point_specific_note",
        "label": "特定办事点说明（仅选中 SP-A-001 时显示）",
        "position": 2,
        "type": "text",
        "required": False,
        "condition": {
            "kind": "equals",
            "fieldId": "service_point",
            "operand": "SP-A-001",
        },
    },
    {
        "id": "visit_note",
        "label": "办理备注",
        "position": 3,
        "type": "text",
        "required": False,
        "condition": None,
    },
]


def catalog_sample_definition():
    return {
        "schemaVersion": 1,
        "fields": CATALOG_FIELDS,
    }


def seed_reference_data(conn):
    """2025 fictional demo reference manifest."""
    return {
        "agency": "虚构示例登记处（非真实政务系统）",
        "noticeNo": "XJ-2026-0001",
        "items": [
            {"code": "wheelchair", "name": "标准轮椅", "unit": "台"},
            {"code": "walker", "name": "助行器", "unit": "台"},
        ],
    }
