const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const PACKAGE_NAME = "breadcrumbs";
const PACKAGE_PATH = path.join(__dirname, "../..");

describe("breadcrumbs bootstrap activation", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let pack;
  let workspaceElement;

  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.unloadPackage(PACKAGE_NAME);
    }
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    pack = await lumine.packages.startPackage(PACKAGE_PATH);
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded(PACKAGE_NAME)) {
      await lumine.packages.unloadPackage(PACKAGE_NAME);
    }
  });

  it("activates its lightweight controller before the first editor", () => {
    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.notEqual(pack.mainModule, null);
    assert.equal(pack.mainActivated, true);
  });

  it("runs the workspace command immediately", async () => {
    await lumine.commands.dispatch(workspaceElement, "breadcrumbs:toggle");

    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.equal(pack.mainActivated, true);
  });

  it("initializes its controller for the first pane item, including custom items", async () => {
    const pane = lumine.workspace.getActivePane();
    const nonTextItem = document.createElement("div");
    nonTextItem.canCopy = () => false;
    nonTextItem.getPath = () => path.join(PACKAGE_PATH, "package.json");
    pane.addItem(nonTextItem);

    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.notEqual(pack.mainModule, null);
    assert.notEqual(pack.mainModule.controller, null);

    const editor = await lumine.workspace.open(null, { autoIndent: false });

    assert.equal(lumine.packages.getPackageLifecycleState(PACKAGE_NAME), "active");
    assert.equal(pack.mainActivated, true);

    await pane.destroyItem(nonTextItem);
    editor.destroy();
  });
});
