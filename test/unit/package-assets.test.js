const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "../..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");

describe("breadcrumbs package assets", () => {
  it("keeps its canonical description and metadata in sync", () => {
    const pkg = JSON.parse(read("package.json"));
    const readme = read("README.md").split(/\r?\n/);
    assert.equal(pkg.name, "breadcrumbs");
    assert.equal(pkg.description, "Show file and symbol paths above each pane item.");
    assert.equal(readme[0], "# breadcrumbs");
    assert.equal(readme[2], pkg.description);
    assert.deepEqual(pkg.keywords, ["navigation", "symbols", "path", "hierarchy", "folders"]);
  });

  it("resolves visibility settings per grammar", () => {
    const config = JSON.parse(read("package.json")).configSchema;
    assert.equal(config.enabled.scopeResolution, "grammar");
    assert.equal(config.filePath.scopeResolution, "grammar");
    assert.equal(config.symbolPath.scopeResolution, "grammar");
  });

  it("consumes the shared symbol tree and tree-view reveal services", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(
      pkg.consumedServices["symbol.registry"].versions["^1.1.0"],
      "consumeSymbolRegistry",
    );
    assert.equal(
      pkg.consumedServices["tree-view.selection"].versions["^1.0.0"],
      "consumeTreeViewSelection",
    );
  });

  it("hides a redundant single project root by default", () => {
    const config = JSON.parse(read("package.json")).configSchema.hideSingleProjectRoot;
    assert.equal(config.type, "boolean");
    assert.equal(config.default, true);
  });

  it("defines pathless-item visibility defaults", () => {
    const config = JSON.parse(read("package.json")).configSchema;
    assert.deepEqual(config.onlyWithPath, {
      title: "Only With Path",
      description:
        "Show breadcrumbs only for items with a file path, except unsaved text editors allowed by Show Unsaved Editors.",
      type: "boolean",
      default: true,
    });
    assert.deepEqual(config.showUnsavedEditors, {
      title: "Show Unsaved Editors",
      description: "Show breadcrumbs for unsaved text editors that do not have a file path.",
      type: "boolean",
      default: true,
    });
  });

  it("ships one menu file, one stylesheet, and no keymap", () => {
    const menu = JSON.parse(read("menus/main.json"));
    const view = menu.menu.find((item) => item.label === "View");
    const editor = view.submenu.find((item) => item.label === "Editor");
    assert.deepEqual(editor.submenu, [
      { label: "Breadcrumbs", command: "breadcrumbs:toggle", group: "structure", order: 10 },
    ]);
    const packages = menu.menu.find((item) => item.label === "Packages");
    const breadcrumbs = packages.submenu.find((item) => item.label === "Breadcrumbs");
    assert.deepEqual(breadcrumbs.submenu, [{ label: "Toggle", command: "breadcrumbs:toggle" }]);
    assert.equal(fs.existsSync(path.join(root, "styles", "main.css")), true);
    assert.equal(fs.existsSync(path.join(root, "keymaps")), false);
    assert.ok(
      read("styles/main.css").includes("background-color: var(--tab-background-color-active)"),
    );
    assert.ok(read("styles/main.css").includes("align-items: center"));
    assert.ok(!read("styles/main.css").includes("background: var(--background-color-highlight)"));
    assert.ok(read("styles/main.css").includes("cursor: default"));
    assert.ok(!read("styles/main.css").includes("cursor: pointer"));
  });
});
