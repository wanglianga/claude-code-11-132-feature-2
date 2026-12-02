import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { RemoteOptionsField } from "../components/RemoteOptionsField";
import type { FieldDef } from "../engine";
import type { CatalogClaim } from "../types";

const field: FieldDef = {
  id: "service_point",
  label: "办事点（远程分页目录）",
  position: 1,
  type: "remote_options",
  required: true,
  condition: null,
  remote: {
    catalogId: "service-points",
    parentFieldId: "city",
    mode: "parallel",
    candidatePages: 3,
    maxRetries: 2,
    timeoutMs: 9000,
  },
};

const noop = () => {};

function render(props: { value?: unknown; claim?: CatalogClaim | null; parentValue?: unknown }) {
  return renderToStaticMarkup(
    <RemoteOptionsField
      field={field}
      value={props.value ?? null}
      claim={props.claim ?? null}
      parentValue={props.parentValue ?? null}
      parentLabel="所在城市"
      onChange={noop}
      onClaim={noop}
    />,
  );
}

describe("RemoteOptionsField render smoke (SSR, effects do not run)", () => {
  it("renders the parent-empty prompt without requesting a catalog", () => {
    const html = render({ parentValue: null });
    expect(html).toContain("依赖远程目录");
    expect(html).toContain("请先选择上级「所在城市」");
    expect(html).toContain("service-points");
  });

  it("renders three candidate page blocks with skeletons for a valid parent", () => {
    const html = render({ parentValue: "city_a" });
    expect(html).toContain("第 1 页");
    expect(html).toContain("第 2 页");
    expect(html).toContain("第 3 页");
    expect(html).toContain("并行拉取");
    expect(html).toContain("串行逐页");
    // Before any page response the total is explicitly unknown — never fabricated.
    expect(html).toContain("不伪造总数");
  });

  it("renders a persisted selection label and claim identity for refresh review", () => {
    const claim: CatalogClaim = {
      catalogId: "service-points",
      version: "sp-cat-v1",
      filter: "city_a",
      optionId: "SP-A-002",
      label: "街道便民服务中心",
      status: "confirmed",
    };
    const html = render({ value: "SP-A-002", claim, parentValue: "city_a" });
    expect(html).toContain("SP-A-002");
    expect(html).toContain("街道便民服务中心");
  });
});
