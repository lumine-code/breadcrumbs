const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  os = require("node:os"),
  path = require("node:path");
const { Emitter, Disposable, Point, Range } = require("lumine");

describe("Breadcrumbs runtime ownership", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, directory, hub, consumers, providers, cleanups;
  beforeEach(async (t) => {
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    globalThis.attachToDOM(lumine.workspace.getElement());
    consumers = [];
    providers = [];
    cleanups = [];
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "breadcrumbs-owned-"));
    await fs.writeFile(path.join(directory, "document.txt"), "owned\n");
    lumine.project.setPaths([directory]);
    main = (await lumine.packages.activatePackage("breadcrumbs")).mainModule;
    editor = await lumine.workspace.open(path.join(directory, "document.txt"));
    main.ensureController();
    hub = new lumine.packages.serviceHub.constructor();
  });
  afterEach(async () => {
    cleanups.forEach((cleanup) => cleanup());
    consumers.forEach((consumer) => consumer.dispose());
    providers.forEach((provider) => provider.dispose());
    await lumine.packages.deactivatePackage("breadcrumbs");
    for (const item of lumine.workspace.getTextEditors()) item.destroy();
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    const target = path.resolve(directory);
    if (
      path.dirname(target) !== path.resolve(os.tmpdir()) ||
      !path.basename(target).startsWith("breadcrumbs-owned-")
    ) {
      throw new Error("Unsafe breadcrumb fixture cleanup");
    }
    await fs.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const view = () => main.controller.views.get(lumine.workspace.paneForItem(editor));
  function consume(name, version, method) {
    consumers.push(hub.consume(name, version, (value, delivery) => main[method](value, delivery)));
  }
  function provide(name, version, value) {
    const provider = hub.provide(name, version, value);
    providers.push(provider);
    return provider;
  }
  function registry(
    tree = [
      {
        name: "Owned symbol",
        providerName: "Owned provider",
        providerId: "owned-source",
        position: new Point(0, 0),
        range: new Range([0, 0], [1, 0]),
        children: [],
      },
    ],
  ) {
    const emitter = new Emitter();
    cleanups.push(() => emitter.dispose());
    return {
      peekFileSymbolTree: () => tree,
      getFileSymbolTree: async () => tree,
      onDidInvalidateFileSymbols: (callback) => emitter.on("invalidate", callback),
    };
  }

  it("keeps shared symbol registry ownership until the final actual Hub edge ends", async () => {
    consume("symbol.registry", "^1.1.0", "consumeSymbolRegistry");
    const value = registry();
    const first = provide("symbol.registry", "1.1.0", value),
      second = provide("symbol.registry", "1.1.0", value);
    await view().refreshSymbols();
    first.dispose();
    assert.equal(main.registry, value);
    assert.equal(view().registry, value);
    assert.ok(
      view().element.querySelector(".breadcrumbs-symbol").textContent.includes("Owned symbol"),
    );
    second.dispose();
    assert.notEqual(main.registry, value);
  });

  it("retargets a local symbol request when the cursor moves", async (t) => {
    consume("symbol.registry", "^1.1.0", "consumeSymbolRegistry");
    const value = registry(null);
    const pending = [];
    value.getFileSymbolPath = (_editor, position, { signal }) =>
      new Promise((resolve) => pending.push({ position, signal, resolve }));
    t.mock.method(value, "getFileSymbolTree");
    provide("symbol.registry", "1.2.0", value);
    const initial = view().refreshSymbols();
    assert.equal(pending.length, 1);
    editor.setCursorBufferPosition([0, 4]);
    const latest = view().refreshSymbols();
    assert.equal(pending[0].signal.aborted, true);
    assert.equal(pending[1].position.isEqual([0, 4]), true);
    pending[1].resolve({ path: [{ name: "Current", position: new Point(0, 4) }] });
    await latest;
    pending[0].resolve({ path: [{ name: "Obsolete", position: new Point(0, 0) }] });
    await initial;
    assert.equal(value.getFileSymbolTree.mock.callCount(), 0);
    assert.equal(view().element.querySelector(".breadcrumbs-symbol").textContent, "Current");
  });

  it("keeps a shared tree selector and its real clickable file crumb", async (t) => {
    consume("tree-view.selection", "^1.0.0", "consumeTreeViewSelection");
    const value = { revealPath: t.mock.fn(async () => {}) };
    const first = provide("tree-view.selection", "1.0.0", value),
      second = provide("tree-view.selection", "1.0.0", value);
    first.dispose();
    assert.equal(main.treeView, value);
    const crumb = view().element.querySelector(".breadcrumbs-path");
    assert.equal(crumb.tagName, "BUTTON");
    crumb.click();
    await Promise.resolve();
    assert.deepEqual(globalThis.callArgs(value.revealPath), [
      [
        path.join(directory, "document.txt"),
        {
          show: true,
        },
      ],
    ]);
    second.dispose();
  });

  it("routes an existing crumb to the live provider during withdrawal without replacing its button", async (t) => {
    const first = { revealPath: t.mock.fn() };
    const last = { revealPath: t.mock.fn() };
    consumers.push(
      hub.consume("tree-view.selection", "^1", (service) => ({
        dispose() {
          if (service === last) view().element.querySelector(".breadcrumbs-path").click();
        },
      })),
    );
    consume("tree-view.selection", "^1", "consumeTreeViewSelection");
    provide("tree-view.selection", "1.0.0", first);
    const button = view().element.querySelector(".breadcrumbs-path");
    const newest = provide("tree-view.selection", "1.0.0", last);
    assert.equal(view().element.querySelector(".breadcrumbs-path"), button);
    button.click();
    newest.dispose();
    await Promise.resolve();
    assert.equal(view().element.querySelector(".breadcrumbs-path"), button);
    assert.equal(first.revealPath.mock.callCount(), 1);
    assert.equal(last.revealPath.mock.callCount(), 1);
    assert.equal(first.revealPath.mock.calls[0].arguments[0], path.join(directory, "document.txt"));
  });

  it("does not add a pane view from a copied retired controller callback", () => {
    main.controller.destroy();
    main.controller = null;
    const center = lumine.workspace.getCenter();
    let armed = false;
    const earlier = center.observePanes(() => {
      if (armed) main.deactivate();
    });
    cleanups.push(() => earlier.dispose());
    const controller = main.ensureController();
    armed = true;
    const pane = lumine.workspace.getActivePane().splitRight();
    assert.equal(controller.views.has(pane), false);
    cleanups.push(() => controller.destroy());
  });

  it("does not reattach a destroyed view from copied pane active-item callbacks", () => {
    const pane = lumine.workspace.paneForItem(editor);
    const old = main.controller.views.get(pane);
    old.destroy();
    main.controller.views.delete(pane);
    const earlier = pane.onDidChangeActiveItem(() => main.deactivate());
    cleanups.push(() => earlier.dispose());
    main.controller.addPane(pane);
    const current = main.controller.views.get(pane);
    const item = {
      canCopy: () => false,
      element: document.createElement("div"),
      getTitle: () => "Owned surface",
      getPath: () => path.join(directory, "document.txt"),
    };
    let error;
    try {
      pane.activateItem(item);
    } catch (value) {
      error = value;
    }
    assert.equal(error, undefined);
    assert.equal(current.element.isConnected, false);
    cleanups.push(() => pane.destroyItem(item));
  });

  it("retires a lazy controller created while an actual icon allocation disables the package", async (t) => {
    await lumine.packages.deactivatePackage("breadcrumbs");
    main = (await lumine.packages.activatePackage("breadcrumbs")).mainModule;
    main.controller?.destroy();
    main.controller = null;
    const apply = lumine.icons.applyTo.bind(lumine.icons);
    let first = true;
    t.mock.method(lumine.icons, "applyTo", (...args) => {
      const resource = apply(...args);
      if (first) {
        first = false;
        main.deactivate();
      }
      return resource;
    });
    const controller = main.ensureController();
    cleanups.push(() => controller?.destroy());
    assert.equal(main.controller, null);
    assert.equal(lumine.workspace.getElement().querySelectorAll(".breadcrumbs").length, 0);
  });

  it("disposes the request-owned buffer listener when its symbol source is retired", (t) => {
    const current = view();
    const held = new Promise(() => {});
    const value = registry(null);
    value.getFileSymbolTree = () => held;
    const subscribe = editor.getBuffer().onDidChangeText.bind(editor.getBuffer());
    const disposals = [];
    t.mock.method(editor.getBuffer(), "onDidChangeText", (...args) => {
      const subscription = subscribe(...args);
      const dispose = t.mock.fn(() => subscription.dispose());
      disposals.push(dispose);
      cleanups.push(() => subscription.dispose());
      return new Disposable(dispose);
    });
    current.setRegistry(value);
    assert.equal(disposals.length, 1);
    current.destroy();
    assert.equal(disposals[0].mock.callCount(), 1);
  });

  it("renders the innermost crumb from a valid deeply nested symbol tree", async () => {
    lumine.config.set("breadcrumbs.symbolPath", "last");
    editor.setText("x".repeat(12002));
    editor.setCursorBufferPosition([0, 6000]);
    const node = (name, depth) => ({
      name,
      providerName: "Owned provider",
      providerId: "owned-source",
      position: new Point(0, depth),
      range: new Range([0, depth], [0, 12001 - depth]),
      children: [],
    });
    const tree = [node("Root", 0)];
    let parent = tree[0];
    for (let index = 0; index < 6000; index++) {
      const child = node(`Nested ${index}`, index + 1);
      parent.children.push(child);
      parent = child;
    }
    const current = view();
    current.setRegistry(registry(tree));
    await current.refreshSymbols();
    assert.ok(
      current.element.querySelector(".breadcrumbs-symbol").textContent.includes("Nested 5999"),
    );
  });

  it("follows the newest surviving A-B-A registry and tree selector edges", async (t) => {
    consume("symbol.registry", "^1.1.0", "consumeSymbolRegistry");
    consume("tree-view.selection", "^1.0.0", "consumeTreeViewSelection");
    const symbolA = registry(),
      symbolB = registry([]);
    const treeA = { revealPath: t.mock.fn() };
    const treeB = { revealPath: t.mock.fn() };
    const first = [
      provide("symbol.registry", "1.1.0", symbolA),
      provide("tree-view.selection", "1.0.0", treeA),
    ];
    const middle = [
      provide("symbol.registry", "1.1.0", symbolB),
      provide("tree-view.selection", "1.0.0", treeB),
    ];
    const last = [
      provide("symbol.registry", "1.1.0", symbolA),
      provide("tree-view.selection", "1.0.0", treeA),
    ];
    await view().refreshSymbols();
    assert.equal(main.registry, symbolA);
    assert.equal(main.treeView, treeA);
    last.forEach((edge) => edge.dispose());
    assert.equal(main.registry, symbolB);
    assert.equal(main.treeView, treeB);
    middle.forEach((edge) => edge.dispose());
    assert.equal(main.registry, symbolA);
    assert.equal(main.treeView, treeA);
    first.forEach((edge) => edge.dispose());
    assert.equal(main.registry, null);
    assert.equal(main.treeView, null);
  });

  it("does not let an old service lease withdraw a newly activated identical payload", async () => {
    const value = registry();
    const oldLease = main.consumeSymbolRegistry(value);
    cleanups.push(() => oldLease.dispose());
    await lumine.packages.deactivatePackage("breadcrumbs");
    main = (await lumine.packages.activatePackage("breadcrumbs")).mainModule;
    const currentLease = main.consumeSymbolRegistry(value);
    cleanups.push(() => currentLease.dispose());
    await main.ensureController().views.get(lumine.workspace.paneForItem(editor)).refreshSymbols();
    oldLease.dispose();
    assert.equal(main.registry, value);
    assert.ok(
      view().element.querySelector(".breadcrumbs-symbol").textContent.includes("Owned symbol"),
    );
  });

  it("keeps a replacement symbol request when an obsolete request settles", async () => {
    let complete;
    const first = registry(null);
    first.getFileSymbolTree = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    const current = view();
    current.setRegistry(first);
    const pending = current.refreshSymbols();
    const second = registry();
    current.setRegistry(second);
    await current.refreshSymbols();
    complete([{ name: "Obsolete", position: new Point(0, 0), children: [] }]);
    await pending;
    assert.equal(current.registry, second);
    assert.ok(
      current.element.querySelector(".breadcrumbs-symbol").textContent.includes("Owned symbol"),
    );
    assert.equal(current.symbolRefresh, null);
  });

  it("silences an obsolete symbol error without logging or reviving a destroyed view", async (t) => {
    let reject;
    const value = registry(null);
    value.getFileSymbolTree = () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      });
    const current = view();
    current.setRegistry(value);
    const pending = current.refreshSymbols();
    current.destroy();
    t.mock.method(console, "error", () => {});
    reject(new Error("Owned late error"));
    await pending;
    assert.equal(console.error.mock.callCount(), 0);
    assert.equal(current.element.isConnected, false);
  });
});
