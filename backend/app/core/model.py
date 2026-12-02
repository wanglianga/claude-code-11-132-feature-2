"""Canonical model definitions shared with the TypeScript engine.

The canonical JSON shape is:
{
  "schemaVersion": 1,
  "fields": [
    {
      "id": "<uuid-ish slug>",
      "label": "str",
      "position": 0,
      "type": "text" | "boolean" | "single_select" | "decimal",
      "required": bool,
      "condition": <CondExpr> | null,
      "options": [{"value": "code", "label": "..."}]        # single_select only
      "scale": 2                                           # decimal only
    }
  ]
}
Condition expression: {kind: "and"|"or"|"not", items:[...]}
                      {kind: "isEmpty", fieldId}
                      {kind: "equals", fieldId, operand}     operand: scalar literal for that field type
                      {kind: "num", fieldId, op: "lt"|"le"|"gt"|"ge", operand: decimal string or int}
Sufficiently expressive. Note: "not" negates its child expression.
"""

FIELD_TYPES = {"text", "boolean", "single_select", "decimal", "remote_options"}
NUM_OPS = {"lt", "le", "gt", "ge"}
MAX_CONDITION_NODES = 200
MAX_FIELDS = 100
MAX_DECIMAL_SCALE = 6
MAX_DECIMAL_INT_DIGITS = 12
REMOTE_LOAD_MODES = {"serial", "parallel"}


def err(code: str, message: str, **extra):
    d = {"code": code, "message": message}
    d.update(extra)
    return d


def is_condition_shape_ok(cond) -> bool:
    if cond is None:
        return True
    if not isinstance(cond, dict):
        return False
    kind = cond.get("kind")
    if kind in ("and", "or"):
        items = cond.get("items")
        if not isinstance(items, list) or len(items) == 0:
            return False
        return all(is_condition_shape_ok(it) for it in items)
    if kind == "not":
        return is_condition_shape_ok(cond.get("item"))
    if kind == "isEmpty":
        return isinstance(cond.get("fieldId"), str)
    if kind == "equals":
        return isinstance(cond.get("fieldId"), str) and "operand" in cond
    if kind == "num":
        return (
            isinstance(cond.get("fieldId"), str)
            and cond.get("op") in NUM_OPS
            and "operand" in cond
        )
    return False


def _count_nodes(cond) -> int:
    if cond is None:
        return 0
    kind = cond.get("kind")
    if kind in ("and", "or"):
        return 1 + sum(_count_nodes(it) for it in cond.get("items") or [])
    if kind == "not":
        return 1 + _count_nodes(cond.get("item"))
    return 1


def _refs(cond, out: set):
    if cond is None:
        return
    kind = cond.get("kind")
    if kind in ("and", "or"):
        for it in cond.get("items") or []:
            _refs(it, out)
    elif kind == "not":
        _refs(cond.get("item"), out)
    elif kind in ("isEmpty", "equals", "num"):
        out.add(cond.get("fieldId"))


def _parse_decimal_literal(value, scale: int):
    """Strict decimal literal: string or int, optional - sign, at most `scale`
    fractional digits. Return int of minor units or raise ValueError."""
    from .decimal_util import parse_decimal_to_minor
    try:
        return parse_decimal_to_minor(value, scale)
    except ValueError as e:
        raise ValueError(str(e))


def validate_definitions(fields: list) -> list:
    """Return list of errors; empty means publishable."""
    errors = []
    if not isinstance(fields, list) or not fields:
        return [err("fields", "表单至少需要一个字段")]
    if len(fields) > MAX_FIELDS:
        return [err("fields", f"字段数超过上限 {MAX_FIELDS}")]

    ids = {}
    for i, f in enumerate(fields):
        if not isinstance(f, dict):
            errors.append(err("field_shape", f"第 {i + 1} 个字段不是对象"))
            continue
        fid = f.get("id")
        if not isinstance(fid, str) or not fid.strip():
            errors.append(err("field_id", f"第 {i + 1} 个字段缺少稳定身份 id", fieldPosition=i))
            continue
        if fid in ids:
            errors.append(err("duplicate_id", f"字段 id 重复: {fid}", fieldId=fid))
        ids[fid] = f
        label = f.get("label")
        if not isinstance(label, str) or not label.strip():
            errors.append(err("label", "字段标题不能为空", fieldId=fid))
        ftype = f.get("type")
        if ftype not in FIELD_TYPES:
            errors.append(err("type", f"字段 {fid} 类型未知: {ftype!r}", fieldId=fid))
            continue
        pos = f.get("position")
        if not isinstance(pos, int) or isinstance(pos, bool) or pos < 0:
            errors.append(err("position", f"字段 {fid} 的 position 必须是非负整数", fieldId=fid))
        if not isinstance(f.get("required"), bool):
            errors.append(err("required", f"字段 {fid} 的 required 必须是布尔值", fieldId=fid))
        if ftype == "single_select":
            opts = f.get("options")
            if not isinstance(opts, list) or not opts:
                errors.append(err("options", f"单选字段 {fid} 至少需要一个选项", fieldId=fid))
            else:
                vals = {}
                for o in opts:
                    if not isinstance(o, dict) or not isinstance(o.get("value"), str) or not o.get("value"):
                        errors.append(err("option", f"单选字段 {fid} 的选项结构不合法", fieldId=fid))
                        break
                    if o["value"] in vals:
                        errors.append(err("option_dup", f"单选字段 {fid} 选项值重复", fieldId=fid))
                    vals[o["value"]] = o
                    if not isinstance(o.get("label"), str) or not o["label"]:
                        errors.append(err("option_label", f"单选字段 {fid} 选项标题不能为空", fieldId=fid))
        elif ftype == "decimal":
            scale = f.get("scale")
            if not isinstance(scale, int) or isinstance(scale, bool) or not (0 <= scale <= MAX_DECIMAL_SCALE):
                errors.append(err("scale", f"字段 {fid} 的 scale 必须是 0..{MAX_DECIMAL_SCALE} 的整数", fieldId=fid))
        elif ftype == "remote_options":
            rb = f.get("remote")
            if not isinstance(rb, dict):
                errors.append(err("remote_binding", f"远程选项字段 {fid} 缺少 remote 目录绑定", fieldId=fid))
            else:
                cid = rb.get("catalogId")
                if not isinstance(cid, str) or not cid.strip():
                    errors.append(err("remote_catalog", f"字段 {fid} 的 remote.catalogId 必须是非空字符串", fieldId=fid))
                pid = rb.get("parentFieldId")
                if not isinstance(pid, str) or not pid.strip():
                    errors.append(err("remote_parent", f"字段 {fid} 的 remote.parentFieldId 必须是非空字段 id", fieldId=fid))
                mode = rb.get("mode", "parallel")
                if mode not in REMOTE_LOAD_MODES:
                    errors.append(err("remote_mode", f"字段 {fid} 的 remote.mode 必须是 serial 或 parallel", fieldId=fid))
                pages = rb.get("candidatePages", 3)
                if not isinstance(pages, int) or isinstance(pages, bool) or not (1 <= pages <= 12):
                    errors.append(err("remote_pages", f"字段 {fid} 的 remote.candidatePages 必须是 1..12 的整数", fieldId=fid))
                retries = rb.get("maxRetries", 2)
                if not isinstance(retries, int) or isinstance(retries, bool) or not (0 <= retries <= 5):
                    errors.append(err("remote_retries", f"字段 {fid} 的 remote.maxRetries 必须是 0..5 的整数", fieldId=fid))
                timeout = rb.get("timeoutMs", 9000)
                if not isinstance(timeout, int) or isinstance(timeout, bool) or not (500 <= timeout <= 60000):
                    errors.append(err("remote_timeout", f"字段 {fid} 的 remote.timeoutMs 必须是 500..60000 的整数", fieldId=fid))
        if not is_condition_shape_ok(f.get("condition")):
            errors.append(err("condition_shape", f"字段 {fid} 的显示条件结构不合法", fieldId=fid))
        elif _count_nodes(f.get("condition")) > MAX_CONDITION_NODES:
            errors.append(err("condition_size", f"字段 {fid} 的条件过于复杂", fieldId=fid))

    # Semantic checks on conditions
    for fid, f in ids.items():
        if not isinstance(f, dict) or not is_condition_shape_ok(f.get("condition")):
            continue
        refs = set()
        _refs(f.get("condition"), refs)
        for ref in refs:
            if ref == fid:
                errors.append(err("self_ref", f"字段 {fid} 的条件引用了自身", fieldId=fid, refId=ref))
                continue
            if ref not in ids:
                errors.append(err("unknown_ref", f"字段 {fid} 的条件引用了未知字段 {ref}", fieldId=fid, refId=ref))
                continue
            reftype = ids[ref].get("type")
            _check_operand_types(f.get("condition"), ref, ids[ref], fid, errors)

    # Remote-options binding cross-checks: registered fixed catalog + real parent.
    for fid, f in ids.items():
        if not isinstance(f, dict) or f.get("type") != "remote_options":
            continue
        rb = f.get("remote") or {}
        cid = rb.get("catalogId")
        if isinstance(cid, str) and cid.strip():
            from ..catalog.service import CATALOGS

            if cid not in CATALOGS:
                errors.append(
                    err("remote_catalog_unknown",
                        f"字段 {fid} 绑定的固定目录 {cid!r} 未在服务端注册；只允许使用已发布的固定目录协议，不能拼接任意 URL",
                        fieldId=fid, catalogId=cid)
                )
        pid = rb.get("parentFieldId")
        if isinstance(pid, str) and pid.strip():
            if pid == fid:
                errors.append(err("remote_parent_self", f"远程选项字段 {fid} 不能以自身作为父字段", fieldId=fid))
            elif pid not in ids:
                errors.append(err("remote_parent_unknown", f"字段 {fid} 的父字段 {pid} 不存在", fieldId=fid, refId=pid))
            elif ids[pid].get("type") != "single_select":
                errors.append(
                    err("remote_parent_type",
                        f"字段 {fid} 的父字段 {pid} 必须是 single_select（具有固定有效取值集合），当前类型为 {ids[pid].get('type')}",
                        fieldId=fid, refId=pid)
                )

    # Cycle detection (Kahn)
    nodes = set(ids.keys())
    dep_edges = {n: set() for n in nodes}
    for fid, f in ids.items():
        if not isinstance(f, dict):
            continue
        refs = set()
        _refs(f.get("condition"), refs)
        dep_edges[fid] = {r for r in refs if r in nodes}

    cycle_errs = _detect_cycles(dep_edges)
    for cyc in cycle_errs:
        errors.append(err("cycle", "显示条件依赖存在环: " + " → ".join(cyc), cycle=cyc))

    return errors


def _check_operand_types(cond, ref_id, ref_field, owner_id, errors):
    """Walk condition; for comparisons on ref_id, ensure operand type matches field type."""
    if cond is None:
        return
    kind = cond.get("kind")
    ref_type = ref_field.get("type")
    if kind in ("and", "or"):
        for it in cond.get("items") or []:
            _check_operand_types(it, ref_id, ref_field, owner_id, errors)
    elif kind == "not":
        _check_operand_types(cond.get("item"), ref_id, ref_field, owner_id, errors)
    elif kind == "isEmpty":
        pass
    elif kind == "equals":
        if cond.get("fieldId") == ref_id:
            op = cond.get("operand")
            ok = True
            if ref_type == "boolean":
                ok = isinstance(op, bool)
            elif ref_type == "text":
                ok = isinstance(op, str)
            elif ref_type == "single_select":
                vals = {o.get("value") for o in ref_field.get("options") or [] if isinstance(o, dict)}
                ok = isinstance(op, str) and op in vals
            elif ref_type == "remote_options":
                # Remote identities are catalog-version dependent; at design time we
                # only require a non-empty string identity literal.
                ok = isinstance(op, str) and bool(op.strip())
            elif ref_type == "decimal":
                try:
                    _parse_decimal_literal(op, ref_field.get("scale", 0))
                except ValueError:
                    ok = False
            if not ok:
                errors.append(
                    err("operand_type", f"字段 {owner_id} 的条件中 equals 操作数类型与字段 {ref_id}({ref_type}) 不符", fieldId=owner_id, refId=ref_id)
                )
    elif kind == "num":
        if cond.get("fieldId") == ref_id:
            if ref_type != "decimal":
                errors.append(
                    err("operand_type", f"字段 {owner_id} 的条件对非数值字段 {ref_id}({ref_type}) 使用了数值比较", fieldId=owner_id, refId=ref_id)
                )
            else:
                try:
                    _parse_decimal_literal(cond.get("operand"), ref_field.get("scale", 0))
                except ValueError:
                    errors.append(
                        err("operand_type", f"字段 {owner_id} 的条件数值操作数超出字段 {ref_id} 的精度", fieldId=owner_id, refId=ref_id)
                    )


def _detect_cycles(edges: dict) -> list:
    """Return list of cycles as node lists. edges[n] = deps of n."""
    cycles = []
    # DFS with color
    color = {n: 0 for n in edges}  # 0 white 1 gray 2 black
    stack = []

    def dfs(u):
        color[u] = 1
        stack.append(u)
        for v in sorted(edges[u]):
            if color.get(v, 2) == 1:
                idx = stack.index(v)
                cycles.append(stack[idx:] + [v])
            elif color.get(v, 2) == 0:
                dfs(v)
        stack.pop()
        color[u] = 2

    for n in sorted(edges):
        if color[n] == 0:
            dfs(n)
    # Deduplicate cycles by frozenset of nodes
    seen, uniq = set(), []
    for c in cycles:
        key = frozenset(c)
        if key not in seen:
            seen.add(key)
            uniq.append(c)
    return uniq


def compute_graph(fields: list):
    """Return dict {fieldId: [depIds]} and topological order (parents first)."""
    deps = {}
    for f in fields:
        refs = set()
        _refs(f.get("condition"), refs)
        deps[f["id"]] = sorted(refs)
    inorder = _topo(deps)
    return {"deps": deps, "order": inorder}


def _topo(deps: dict):
    # Kahn with deterministic ordering: emit ordered by (field position, id)
    indeg = {n: len(deps[n]) for n in deps}
    children = {n: [] for n in deps}
    for n, ds in deps.items():
        for d in ds:
            children[d].append(n)
    ready = sorted([n for n in deps if indeg[n] == 0])
    out = []
    while ready:
        n = ready.pop(0)
        out.append(n)
        for c in sorted(children[n]):
            indeg[c] -= 1
            if indeg[c] == 0:
                ready.append(c)
        ready.sort()
    return out
