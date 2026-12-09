import { act, createEvent, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { STONE_RESONATOR_PATH } from "../../dev/sample-data";
import type { OpeningTab } from "../store/opening-tab";
import type { WorkspaceStore } from "../store/workspace-store";
import { flush, setup, TestViewport } from "../test-helpers";
import { Workspace } from "./Workspace";

function renderWorkspace() {
  const context = setup();
  render(
    <Workspace
      store={context.store}
      createViewport={() => new TestViewport()}
      samples={[{ name: "StoneResonator.fbx", path: STONE_RESONATOR_PATH }]}
    />,
  );
  return context;
}

function beginOpening(store: WorkspaceStore): OpeningTab {
  let opening: OpeningTab | null = null;
  act(() => {
    opening = store.beginOpening(STONE_RESONATOR_PATH);
  });
  if (!opening) throw new Error("No opening tab.");
  return opening;
}

describe("OpeningView", () => {
  it("shows the window with the download's progress until the asset's tab takes its place", async () => {
    const { client, store } = renderWorkspace();
    const opening = beginOpening(store);

    expect(screen.getByRole("tab", { name: "StoneResonator.fbx" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("region", { name: "Open an asset" })).toBeNull();
    expect(screen.getByText("Loading model")).toBeTruthy();
    act(() => opening.setProgress(0.25));
    const bar = screen.getByRole("progressbar", { name: "Downloading" });
    expect(bar.getAttribute("aria-valuenow")).toBe("25");

    await act(async () => {
      await client.execute("asset.open", { path: STONE_RESONATOR_PATH });
      await flush(10);
    });
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Copy prompt/ })).toBeTruthy();
  });

  it("opens files dropped on it, as the empty state does", () => {
    const context = setup();
    const dropped: File[][] = [];
    render(
      <Workspace
        store={context.store}
        createViewport={() => new TestViewport()}
        onDropFiles={(files) => dropped.push(files)}
      />,
    );
    beginOpening(context.store);
    const file = new File(["fbx"], "Crate.fbx");

    const event = createEvent.drop(screen.getByRole("tabpanel"), { dataTransfer: { files: [file], types: ["Files"] } });
    fireEvent(screen.getByRole("tabpanel"), event);

    expect(event.defaultPrevented).toBe(true);
    expect(dropped).toEqual([[file]]);
  });

  it("closes with its tab's close button, and shows the samples again", async () => {
    const { store } = renderWorkspace();
    const opening = beginOpening(store);

    await userEvent.setup().click(screen.getByRole("button", { name: "Close tab" }));

    expect(opening.cancelled).toBe(true);
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByRole("region", { name: "Open an asset" })).toBeTruthy();
  });
});
