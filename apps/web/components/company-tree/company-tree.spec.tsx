// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { useReportingContextStore } from "@/lib/store";
import type { CompanyTreeDTO } from "@/lib/types";
import { MESSAGES } from "@/messages";
import { CompanyTree } from "./company-tree";

vi.mock("@/lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/api")>(),
  api: { getCompanyTree: vi.fn() },
}));

function tree(id: string): CompanyTreeDTO {
  return {
    organisationId: "org",
    chartRootIds: [id],
    people: [],
    nodes: [{ id, kind: "company", nodeType: "company", name: id, parentId: null, active: true, holdsRecords: false, actions: [] }],
  };
}

it("accepts only the new membership's tree when the old read finishes last in the same mounted host", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const store = useReportingContextStore.getState();
  const accepted = vi.fn();
  let finishOldRead!: (result: CompanyTreeDTO) => void;
  const oldRead = new Promise<CompanyTreeDTO>(resolve => { finishOldRead = resolve; });
  const requested: string[] = [];
  const gas = tree("Gas");
  vi.mocked(api.getCompanyTree).mockImplementation(() => {
    const key = useReportingContextStore.getState().membership!.key!;
    requested.push(key);
    return key === "Energy" ? oldRead : Promise.resolve(gas);
  });
  try {
    store.selectMembership("reader", "Energy", "org");
    await act(async () => root.render(
      <IntlProvider locale="en" messages={MESSAGES.en} timeZone="UTC">
        <CompanyTree onTree={accepted} />
      </IntlProvider>,
    ));
    expect(requested).toEqual(["Energy"]);
    await act(async () => store.selectMembership("reader", "Gas", "org"));
    expect(requested).toEqual(["Energy", "Gas"]);
    expect(host.querySelector("#chart-card-Gas")).not.toBeNull();
    await act(async () => finishOldRead(tree("Energy")));
    expect(accepted.mock.calls).toEqual([[gas]]);
    expect(host.querySelector("#chart-card-Gas")).not.toBeNull();
    expect(host.querySelector("#chart-card-Energy")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    store.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});
