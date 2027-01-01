const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { Emitter, Icon, Point, Range } = require("lumine");
const PathSegments = require("../../lib/path-segments");

let paneItemId = 0;

function makePaneItem(options = {}) {
  const emitter = new Emitter();
  const item = document.createElement("div");
  item.canCopy = () => false;
  const uri = `breadcrumbs-spec://${++paneItemId}`;
  let title = options.title ?? "Pane Item";
  let filePath = options.filePath;
  let iconName = options.iconName;
  let grammar = options.grammar;

  item.getTitle = () => title;
  item.getURI = () => uri;
  item.onDidChangeTitle = (callback) => emitter.on("title", callback);
  item.setTitle = (value) => {
    title = value;
    emitter.emit("title", value);
  };

  if (Object.hasOwn(options, "filePath")) {
    item.getPath = () => filePath;
    item.onDidChangePath = (callback) => emitter.on("path", callback);
    item.setPath = (value) => {
      filePath = value;
      emitter.emit("path", value);
    };
  }
  if (Object.hasOwn(options, "iconName")) {
    item.getIconName = () => iconName;
    item.onDidChangeIcon = (callback) => emitter.on("icon", callback);
    item.setIconName = (value) => {
      iconName = value;
      emitter.emit("icon", value);
    };
  }
  if (Object.hasOwn(options, "grammar")) {
    item.getGrammar = () => grammar;
    item.onDidChangeGrammar = (callback) => emitter.on("grammar", callback);
    item.setGrammar = (value) => {
      grammar = value;
      emitter.emit("grammar", value);
    };
  }
  return item;
}

function makeRegistry() {
  const emitter = new Emitter();
  return {
    tree: [
      {
        name: "Outer",
        tag: "class",
        position: new Point(0, 0),
        range: new Range([0, 0], [8, 0]),
        children: [
          {
            name: "inner",
            position: new Point(2, 2),
            range: new Range([2, 0], [5, 0]),
            children: [],
          },
        ],
      },
    ],
    peekFileSymbolTree() {
      return this.tree;
    },
    async getFileSymbolTree() {
      return this.tree;
    },
    onDidInvalidateFileSymbols(callback) {
      return emitter.on("invalidate", callback);
    },
    invalidate(editor = null) {
      emitter.emit("invalidate", { editor, provider: null });
    },
  };
}

describe("breadcrumbs", () => {
  let timers;
  beforeEach((t) => {
    timers = t.mock.timers;
  });

  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let pack,
    main,
    editor,
    pane,
    view,
    registryDisposable,
    treeDisposable,
    iconRegistration,
    projectPaths,
    defaultFile,
    tempRoot,
    paneItems;

  function createSourceDirectory() {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadcrumbs-"));
    const source = path.join(tempRoot, "src");
    fs.mkdirSync(source);
    return source;
  }

  function selectNestedSymbol() {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    return registry;
  }

  async function renderNestedSymbols() {
    const registry = selectNestedSymbol();
    await view.symbolRefresh.promise;
    return registry;
  }

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    paneItems = [];
    projectPaths = lumine.project.getPaths();
    lumine.config.set("breadcrumbs.enabled", true);
    lumine.config.set("breadcrumbs.onlyWithPath", true);
    lumine.config.set("breadcrumbs.showUnsavedEditors", true);
    lumine.config.set("breadcrumbs.filePath", "on");
    lumine.config.set("breadcrumbs.symbolPath", "on");
    lumine.config.set("breadcrumbs.icons", true);
    lumine.config.set("breadcrumbs.hideSingleProjectRoot", true);
    lumine.config.set("editor.scrollZone", [0, 50]);
    pack = await lumine.packages.activatePackage("breadcrumbs");
    main = pack.mainModule;
    defaultFile = path.resolve(__dirname, "../..", "package.json");
    lumine.project.setPaths([path.dirname(defaultFile)]);
    editor = await lumine.workspace.open(defaultFile);
    editor.setText(Array(10).fill("// line").join("\n"));
    pane = lumine.workspace.getCenter().getActivePane();
    view = main.controller.views.get(pane);
  });

  afterEach(async () => {
    registryDisposable?.dispose();
    treeDisposable?.dispose();
    iconRegistration?.dispose();
    for (const item of paneItems) {
      const owner = lumine.workspace.paneForItem?.(item);
      if (owner) await owner.destroyItem(item);
    }
    lumine.project.setPaths(projectPaths);
    editor?.destroy();
    await lumine.packages.deactivatePackage("breadcrumbs");
    await lumine.fileWatchClient.settlePendingTeardown();
    if (tempRoot) {
      // Let repository discovery and file-watch teardown finish between
      // retries; a synchronous retry loop can keep Windows handles alive.
      await fs.promises.rm(tempRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
      tempRoot = null;
    }
  });

  it("places one bar before the item views in every center pane", () => {
    const paneElement = pane.getElement();
    assert.equal(
      view.element.nextElementSibling,
      paneElement.querySelector(":scope > .item-views"),
    );

    const secondEditor = lumine.workspace.buildTextEditor();
    const secondPane = pane.splitRight({ items: [secondEditor] });
    assert.equal(main.controller.views.has(secondPane), true);
    assert.notEqual(secondPane.getElement().querySelector(":scope > .breadcrumbs"), null);
  });

  it("does not attach a bar to an empty pane", () => {
    const emptyPane = pane.splitRight();
    assert.equal(main.controller.views.has(emptyPane), true);
    assert.equal(emptyPane.getElement().querySelector(":scope > .breadcrumbs"), null);
  });

  it("moves an outstanding scroll back to the main window with its pane", async (t) => {
    const workspace = lumine.workspace;
    const extra = await workspace.detachPane(pane);
    try {
      view.scrollFrame.cancel();
      const callbacks = [];
      t.mock.method(extra.getDOMWindow(), "requestAnimationFrame", (callback) =>
        callbacks.push(callback),
      );
      const cancel = t.mock.method(extra.getDOMWindow(), "cancelAnimationFrame", () => {});
      const schedule = t.mock.method(view.scrollFrame, "schedule");
      view.scheduleScrollToEnd();
      view.scheduleScrollToEnd();
      assert.equal(callbacks.length, 1);
      await workspace.attachWindow(extra);
      globalThis.assertCalledWith(cancel, 1);
      assert.equal(
        schedule.mock.calls.at(-1).arguments[0],
        workspace.getMainWindow().getDOMWindow(),
      );

      const width = t.mock.getter(view.viewport, "scrollWidth");
      callbacks[0](1);
      assert.equal(width.mock.callCount(), 0);
    } finally {
      await workspace.discardEditorWindows();
    }
  });

  it("measures a changed path after layout and follows the newest right edge", async (t) => {
    view.scrollFrame.cancel();
    const bar = view.viewport;
    view.element.style.width = "136px";
    view.content.style.width = "800px";
    const width = t.mock.getter(bar, "scrollWidth");
    let next;
    const schedule = t.mock.method(view.scrollFrame, "schedule", (_owner, callback) => {
      next = callback;
    });
    view.scheduleScrollToEnd();
    next();
    assert.equal(width.mock.callCount(), 0);
    view.content.style.width = "1200px";
    // A later cursor callback in the same frame can publish another label.
    // The pending observation must still read that final width this frame.
    view.scheduleScrollToEnd();
    assert.equal(schedule.mock.callCount(), 1);
    await waitForFrames(() => bar.scrollLeft > 0, {
      description: "the changed breadcrumb path to follow its last segment",
    });
    assert.ok(bar.scrollWidth >= 1200);
    assert.ok(Math.abs(bar.scrollLeft + bar.clientWidth - bar.scrollWidth) < 1);

    // Replacing a label by one of the same width must still follow the end.
    bar.scrollLeft = 0;
    view.scheduleScrollToEnd();
    next();
    await waitForFrames(() => bar.scrollLeft > 0);
    assert.ok(Math.abs(bar.scrollLeft + bar.clientWidth - bar.scrollWidth) < 1);
    bar.scrollLeft = 0;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    assert.equal(bar.scrollLeft, 0);
  });

  it("retires the width read if the bar is hidden before layout", async (t) => {
    view.scrollFrame.cancel();
    const bar = view.element;
    let next;
    t.mock.method(view.scrollFrame, "schedule", (_owner, callback) => {
      next = callback;
    });
    const read = t.mock.getter(view.viewport, "scrollWidth");
    view.scheduleScrollToEnd();
    next();
    lumine.config.set("breadcrumbs.enabled", false);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(bar.hidden, true);
  });

  it("keeps long symbol labels reachable as the path overflows and shrinks", async () => {
    const bar = view.viewport;
    view.element.style.width = "190px";
    const registry = makeRegistry();
    const nested = registry.tree[0].children[0];
    nested.name = "inner".repeat(24);
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => bar.scrollLeft > 0 && view.symbolContent.children.length > 0, {
      description: "the first long path to scroll into view",
    });
    const last = view.symbolContent.lastElementChild;
    const checkEnd = () => {
      assert.equal(bar.clientWidth, 190);
      assert.equal(view.element.scrollWidth, bar.clientWidth, "one scrollport inside the pane");
      assert.equal(view.element.scrollLeft, 0);
      assert.equal(view.content.clientWidth, bar.scrollWidth);
      assert.ok(last.offsetWidth > bar.clientWidth, "the long name keeps its natural width");
      const gap = bar.getBoundingClientRect().right - last.getBoundingClientRect().right;
      assert.ok(Math.abs(gap - 6) < 1, `trailing inset was ${gap}px`);
    };
    checkEnd();
    const previous = bar.scrollWidth;
    registry.tree = [
      { ...registry.tree[0], children: [{ ...nested, name: nested.name.repeat(2) }] },
    ];
    await view.invalidateSymbols();
    await waitForFrames(() => bar.scrollLeft + bar.clientWidth > previous, {
      description: "the replacement label to extend the scrollable range",
    });
    checkEnd();
    view.element.style.width = "640px";
    editor.setCursorBufferPosition([1, 0], { autoscroll: false });
    await waitForFrames(() => bar.scrollLeft === 0, {
      description: "the shorter path to fit again",
    });
    assert.equal(bar.scrollWidth, bar.clientWidth);
    assert.equal(view.content.clientWidth, bar.clientWidth);
  });

  async function overflowNestedPath(name) {
    view.element.style.width = "380px";
    const registry = makeRegistry();
    registry.tree[0].name = "Outer".repeat(20);
    registry.tree[0].children[0].name = name;
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(
      () => view.viewport.scrollLeft > 0 && !view.scrollFrame.pending && !view.scrollMeasurement,
      {
        description: "the overflowing nested symbol to reach the trailing edge",
      },
    );
    const width = view.viewport.clientWidth;
    assert.ok(width > 0 && view.viewport.scrollWidth > width);
    return view.viewport;
  }

  it("keeps the path steady through a scrolling selection and settles at the final symbol", async () => {
    const bar = await overflowNestedPath("i");
    const initial = bar.scrollLeft;
    const parent = view.symbolContent.querySelector("button");
    const left = parent.getBoundingClientRect().left;
    const element = editor.getElement();
    element.emitter.emit("did-start-scroll-animation");
    try {
      for (const row of [1, 4, 1]) {
        editor.selectToBufferPosition([row, 0], { autoscroll: false });
        await Promise.resolve();
        await waitForFrames(() => !view.scrollFrame.pending && !view.scrollMeasurement, {
          description: "the current selection path to be measured",
        });
        assert.equal(view.symbolContent.querySelectorAll("button").length, row === 1 ? 1 : 2);
        assert.ok(Math.abs(bar.scrollLeft - initial) <= 1, "keeps the horizontal position");
        assert.ok(
          Math.abs(parent.getBoundingClientRect().left - left) <= 1,
          "keeps the parent in place",
        );
      }
    } finally {
      element.emitter.emit("did-end-scroll-animation");
    }
    await waitForFrames(() => bar.scrollLeft < initial - 1, {
      description: "the shortened path to settle",
    });
    assert.equal(bar.scrollWidth, view.content.scrollWidth);
    assert.ok(Math.abs(bar.scrollLeft + bar.clientWidth - bar.scrollWidth) <= 1);
  });

  it("prevents oscillation across the overflow threshold and releases the width when switching tabs", async () => {
    const bar = await overflowNestedPath("small");
    const width = bar.scrollWidth;
    view.element.style.width = width - 18 + "px";
    view.scheduleScrollToEnd();
    await waitForFrames(() => bar.scrollLeft > 0 && bar.scrollLeft < 30 && !view.scrollMeasurement);
    const initial = bar.scrollLeft;
    const element = editor.getElement();
    element.emitter.emit("did-start-scroll-animation");
    try {
      editor.selectToBufferPosition([1, 0], { autoscroll: false });
      await Promise.resolve();
      await waitForFrames(() => !view.scrollFrame.pending && !view.scrollMeasurement);
      assert.ok(Math.abs(bar.scrollLeft - initial) <= 1, "keeps the last small overflow");
      const item = makePaneItem({ filePath: path.join(path.dirname(defaultFile), "a.txt") });
      paneItems.push(item);
      pane.addItem(item);
      pane.activateItem(item);
      assert.equal(bar.querySelector(".breadcrumbs-selection-space"), null);
      assert.equal(bar.scrollLeft, 0);
      assert.equal(bar.clientWidth, bar.scrollWidth);
    } finally {
      element.emitter.emit("did-end-scroll-animation");
    }
  });

  it("keeps the current parent readable when leaving a symbol wider than the viewport", async () => {
    const bar = await overflowNestedPath("veryLong".repeat(40));
    const initial = bar.scrollLeft;
    const element = editor.getElement();
    element.emitter.emit("did-start-scroll-animation");
    try {
      editor.selectToBufferPosition([1, 0], { autoscroll: false });
      await Promise.resolve();
      await waitForFrames(() => !view.scrollFrame.pending && !view.scrollMeasurement);
      assert.ok(initial - bar.scrollLeft > bar.clientWidth);
      assert.equal(bar.scrollWidth, view.content.scrollWidth);
      const current = view.symbolContent.querySelector("button");
      assert.ok(
        Math.abs(bar.getBoundingClientRect().right - current.getBoundingClientRect().right - 6) <=
          1,
      );
    } finally {
      element.emitter.emit("did-end-scroll-animation");
    }
  });

  it("drops the previous selection width when the pane moves to another window", async () => {
    const bar = await overflowNestedPath("i");
    const element = editor.getElement();
    const { workspace } = lumine;
    let extra;
    element.emitter.emit("did-start-scroll-animation");
    try {
      editor.selectToBufferPosition([1, 0], { autoscroll: false });
      await Promise.resolve();
      const pad = bar.querySelector(".breadcrumbs-selection-space");
      assert.ok(pad?.isConnected, "temporary width active in the original window");
      extra = await workspace.detachPane(pane);
      assert.ok(!pad.isConnected, "no retained width in the new window");
      assert.ok(
        bar.ownerDocument === extra.getDOMWindow().document,
        "same path moved with its pane",
      );
      await workspace.attachWindow(extra);
      assert.equal(bar.querySelector(".breadcrumbs-selection-space"), null);
      assert.equal(bar.scrollWidth, view.content.scrollWidth);
    } finally {
      element.emitter.emit("did-end-scroll-animation");
      if (extra) await workspace.discardEditorWindows();
    }
  });

  it("publishes the final selection symbol after a scroll step and before paint", async (t) => {
    await renderNestedSymbols();
    const element = editor.getElement();
    const render = t.mock.method(view, "render");
    const labels = () =>
      Array.from(view.symbolContent.querySelectorAll("button"), (item) => item.textContent);
    assert.deepEqual(labels(), ["Outer", "inner"]);
    element.emitter.emit("did-start-scroll-animation");
    try {
      editor.selectToBufferPosition([7, 0], { autoscroll: false });
      editor.selectToBufferPosition([1, 0], { autoscroll: false });
      assert.equal(render.mock.callCount(), 0);
      await Promise.resolve();
      assert.equal(render.mock.callCount(), 1);
      assert.deepEqual(labels(), ["Outer"]);
      editor.selectToBufferPosition([4, 0], { autoscroll: false });
      lumine.config.set("breadcrumbs.symbolPath", "off");
      const calls = render.mock.callCount();
      await Promise.resolve();
      assert.equal(render.mock.callCount(), calls);
      assert.deepEqual(labels(), []);
    } finally {
      element.emitter.emit("did-end-scroll-animation");
    }
    lumine.config.set("breadcrumbs.symbolPath", "on");
    await waitForFrames(() => labels().length === 2);
    editor.selectToBufferPosition([1, 0], { autoscroll: false });
    assert.deepEqual(labels(), ["Outer"]);
  });

  it("resolves an immediate click against the last scroll step and rejects a retired symbol", async () => {
    const registry = makeRegistry();
    registry.tree[0].children.push({
      name: "next",
      position: new Point(6, 1),
      range: new Range([6, 0], [8, 0]),
      children: [],
    });
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.symbolContent.querySelectorAll("button").length === 2);
    const inner = view.symbolContent.querySelectorAll("button")[1];
    const element = editor.getElement();
    element.emitter.emit("did-start-scroll-animation");
    try {
      editor.selectToBufferPosition([7, 0], { autoscroll: false });
      inner.click();
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [6, 1]);
      editor.setCursorBufferPosition([1, 0], { autoscroll: false });
      assert.equal(inner.parentNode, null);
      inner.click();
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [1, 0]);
    } finally {
      element.emitter.emit("did-end-scroll-animation");
    }
  });

  it("detaches the bar after the last pane item is closed", async () => {
    await pane.destroyItem(editor);
    assert.equal(view.item, null);
    assert.equal(view.editor, null);
    assert.equal(pane.getElement().querySelector(":scope > .breadcrumbs"), null);
  });

  it("hides a pathless non-editor by default and honors onlyWithPath", (t) => {
    const item = makePaneItem({ title: "Settings", iconName: "gear" });
    paneItems.push(item);
    pane.addItem(item);
    pane.activateItem(item);

    const registry = makeRegistry();
    t.mock.method(registry, "getFileSymbolTree");
    registryDisposable = main.consumeSymbolRegistry(registry);

    assert.equal(view.item, item);
    assert.equal(view.editor, null);
    assert.equal(view.element.hidden, true);
    assert.equal(view.element.querySelector(".breadcrumbs-path"), null);
    assert.equal(registry.getFileSymbolTree.mock.callCount(), 0);

    lumine.config.set("breadcrumbs.onlyWithPath", false);
    assert.equal(view.element.hidden, false);
    assert.equal(view.element.querySelector(".breadcrumbs-path").textContent, "Settings");
    assert.ok(view.element.querySelector(".breadcrumbs-icon").classList.contains("icon-gear"));

    item.setTitle("Preferences");
    item.setIconName("info");
    assert.equal(view.element.querySelector(".breadcrumbs-path").textContent, "Preferences");
    assert.ok(view.element.querySelector(".breadcrumbs-icon").classList.contains("icon-info"));

    lumine.config.set("breadcrumbs.onlyWithPath", true);
    assert.equal(view.element.hidden, true);
    assert.equal(view.element.querySelector(".breadcrumbs-path"), null);
  });

  it("switches between non-editor pane items and drops stale subscriptions", () => {
    const first = makePaneItem({ title: "First", filePath: path.join(os.tmpdir(), "first.txt") });
    const second = makePaneItem({
      title: "Second",
      filePath: path.join(os.tmpdir(), "second.txt"),
    });
    paneItems.push(first, second);
    pane.addItem(first);
    pane.addItem(second);

    pane.activateItem(first);
    assert.equal(
      view.element.querySelector(".breadcrumbs-path:last-child").textContent,
      "first.txt",
    );
    pane.activateItem(second);
    first.setPath(path.join(os.tmpdir(), "stale.txt"));

    assert.equal(view.item, second);
    assert.equal(
      view.element.querySelector(".breadcrumbs-path:last-child").textContent,
      "second.txt",
    );
  });

  it("keeps the common project path and its icon subscriptions when switching files", (t) => {
    const source = createSourceDirectory();
    lumine.project.setPaths([tempRoot]);
    const first = makePaneItem({ filePath: path.join(source, "lib", "first.js") });
    const second = makePaneItem({ filePath: path.join(source, "lib", "second.js") });
    paneItems.push(first, second);
    pane.activateItem(first);
    const apply = t.mock.method(lumine.icons, "applyTo");
    const paths = () => [...view.fileContent.querySelectorAll(".breadcrumbs-path")];
    const [directory, nested, original] = paths();
    pane.activateItem(second);
    const current = paths();
    assert.deepEqual(
      current.map((node) => node.textContent),
      ["src", "lib", "second.js"],
    );
    assert.equal(current[0], directory);
    assert.equal(current[1], nested);
    assert.notEqual(current[2], original);
    assert.equal(apply.mock.callCount(), 1);
    second.setPath(path.join(source, "other.js"));
    assert.deepEqual(
      paths().map((node) => node.textContent),
      ["src", "other.js"],
    );
    assert.equal(paths()[0], directory);
    assert.equal(view.fileContent.querySelectorAll(".breadcrumbs-separator").length, 1);
    assert.equal(nested.isConnected, false);
  });

  it("follows pathless items gaining or losing a path even in symbol-only mode", () => {
    lumine.config.set("breadcrumbs.filePath", "off");
    const item = makePaneItem({ filePath: null });
    paneItems.push(item);
    pane.activateItem(item);
    assert.equal(view.element.hidden, true);
    item.setPath(defaultFile);
    assert.equal(view.element.hidden, false);
    item.setPath(null);
    assert.equal(view.element.hidden, true);
  });

  it("shows a non-editor item when it gains a path and hides it when the path is removed", () => {
    const item = makePaneItem({ title: "Preview", filePath: null });
    paneItems.push(item);
    pane.addItem(item);
    pane.activateItem(item);

    assert.equal(view.element.hidden, true);

    item.setPath(path.join(os.tmpdir(), "preview.md"));
    assert.equal(view.element.hidden, false);
    assert.equal(
      view.element.querySelector(".breadcrumbs-path:last-child").textContent,
      "preview.md",
    );

    item.setPath(null);
    assert.equal(view.element.hidden, true);
    assert.equal(view.element.querySelector(".breadcrumbs-path"), null);
  });

  it("shows and reveals the path of a file-backed non-editor item", (t) => {
    const source = createSourceDirectory();
    lumine.project.setPaths([tempRoot]);
    const item = makePaneItem({
      title: "sample.md Preview",
      filePath: path.join(source, "sample.md"),
      iconName: "markdown",
    });
    paneItems.push(item);
    pane.addItem(item);
    pane.activateItem(item);

    const treeView = {
      revealPath: t.mock.fn(async () => {}),
    };
    treeDisposable = main.consumeTreeViewSelection(treeView);

    const paths = view.element.querySelectorAll("button.breadcrumbs-path");
    assert.deepEqual(
      Array.from(paths, (element) => element.textContent),
      ["src", "sample.md"],
    );
    paths[0].click();
    globalThis.assertCalledWith(treeView.revealPath, source, { show: true });

    item.setPath(path.join(source, "renamed.md"));
    assert.equal(view.element.querySelectorAll(".breadcrumbs-path")[1].textContent, "renamed.md");
  });

  it("keeps an empty bar for an active item with every crumb disabled", () => {
    lumine.config.set("breadcrumbs.filePath", "off");
    lumine.config.set("breadcrumbs.symbolPath", "off");

    assert.equal(view.element.parentElement, pane.getElement());
    assert.equal(view.element.hidden, false);
    assert.equal(view.element.querySelectorAll(".breadcrumbs-crumb").length, 0);
  });

  it("shows the containing symbol path and jumps to a clicked symbol", async () => {
    selectNestedSymbol();

    await waitForFrames(() => view.element.querySelectorAll(".breadcrumbs-symbol").length === 2, {
      description: "the nested symbol path to render",
    });
    const symbols = view.element.querySelectorAll(".breadcrumbs-symbol");
    assert.deepEqual(
      Array.from(symbols, (element) => element.textContent),
      ["Outer", "inner"],
    );
    assert.ok(symbols[0].querySelector(".breadcrumbs-icon").classList.contains("icon-puzzle"));
    assert.ok(symbols[1].querySelector(".breadcrumbs-icon").classList.contains("icon-code"));
    assert.equal(view.element.querySelector("[title], [data-original-title]"), null);
    assert.deepEqual(lumine.tooltips.findTooltips(symbols[0]), []);

    lumine.config.set("editor.scrollZone", [25]);
    const scrollRequests = [];
    const subscription = editor.onDidRequestAutoscroll((request) => scrollRequests.push(request));
    symbols[0].click();
    subscription.dispose();
    assert.equal(editor.getCursorBufferPosition().isEqual([0, 0]), true);
    assert.equal(scrollRequests.length, 1);
    assert.deepEqual(scrollRequests[0].options.mode, [25, 25]);
    assert.equal(lumine.views.getView(editor).contains(document.activeElement), true);
  });

  it("tracks the preview head using the cached symbol tree and restores the path", async () => {
    registryDisposable = main.consumeSymbolRegistry(makeRegistry());
    editor.setCursorBufferPosition([3, 0]);
    const symbols = () =>
      Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"), (item) => item.textContent);
    await waitForFrames(() => symbols().length === 2);
    const session = editor.beginColumnSelection([3, 0]);
    session.update([0, 0]);
    assert.deepEqual(symbols(), ["Outer"]);
    assert.equal(editor.getCursorCount(), 1);
    session.cancel();
    assert.deepEqual(symbols(), ["Outer", "inner"]);
  });

  it("retains the symbol icon and retargets the label and click during selection", async (t) => {
    const registry = makeRegistry();
    registry.tree[0].children.push({
      name: "next",
      position: new Point(6, 1),
      range: new Range([6, 0], [8, 0]),
      children: [],
    });
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelectorAll(".breadcrumbs-symbol").length === 2);
    const button = view.element.querySelectorAll(".breadcrumbs-symbol")[1];
    const icon = button.querySelector(".breadcrumbs-icon");
    const label = button.querySelector(".breadcrumbs-label").firstChild;
    const apply = t.mock.method(lumine.icons, "applyTo");
    editor.selectToBufferPosition([7, 0]);
    assert.equal(view.element.querySelectorAll(".breadcrumbs-symbol")[1], button);
    assert.equal(button.querySelector(".breadcrumbs-icon"), icon);
    assert.equal(button.querySelector(".breadcrumbs-label").firstChild, label);
    assert.equal(label.data, "next");
    assert.equal(apply.mock.callCount(), 0);
    button.click();
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [6, 1]);
  });

  it("does no DOM, icon, or scroll work while the active symbol is unchanged", async (t) => {
    registryDisposable = main.consumeSymbolRegistry(makeRegistry());
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelectorAll(".breadcrumbs-symbol").length === 2, {
      description: "the initial symbol path to render",
    });

    const pathCrumb = view.element.querySelector(".breadcrumbs-path");
    const symbolCrumbs = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    symbolCrumbs[1].focus();
    const focusedCrumb = document.activeElement;
    const fileReplacement = t.mock.method(view.fileContent, "replaceChildren");
    const symbolReplacement = t.mock.method(view.symbolContent, "replaceChildren");
    const iconApplication = t.mock.method(lumine.icons, "applyTo");
    const pathCalculation = t.mock.method(PathSegments, "forItem");
    const scrollScheduling = t.mock.method(view, "scheduleScrollToEnd");

    for (let index = 0; index < 1000; index++) {
      editor.setCursorBufferPosition([3 + (index % 2), 0]);
    }

    assert.equal(fileReplacement.mock.callCount(), 0);
    assert.equal(symbolReplacement.mock.callCount(), 0);
    assert.equal(iconApplication.mock.callCount(), 0);
    assert.equal(pathCalculation.mock.callCount(), 0);
    assert.equal(scrollScheduling.mock.callCount(), 0);
    assert.equal(view.element.querySelector(".breadcrumbs-path"), pathCrumb);
    assert.deepEqual(
      Array.from(view.element.querySelectorAll(".breadcrumbs-symbol")),
      symbolCrumbs,
    );
    assert.equal(document.activeElement, focusedCrumb);
  });

  it("keeps a focused parent and its icon while entering and leaving a child scope", async (t) => {
    const registry = await renderNestedSymbols();
    const buttons = () => view.symbolContent.querySelectorAll("button");
    const [parent, child] = buttons();
    const icon = parent.querySelector(".breadcrumbs-icon");
    const apply = t.mock.method(lumine.icons, "applyTo");
    parent.focus();
    assert.ok(document.activeElement === parent, "focus starts on the outer symbol");
    editor.setCursorBufferPosition([1, 0], { autoscroll: false });
    assert.ok(!child.isConnected);
    assert.ok(buttons()[0] === parent, "leaving the inner scope preserves the outer button");
    assert.ok(document.activeElement === parent, "the parent retains keyboard focus");
    assert.equal(apply.mock.callCount(), 0);
    editor.selectToBufferPosition([3, 0], { autoscroll: false });
    assert.equal(buttons().length, 2);
    assert.ok(buttons()[0] === parent && parent.querySelector(".breadcrumbs-icon") === icon);
    assert.ok(document.activeElement === parent);
    assert.equal(apply.mock.callCount(), 1, "subscribe only the new child");
    child.click();
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [3, 0]);

    registry.tree = [
      { ...registry.tree[0], position: new Point(1, 1), name: "Renamed", children: [] },
    ];
    await view.invalidateSymbols();
    assert.ok(buttons()[0] === parent);
    assert.equal(parent.textContent, "Renamed");
    parent.click();
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [1, 1]);
  });

  it("does not fetch or react to cursors while symbols or breadcrumbs are off", async (t) => {
    const registry = makeRegistry();
    t.mock.method(registry, "getFileSymbolTree");
    lumine.config.set("breadcrumbs.symbolPath", "off");
    registryDisposable = main.consumeSymbolRegistry(registry);
    await Promise.resolve();

    const render = t.mock.method(view, "render");
    editor.setCursorBufferPosition([1, 0]);
    editor.setCursorBufferPosition([2, 0]);
    assert.equal(registry.getFileSymbolTree.mock.callCount(), 0);
    assert.equal(render.mock.callCount(), 0);

    lumine.config.set("breadcrumbs.symbolPath", "on");
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "symbols to load after enabling their path",
    });
    assert.equal(registry.getFileSymbolTree.mock.callCount(), 1);

    lumine.config.set("breadcrumbs.enabled", false);
    registry.getFileSymbolTree.mock.resetCalls();
    render.mock.resetCalls();
    editor.setCursorBufferPosition([3, 0]);
    editor.setCursorBufferPosition([4, 0]);
    assert.equal(registry.getFileSymbolTree.mock.callCount(), 0);
    assert.equal(render.mock.callCount(), 0);
  });

  it("skips cursor lookups while an unsaved editor is hidden, then subscribes on save", async (t) => {
    const untitled = await lumine.workspace.open();
    t.after(() => untitled.destroy());
    untitled.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    untitled.setText("text\n".repeat(12));
    lumine.config.set("breadcrumbs.filePath", "off");
    lumine.config.set("breadcrumbs.showUnsavedEditors", false);
    const registry = makeRegistry();
    const query = t.mock.method(registry, "getFileSymbolTree");
    registryDisposable = main.consumeSymbolRegistry(registry);
    const render = t.mock.method(view, "render");
    untitled.setCursorBufferPosition([3, 0]);
    registry.invalidate(untitled);
    await Promise.resolve();
    assert.equal(view.element.hidden, true);
    assert.equal(query.mock.callCount(), 0);
    assert.equal(render.mock.callCount(), 0);
    await untitled.saveAs(path.join(createSourceDirectory(), "saved.txt"));
    await waitForFrames(() => view.symbolContent.textContent.includes("inner"));
    assert.equal(view.element.hidden, false);
    untitled.setCursorBufferPosition([0, 0]);
    assert.equal(view.symbolContent.textContent, "Outer");
  });

  it("queries only the final cursor position in a burst of local path changes", async (t) => {
    const registry = makeRegistry();
    registry.tree = null;
    registry.getFileSymbolPath = t.mock.fn(async (_item, position) => ({
      path: [{ name: `row-${position.row}`, position }],
    }));
    registryDisposable = main.consumeSymbolRegistry(registry);
    await view.symbolRefresh.promise;
    registry.getFileSymbolPath.mock.resetCalls();
    for (let row = 1; row < 9; row++) editor.setCursorBufferPosition([row, 0]);
    await waitForFrames(() => view.symbolContent.textContent === "row-8");
    assert.equal(registry.getFileSymbolPath.mock.callCount(), 1);
    editor.setCursorBufferPosition([1, 0]);
    registryDisposable.dispose();
    await Promise.resolve();
    assert.equal(registry.getFileSymbolPath.mock.callCount(), 1);
    assert.equal(view.symbolContent.textContent, "");
  });

  it("waits for symbol invalidation when edits move the cursor during a pending lookup", async (t) => {
    const registry = makeRegistry();
    registry.tree = null;
    const first = Promise.withResolvers();
    const lookup = t.mock.fn(async (_item, position) => ({
      path: [{ name: position.toString(), position }],
    }));
    lookup.mock.mockImplementationOnce(() => first.promise);
    registry.getFileSymbolPath = lookup;
    registryDisposable = main.consumeSymbolRegistry(registry);
    const pending = view.symbolRefresh.promise;
    const signal = lookup.mock.calls[0].arguments[2].signal;
    for (const letter of "abcdefgh") {
      editor.insertText(letter);
      await Promise.resolve();
    }
    assert.ok(signal.aborted);
    first.resolve({ path: [{ name: "obsolete", position: new Point(0, 0) }] });
    await pending;
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(view.symbolContent.textContent, "");
    registry.invalidate(editor);
    await view.symbolRefresh.promise;
    assert.equal(lookup.mock.callCount(), 2);
    assert.equal(view.symbolContent.textContent, editor.getCursorBufferPosition().toString());
    editor.insertText("x");
    await Promise.resolve();
    assert.equal(lookup.mock.callCount(), 2);
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.symbolContent.textContent === new Point(3, 0).toString());
    assert.equal(lookup.mock.callCount(), 3);
    // A background edit after the cursor must not consume a later manual move.
    editor.getBuffer().insert(editor.getBuffer().getEndPosition(), "x");
    editor.setCursorBufferPosition([5, 0]);
    await waitForFrames(() => view.symbolContent.textContent === new Point(5, 0).toString());
    assert.equal(lookup.mock.callCount(), 4);
  });

  it("uses and live-updates the shared kind icon registry", async () => {
    registryDisposable = main.consumeSymbolRegistry(makeRegistry());
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol .icon-puzzle"), {
      description: "the core class icon to render",
    });

    iconRegistration = lumine.icons.addProvider(
      {
        id: "breadcrumbs-spec",
        handles: ["kind"],
        usesContext: true,
        iconFor(target) {
          return target.context === "breadcrumbs" && target.kind === "class"
            ? Icon.classes(["icon-flame"])
            : null;
        },
      },
      { priority: 100 },
    );
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol .icon-flame"), {
      description: "the package-supplied class icon to repaint",
    });

    iconRegistration.dispose();
    iconRegistration = null;
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol .icon-puzzle"), {
      description: "the core class icon to return",
    });
  });

  it("routes an explicit symbol icon through the shared name registry", async () => {
    const registry = makeRegistry();
    registry.tree[0].icon = "flame";
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol .icon-flame"), {
      description: "the explicit symbol icon to render",
    });

    iconRegistration = lumine.icons.addProvider(
      {
        id: "breadcrumbs-explicit-spec",
        handles: ["name"],
        usesContext: true,
        iconFor(target) {
          return target.context === "breadcrumbs" && target.name === "flame"
            ? Icon.classes(["icon-star"])
            : null;
        },
      },
      { priority: 100 },
    );
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol .icon-star"), {
      description: "the explicit icon to repaint from the shared provider",
    });
  });

  it("recovers when a provider becomes ready after the editor was restored", async () => {
    const registry = makeRegistry();
    const restoredTree = registry.tree;
    registry.tree = null;
    registryDisposable = main.consumeSymbolRegistry(registry);
    await Promise.resolve();
    assert.equal(view.element.querySelectorAll(".breadcrumbs-symbol").length, 0);

    editor.setCursorBufferPosition([3, 0]);
    registry.tree = restoredTree;
    registry.invalidate(editor);
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "symbols to appear without reopening the restored editor",
    });
    assert.equal(view.element.querySelector(".breadcrumbs-symbol").textContent, "Outer");
  });

  it("adopts a tree another consumer cached after the initial request", async () => {
    const registry = makeRegistry();
    const cachedTree = registry.tree;
    registry.tree = null;
    registryDisposable = main.consumeSymbolRegistry(registry);
    await Promise.resolve();
    assert.equal(view.symbolTree, null);

    // Simulate Outline warming the shared registry without another
    // invalidation after breadcrumbs' transient null result.
    registry.tree = cachedTree;
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "breadcrumbs to adopt the shared cached tree on cursor movement",
    });
    assert.equal(view.element.querySelector(".breadcrumbs-symbol").textContent, "Outer");
  });

  it("retries a transient null symbol request when the cursor moves", async () => {
    const registry = makeRegistry();
    const availableTree = registry.tree;
    let providerReady = false;
    registry.peekFileSymbolTree = () => null;
    registry.getFileSymbolTree = async () => (providerReady ? availableTree : null);
    registryDisposable = main.consumeSymbolRegistry(registry);
    await Promise.resolve();
    assert.equal(view.symbolTree, null);

    providerReady = true;
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "cursor movement to retry the transient symbol request",
    });
    assert.equal(view.element.querySelector(".breadcrumbs-symbol").textContent, "Outer");
  });

  it("limits cursor retries after repeated null symbol results", async (t) => {
    const registry = makeRegistry();
    registry.peekFileSymbolTree = () => null;
    t.mock.method(registry, "getFileSymbolTree", async () => null);
    registryDisposable = main.consumeSymbolRegistry(registry);
    await view.symbolRefresh.promise;
    assert.equal(registry.getFileSymbolTree.mock.callCount(), 1);

    editor.setCursorBufferPosition([1, 0]);
    await view.symbolRefresh.promise;
    assert.equal(registry.getFileSymbolTree.mock.callCount(), 2);

    for (let row = 2; row < 9; row++) editor.setCursorBufferPosition([row, 0]);
    await Promise.resolve();
    assert.equal(registry.getFileSymbolTree.mock.callCount(), 2);

    registry.invalidate(editor);
    await view.symbolRefresh.promise;
    assert.equal(registry.getFileSymbolTree.mock.callCount(), 3);
  });

  it("ignores a symbol response after switching to a non-editor item", async (t) => {
    const registry = makeRegistry();
    let resolveSymbols;
    registry.peekFileSymbolTree = () => null;
    registry.getFileSymbolTree = t.mock.fn(
      () => new Promise((resolve) => (resolveSymbols = resolve)),
    );
    registryDisposable = main.consumeSymbolRegistry(registry);
    const pending = view.symbolRefresh.promise;

    const item = makePaneItem({ title: "About", iconName: "info" });
    paneItems.push(item);
    pane.addItem(item);
    pane.activateItem(item);
    resolveSymbols(registry.tree);
    await pending;

    assert.equal(view.item, item);
    assert.equal(view.editor, null);
    assert.equal(view.element.hidden, true);
    assert.equal(view.element.querySelector(".breadcrumbs-path"), null);
    assert.equal(view.element.querySelectorAll(".breadcrumbs-symbol").length, 0);
  });

  it("loads symbols after the active editor is closed and another is opened", async () => {
    registryDisposable = main.consumeSymbolRegistry(makeRegistry());
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "the first editor symbol to render",
    });

    await pane.destroyItem(editor);
    editor = await lumine.workspace.open(defaultFile);
    editor.setText(Array(10).fill("// line").join("\n"));
    editor.setCursorBufferPosition([3, 0]);
    pane = lumine.workspace.getCenter().getActivePane();
    view = main.controller.views.get(pane);

    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "the reopened editor symbol to render",
    });
    assert.equal(view.element.querySelector(".breadcrumbs-symbol").textContent, "Outer");
  });

  it("reveals project path segments through tree-view.selection", async (t) => {
    const source = createSourceDirectory();
    const filePath = path.join(source, "sample.js");
    lumine.project.setPaths([tempRoot]);
    await editor.saveAs(filePath);

    const treeView = {
      revealPath: t.mock.fn(async () => {}),
    };
    treeDisposable = main.consumeTreeViewSelection(treeView);
    view.render();
    const paths = view.element.querySelectorAll("button.breadcrumbs-path");
    assert.deepEqual(
      Array.from(paths, (element) => element.textContent),
      ["src", "sample.js"],
    );
    assert.equal(paths[0].hasAttribute("title"), false);
    assert.equal(paths[0].hasAttribute("data-original-title"), false);
    assert.deepEqual(lumine.tooltips.findTooltips(paths[0]), []);

    paths[0].click();
    globalThis.assertCalledWith(treeView.revealPath, source, { show: true });

    lumine.config.set("breadcrumbs.filePath", "off");
    assert.equal(view.fileContent.contains(paths[0]), false);
    paths[0].click();
    assert.equal(treeView.revealPath.mock.callCount(), 1);
  });

  it("keeps the project root for multiple roots or when configured", async () => {
    const source = createSourceDirectory();
    const otherRoot = path.join(tempRoot, "other-root");
    fs.mkdirSync(otherRoot);
    await editor.saveAs(path.join(source, "sample.js"));

    lumine.project.setPaths([tempRoot, otherRoot]);
    assert.deepEqual(
      Array.from(view.element.querySelectorAll(".breadcrumbs-path"), (item) => item.textContent),
      [path.basename(tempRoot), "src", "sample.js"],
    );

    lumine.project.setPaths([tempRoot]);
    lumine.config.set("breadcrumbs.hideSingleProjectRoot", false);
    assert.deepEqual(
      Array.from(view.element.querySelectorAll(".breadcrumbs-path"), (item) => item.textContent),
      [path.basename(tempRoot), "src", "sample.js"],
    );
  });

  it("receives repository icons from the central path resolver", async (t) => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadcrumbs-"));
    const repositoryPath = path.join(tempRoot, "nested-repository");
    fs.mkdirSync(repositoryPath);
    lumine.project.setPaths([tempRoot]);

    let repository = null;
    t.mock.method(lumine.repositories, "getForPath", (filePath) =>
      filePath === repositoryPath ? repository : null,
    );
    await editor.saveAs(path.join(repositoryPath, "sample.js"));

    let repositoryIcon = view.element.querySelector(".breadcrumbs-path .breadcrumbs-icon");
    assert.ok(repositoryIcon.classList.contains("icon-file-directory"));

    repository = {
      relativize: (filePath) => (filePath === repositoryPath ? "" : filePath),
      isSubmodule: () => false,
    };
    lumine.repositories.emitter.emit("did-change", {
      version: 1,
      added: [repository],
      removed: [],
      updated: [],
      rootsAdded: [],
      rootsRemoved: [],
      routingChangedPrefixes: [repositoryPath],
    });

    await waitForFrames(
      () => view.element.querySelector(".breadcrumbs-path .breadcrumbs-icon.icon-repo"),
      { description: "the batched repository icon invalidation to repaint" },
    );
    repositoryIcon = view.element.querySelector(".breadcrumbs-path .breadcrumbs-icon");
    assert.ok(repositoryIcon.classList.contains("icon-repo"));
    assert.ok(!repositoryIcon.classList.contains("icon-file-directory"));
  });

  it("updates only file crumbs when project roots change", async () => {
    const source = createSourceDirectory();
    lumine.project.setPaths([]);
    await editor.saveAs(path.join(source, "sample.js"));
    registryDisposable = main.consumeSymbolRegistry(makeRegistry());
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelectorAll(".breadcrumbs-symbol").length === 2, {
      description: "symbols for the external file to render",
    });

    const symbolCrumbs = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    const previousPathCrumbs = Array.from(view.element.querySelectorAll(".breadcrumbs-path"));
    lumine.project.setPaths([tempRoot]);

    const pathCrumbs = Array.from(view.element.querySelectorAll(".breadcrumbs-path"));
    assert.deepEqual(
      pathCrumbs.map((item) => item.textContent),
      ["src", "sample.js"],
    );
    assert.notEqual(pathCrumbs[0], previousPathCrumbs[0]);
    assert.deepEqual(
      Array.from(view.element.querySelectorAll(".breadcrumbs-symbol")),
      symbolCrumbs,
    );
  });

  it("reports synchronous non-Error failures from tree reveal", async (t) => {
    t.mock.method(console, "warn", () => {});
    treeDisposable = main.consumeTreeViewSelection({
      revealPath() {
        throw "not available";
      },
    });

    await view.revealPath("missing.js");
    globalThis.assertCalledWith(
      console.warn,
      "breadcrumbs: could not reveal missing.js: not available",
    );
  });

  it("honors last/off settings and the toggle command", async () => {
    registryDisposable = main.consumeSymbolRegistry(makeRegistry());
    editor.setCursorBufferPosition([3, 0]);
    lumine.config.set("breadcrumbs.filePath", "last");
    lumine.config.set("breadcrumbs.symbolPath", "last");
    await waitForFrames(() => view.element.querySelectorAll(".breadcrumbs-symbol").length === 1, {
      description: "the innermost symbol only to render",
    });
    assert.equal(view.element.querySelectorAll(".breadcrumbs-path").length, 1);
    assert.equal(view.element.querySelector(".breadcrumbs-symbol").textContent, "inner");

    lumine.commands.dispatch(lumine.workspace.getElement(), "breadcrumbs:toggle");
    assert.equal(view.element.hidden, true);
    lumine.commands.dispatch(lumine.workspace.getElement(), "breadcrumbs:toggle");
    assert.equal(view.element.hidden, false);
  });

  it("honors visibility settings scoped to the editor grammar", async () => {
    registryDisposable = main.consumeSymbolRegistry(makeRegistry());
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelectorAll(".breadcrumbs-symbol").length === 2, {
      description: "the initial symbol path to render",
    });

    const rootScope = editor.getRootScopeDescriptor().getScopesArray()[0];
    const options = { scopeSelector: `.${rootScope}` };
    try {
      lumine.config.set("breadcrumbs.filePath", "off", options);
      lumine.config.set("breadcrumbs.symbolPath", "last", options);
      await waitForFrames(
        () =>
          view.element.querySelectorAll(".breadcrumbs-path").length === 0 &&
          view.element.querySelectorAll(".breadcrumbs-symbol").length === 1,
        { description: "the grammar-scoped path settings to apply" },
      );
      assert.equal(view.element.querySelector(".breadcrumbs-symbol").textContent, "inner");

      lumine.config.set("breadcrumbs.enabled", false, options);
      await waitForFrames(() => view.element.hidden, {
        description: "the grammar-scoped disable to apply",
      });
    } finally {
      lumine.config.unset("breadcrumbs.enabled", options);
      lumine.config.unset("breadcrumbs.filePath", options);
      lumine.config.unset("breadcrumbs.symbolPath", options);
    }
  });

  it("uses an exposed grammar when resolving config for a non-editor item", () => {
    const item = makePaneItem({
      title: "Preview",
      filePath: path.join(os.tmpdir(), "preview.md"),
      grammar: { scopeName: "source.breadcrumbs-preview" },
    });
    const options = { scopeSelector: ".source.breadcrumbs-preview" };
    paneItems.push(item);
    try {
      lumine.config.set("breadcrumbs.filePath", "off", options);
      pane.addItem(item);
      pane.activateItem(item);

      assert.equal(view.element.hidden, false);
      assert.equal(view.element.querySelectorAll(".breadcrumbs-crumb").length, 0);

      lumine.config.set("breadcrumbs.filePath", "on", options);
      assert.equal(
        view.element.querySelector(".breadcrumbs-path:last-child").textContent,
        "preview.md",
      );

      lumine.config.set("breadcrumbs.enabled", false, options);
      assert.equal(view.element.hidden, true);
    } finally {
      lumine.config.unset("breadcrumbs.enabled", options);
      lumine.config.unset("breadcrumbs.filePath", options);
    }
  });

  it("keeps file breadcrumbs when no symbol registry is available", () => {
    assert.equal(view.element.hidden, false);
    assert.equal(view.element.querySelectorAll(".breadcrumbs-path").length, 1);
    assert.equal(view.element.querySelector(".breadcrumbs-path").textContent, "package.json");
    assert.equal(view.element.querySelectorAll(".breadcrumbs-symbol").length, 0);
  });

  it("shows unsaved text editors by default and honors showUnsavedEditors", async () => {
    const savedEditor = editor;
    const untitledEditor = await lumine.workspace.open();
    editor = untitledEditor;
    pane = lumine.workspace.getCenter().getActivePane();
    view = main.controller.views.get(pane);

    assert.equal(view.editor, untitledEditor);
    assert.equal(view.element.hidden, false);
    assert.equal(view.element.querySelector(".breadcrumbs-path").textContent, "untitled");

    lumine.config.set("breadcrumbs.showUnsavedEditors", false);
    assert.equal(view.element.hidden, true);
    assert.equal(view.element.querySelectorAll(".breadcrumbs-crumb").length, 0);

    lumine.config.set("breadcrumbs.onlyWithPath", false);
    assert.equal(view.element.hidden, true);

    lumine.config.set("breadcrumbs.showUnsavedEditors", true);
    assert.equal(view.element.hidden, false);
    assert.equal(view.element.querySelector(".breadcrumbs-path").textContent, "untitled");

    untitledEditor.destroy();
    editor = savedEditor;
  });
  it("clears a current null symbol tree while retaining the file path", async () => {
    const registry = selectNestedSymbol();
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "the initial symbol path to render",
    });
    const filePath = view.fileContent.textContent;
    registry.tree = null;
    registry.invalidate(editor);
    await view.symbolRefresh.promise;
    assert.equal(view.symbolTree, null);
    assert.equal(view.element.querySelectorAll(".breadcrumbs-symbol").length, 0);
    assert.equal(view.fileContent.textContent, filePath);
    assert.equal(view.element.hidden, false);
  });

  it("ignores a superseded null result after a newer tree arrives", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    await view.symbolRefresh.promise;
    const pending = [];
    registry.getFileSymbolTree = () => new Promise((resolve) => pending.push(resolve));
    const previous = view.invalidateSymbols();
    const current = view.invalidateSymbols();
    pending[1](registry.tree);
    await current;
    pending[0](null);
    await previous;
    assert.equal(view.symbolTree, registry.tree);
    assert.notEqual(view.element.querySelector(".breadcrumbs-symbol"), null);
  });

  it("keeps symbol crumbs stable and interactive during a quick refresh", async (t) => {
    const registry = await renderNestedSymbols();
    const tree = view.symbolTree;
    const symbols = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    const replacement = [
      {
        ...tree[0],
        name: "Updated",
        children: [{ ...tree[0].children[0], name: "updated", position: new Point(3, 1) }],
      },
    ];
    const symbolReplacement = t.mock.method(view.symbolContent, "replaceChildren");
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = timers;
    clock.enable({ apis: ["setTimeout"] });
    try {
      const pending = view.invalidateSymbols();
      clock.tick(199);
      assert.equal(view.symbolTree, tree);
      assert.deepEqual(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol")), symbols);
      assert.equal(symbolReplacement.mock.callCount(), 0);
      symbols[1].click();
      assert.equal(editor.getCursorBufferPosition().isEqual([2, 2]), true);

      complete(replacement);
      await pending;
      assert.equal(view.symbolTree, replacement);
      assert.equal(symbolReplacement.mock.callCount(), 0);
      const current = view.element.querySelectorAll(".breadcrumbs-symbol");
      assert.equal(current[0], symbols[0]);
      assert.equal(current[1], symbols[1]);
      assert.deepEqual(
        Array.from(
          view.element.querySelectorAll(".breadcrumbs-symbol"),
          (item) => item.textContent,
        ),
        ["Updated", "updated"],
      );
      clock.tick(1);
      assert.equal(view.symbolTree, replacement);
      assert.equal(symbolReplacement.mock.callCount(), 0);
      assert.equal(view.symbolRefresh, null);
      symbols[1].click();
      assert.equal(editor.getCursorBufferPosition().isEqual([3, 1]), true);
    } finally {
      clock.reset();
    }
  });

  it("follows cursor movement between scopes while a replacement request is unresolved", async () => {
    const registry = makeRegistry();
    registry.tree[0].range.end.row = 5;
    registry.tree.push({
      name: "Second scope",
      position: new Point(6, 0),
      range: new Range([6, 0], [9, 0]),
      children: [],
    });
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const pending = view.invalidateSymbols();
    const request = view.symbolRefresh;
    editor.setCursorBufferPosition([7, 0]);
    assert.equal(view.symbolContent.textContent, "Second scope");
    assert.equal(view.symbolRefresh, request);
    editor.setCursorBufferPosition([3, 0]);
    assert.deepEqual(
      Array.from(view.symbolContent.querySelectorAll("button"), (item) => item.textContent),
      ["Outer", "inner"],
    );
    complete(registry.tree);
    await pending;
  });

  it("reuses unchanged crumbs while updating navigation to the replacement coordinates", async (t) => {
    const registry = await renderNestedSymbols();
    const buttons = Array.from(view.symbolContent.querySelectorAll("button"));
    const replace = t.mock.method(view.symbolContent, "replaceChildren");
    const replacement = makeRegistry().tree;
    replacement[0].position = new Point(1, 0);
    registry.tree = replacement;
    await view.invalidateSymbols();
    assert.equal(replace.mock.callCount(), 0);
    assert.deepEqual(Array.from(view.symbolContent.querySelectorAll("button")), buttons);
    buttons[0].click();
    assert.equal(editor.getCursorBufferPosition().isEqual([1, 0]), true);
  });

  it("cancels index preparation after an edit and ignores its late completion", async (t) => {
    const registry = await renderNestedSymbols();
    const previous = view.symbolTree;
    const symbols = Array.from(view.symbolContent.children);
    const SymbolPath = require("../../lib/symbol-path");
    let complete;
    let signal;
    t.mock.method(SymbolPath, "prepare", (_tree, options) => {
      signal = options.signal;
      return new Promise((resolve) => (complete = resolve));
    });
    registry.tree = makeRegistry().tree;
    const pending = view.invalidateSymbols();
    await Promise.resolve();
    assert.equal(signal.aborted, false);
    editor.insertText("x");
    assert.equal(signal.aborted, true);
    complete();
    await pending;
    assert.equal(view.symbolTree, previous);
    assert.deepEqual(Array.from(view.symbolContent.children), symbols);
  });

  it("retains interactive symbols throughout a slow replacement request", async () => {
    const registry = await renderNestedSymbols();
    const filePath = view.fileContent.textContent;
    const symbols = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = timers;
    clock.enable({ apis: ["setTimeout"] });
    try {
      const pending = view.invalidateSymbols();
      clock.tick(199);
      assert.deepEqual(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol")), symbols);
      clock.tick(5000);
      assert.equal(view.symbolTree, registry.tree);
      assert.deepEqual(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol")), symbols);
      assert.equal(view.fileContent.textContent, filePath);
      assert.equal(view.element.hidden, false);

      complete(registry.tree);
      await pending;
      assert.equal(view.symbolTree, registry.tree);
      assert.equal(view.element.querySelectorAll(".breadcrumbs-symbol").length, 2);
      assert.equal(view.fileContent.textContent, filePath);
    } finally {
      clock.reset();
    }
  });

  it("withdraws symbols after a source switch without restarting the grace period on refresh", async () => {
    const registry = await renderNestedSymbols();
    const original = view.symbolTree;
    const file = view.fileContent.firstElementChild;
    const pending = [];
    registry.getDocumentSourceState = () => ({ sourceId: "manual" });
    registry.getFileSymbolTree = () => new Promise((resolve) => pending.push(resolve));
    timers.enable({ apis: ["setTimeout"] });
    try {
      const superseded = view.invalidateSymbols();
      timers.tick(100);
      const current = view.invalidateSymbols();
      timers.tick(99);
      assert.equal(view.symbolTree, original);
      assert.equal(view.symbolContent.querySelectorAll("button").length, 2);
      timers.tick(1);
      assert.equal(view.symbolTree, null);
      assert.equal(view.symbolContent.childElementCount, 0);
      assert.equal(view.fileContent.firstElementChild, file);
      pending[0](original);
      await superseded;
      assert.equal(view.symbolContent.childElementCount, 0);
      pending[1]([{ ...original[0], name: "Semantic", children: [] }]);
      await current;
      assert.equal(view.symbolContent.textContent, "Semantic");
      assert.equal(view.fileContent.firstElementChild, file);
    } finally {
      timers.reset();
    }
  });

  it("retains the original source on a rapid return and never clears a newer response", async () => {
    const registry = await renderNestedSymbols();
    const tree = view.symbolTree;
    const original = [...view.symbolContent.children];
    let sourceId = "manual";
    const pending = [];
    registry.getDocumentSourceState = () => ({ sourceId });
    registry.getFileSymbolTree = () => new Promise((resolve) => pending.push(resolve));
    timers.enable({ apis: ["setTimeout"] });
    try {
      const manual = view.invalidateSymbols();
      timers.tick(150);
      sourceId = null;
      const restored = view.invalidateSymbols();
      timers.tick(5000);
      assert.deepEqual([...view.symbolContent.children], original);
      pending[0](null);
      pending[1](tree);
      await Promise.all([manual, restored]);
      sourceId = "another";
      const newest = view.invalidateSymbols();
      timers.tick(50);
      pending[2]([{ ...tree[0], name: "Current", children: [] }]);
      await newest;
      timers.tick(5000);
      assert.equal(view.symbolContent.textContent, "Current");
    } finally {
      timers.reset();
    }
  });

  it("applies an authoritative empty replacement tree", async () => {
    const registry = await renderNestedSymbols();
    registry.getFileSymbolTree = async () => [];
    await view.invalidateSymbols();
    assert.deepEqual(view.symbolTree, []);
    assert.equal(view.element.querySelectorAll(".breadcrumbs-symbol").length, 0);
    assert.equal(view.symbolRefresh, null);
  });

  it("accepts symbols when only the editor display changed during a request", async () => {
    const registry = await renderNestedSymbols();
    const replacement = [{ ...registry.tree[0], name: "Updated" }];
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const pending = view.invalidateSymbols();
    editor.foldBufferRange([
      [1, 0],
      [4, 0],
    ]);
    complete(replacement);
    await pending;
    assert.equal(view.symbolTree, replacement);
    assert.equal(view.element.querySelector(".breadcrumbs-symbol").textContent, "Updated");
    assert.equal(view.symbolRefresh, null);
  });

  it("keeps the displayed generation until the newest replacement finishes", async () => {
    const registry = await renderNestedSymbols();
    const tree = view.symbolTree;
    const pending = [];
    registry.getFileSymbolTree = () => new Promise((resolve) => pending.push(resolve));
    const clock = timers;
    clock.enable({ apis: ["setTimeout"] });
    try {
      const previous = view.invalidateSymbols();
      clock.tick(100);
      const current = view.invalidateSymbols();
      clock.tick(100);
      pending[0](null);
      await previous;
      assert.equal(view.symbolTree, tree);
      assert.notEqual(view.element.querySelector(".breadcrumbs-symbol"), null);
      clock.tick(99);
      assert.equal(view.symbolTree, tree);
      clock.tick(1);
      assert.equal(view.symbolTree, tree);
      pending[1](tree);
      await current;
      assert.equal(view.symbolTree, tree);
    } finally {
      clock.reset();
    }
  });

  it("discards ranges returned after the buffer changed during a request", async () => {
    const registry = await renderNestedSymbols();
    const tree = view.symbolTree;
    const symbols = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = timers;
    clock.enable({ apis: ["setTimeout"] });
    try {
      const pending = view.invalidateSymbols();
      editor.insertText("\n");
      complete([{ ...tree[0], name: "Obsolete" }]);
      await pending;
      assert.equal(view.symbolTree, tree);
      assert.deepEqual(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol")), symbols);
      clock.tick(200);
      assert.equal(view.symbolTree, tree);
      assert.deepEqual(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol")), symbols);
      assert.notEqual(view.element.querySelector(".breadcrumbs-path"), null);
    } finally {
      clock.reset();
    }
  });

  it("cancels a replacement request when symbols are disabled", async () => {
    const registry = await renderNestedSymbols();
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = timers;
    clock.enable({ apis: ["setTimeout"] });
    try {
      const pending = view.invalidateSymbols();
      lumine.config.set("breadcrumbs.symbolPath", "off");
      assert.equal(view.symbolRefresh, null);
      assert.equal(view.element.querySelector(".breadcrumbs-symbol"), null);
      complete(registry.tree);
      await pending;
      clock.tick(200);
      assert.equal(view.element.querySelector(".breadcrumbs-symbol"), null);
    } finally {
      clock.reset();
    }
  });

  it("retains the pending replacement through unrelated file-path settings", async () => {
    const registry = await renderNestedSymbols();
    const symbols = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const pending = view.invalidateSymbols();
    const request = view.symbolRefresh;
    lumine.config.set("breadcrumbs.hideSingleProjectRoot", false);
    assert.equal(view.symbolRefresh, request);
    assert.deepEqual(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol")), symbols);
    complete(registry.tree);
    await pending;
    assert.equal(view.symbolRefresh, null);
  });

  it("cancels a replacement when switching to a different pane item", async () => {
    const registry = await renderNestedSymbols();
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const pending = view.invalidateSymbols();
    const item = makePaneItem({ title: "Preview", filePath: defaultFile });
    paneItems.push(item);
    pane.addItem(item);
    pane.activateItem(item);
    assert.equal(view.symbolRefresh, null);
    complete(registry.tree);
    await pending;
    // Keep pane activation on the native clock through the old replacement deadline.
    await delay(200);
    assert.equal(view.item, item);
    assert.equal(view.element.querySelector(".breadcrumbs-symbol"), null);
    assert.equal(view.element.querySelector(".breadcrumbs-path").textContent, "package.json");
  });

  it("does not let an old request clear another registry's symbols", async () => {
    const registry = await renderNestedSymbols();
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = timers;
    clock.enable({ apis: ["setTimeout"] });
    try {
      const pending = view.invalidateSymbols();
      registryDisposable.dispose();
      const replacement = makeRegistry();
      replacement.tree[0].name = "Replacement";
      registryDisposable = main.consumeSymbolRegistry(replacement);
      await view.symbolRefresh.promise;
      assert.equal(view.symbolRefresh, null);
      complete(null);
      await pending;
      clock.tick(200);
      assert.equal(view.symbolTree, replacement.tree);
      assert.equal(view.element.querySelector(".breadcrumbs-symbol").textContent, "Replacement");
    } finally {
      clock.reset();
    }
  });

  it("cancels a replacement when the pane view is destroyed", async (t) => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    await view.symbolRefresh.promise;
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = timers;
    clock.enable({ apis: ["setTimeout"] });
    try {
      const pending = view.invalidateSymbols();
      view.destroy();
      const render = t.mock.method(view, "render");
      assert.equal(view.symbolRefresh, null);
      complete(registry.tree);
      await pending;
      clock.tick(200);
      assert.equal(render.mock.callCount(), 0);
      assert.equal(view.element.isConnected, false);
    } finally {
      clock.reset();
    }
  });
});
