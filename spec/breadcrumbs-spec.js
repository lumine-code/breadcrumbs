const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Emitter, Icon, Point, Range } = require("lumine");
const PathSegments = require("../lib/path-segments");

let paneItemId = 0;

function installClock() {
  const methods = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  const timerSpies = methods.map((method) => [method, window[method]]);
  for (const [method, spy] of timerSpies) window[method] = spy.and?.originalFn ?? spy;
  const clock = jasmine.clock();
  try {
    clock.install();
  } catch (error) {
    for (const [method, spy] of timerSpies) window[method] = spy;
    throw error;
  }
  return {
    tick: (delay) => clock.tick(delay),
    uninstall() {
      clock.uninstall();
      for (const [method, spy] of timerSpies) window[method] = spy;
    },
  };
}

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

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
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
    defaultFile = path.resolve(__dirname, "..", "package.json");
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
    expect(view.element.nextElementSibling).toBe(paneElement.querySelector(":scope > .item-views"));

    const secondEditor = lumine.workspace.buildTextEditor();
    const secondPane = pane.splitRight({ items: [secondEditor] });
    expect(main.controller.views.has(secondPane)).toBe(true);
    expect(secondPane.getElement().querySelector(":scope > .breadcrumbs")).not.toBeNull();
  });

  it("does not attach a bar to an empty pane", () => {
    const emptyPane = pane.splitRight();
    expect(main.controller.views.has(emptyPane)).toBe(true);
    expect(emptyPane.getElement().querySelector(":scope > .breadcrumbs")).toBeNull();
  });

  it("moves an outstanding scroll back to the main window with its pane", async () => {
    const workspace = lumine.workspace;
    const extra = await workspace.detachPane(pane);
    try {
      view.scrollFrame.cancel();
      const callbacks = [];
      spyOn(extra.getDOMWindow(), "requestAnimationFrame").and.callFake((callback) =>
        callbacks.push(callback),
      );
      const cancel = spyOn(extra.getDOMWindow(), "cancelAnimationFrame");
      const schedule = spyOn(view.scrollFrame, "schedule").and.callThrough();
      view.scheduleScrollToEnd();
      view.scheduleScrollToEnd();
      expect(callbacks.length).toBe(1);
      await workspace.attachWindow(extra);
      expect(cancel).toHaveBeenCalledWith(1);
      expect(schedule.calls.mostRecent().args[0]).toBe(workspace.getMainWindow().getDOMWindow());

      const width = spyOnProperty(view.element, "scrollWidth", "get").and.callThrough();
      callbacks[0](1);
      expect(width).not.toHaveBeenCalled();
    } finally {
      await workspace.discardEditorWindows();
    }
  });

  it("detaches the bar after the last pane item is closed", async () => {
    await pane.destroyItem(editor);
    expect(view.item).toBeNull();
    expect(view.editor).toBeNull();
    expect(pane.getElement().querySelector(":scope > .breadcrumbs")).toBeNull();
  });

  it("hides a pathless non-editor by default and honors onlyWithPath", () => {
    const item = makePaneItem({ title: "Settings", iconName: "gear" });
    paneItems.push(item);
    pane.addItem(item);
    pane.activateItem(item);

    const registry = makeRegistry();
    spyOn(registry, "getFileSymbolTree").and.callThrough();
    registryDisposable = main.consumeSymbolRegistry(registry);

    expect(view.item).toBe(item);
    expect(view.editor).toBeNull();
    expect(view.element.hidden).toBe(true);
    expect(view.element.querySelector(".breadcrumbs-path")).toBeNull();
    expect(registry.getFileSymbolTree).not.toHaveBeenCalled();

    lumine.config.set("breadcrumbs.onlyWithPath", false);
    expect(view.element.hidden).toBe(false);
    expect(view.element.querySelector(".breadcrumbs-path").textContent).toBe("Settings");
    expect(view.element.querySelector(".breadcrumbs-icon").classList).toContain("icon-gear");

    item.setTitle("Preferences");
    item.setIconName("info");
    expect(view.element.querySelector(".breadcrumbs-path").textContent).toBe("Preferences");
    expect(view.element.querySelector(".breadcrumbs-icon").classList).toContain("icon-info");

    lumine.config.set("breadcrumbs.onlyWithPath", true);
    expect(view.element.hidden).toBe(true);
    expect(view.element.querySelector(".breadcrumbs-path")).toBeNull();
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
    expect(view.element.querySelector(".breadcrumbs-path:last-child").textContent).toBe(
      "first.txt",
    );
    pane.activateItem(second);
    first.setPath(path.join(os.tmpdir(), "stale.txt"));

    expect(view.item).toBe(second);
    expect(view.element.querySelector(".breadcrumbs-path:last-child").textContent).toBe(
      "second.txt",
    );
  });

  it("shows a non-editor item when it gains a path and hides it when the path is removed", () => {
    const item = makePaneItem({ title: "Preview", filePath: null });
    paneItems.push(item);
    pane.addItem(item);
    pane.activateItem(item);

    expect(view.element.hidden).toBe(true);

    item.setPath(path.join(os.tmpdir(), "preview.md"));
    expect(view.element.hidden).toBe(false);
    expect(view.element.querySelector(".breadcrumbs-path:last-child").textContent).toBe(
      "preview.md",
    );

    item.setPath(null);
    expect(view.element.hidden).toBe(true);
    expect(view.element.querySelector(".breadcrumbs-path")).toBeNull();
  });

  it("shows and reveals the path of a file-backed non-editor item", () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadcrumbs-"));
    const source = path.join(tempRoot, "src");
    fs.mkdirSync(source);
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
      revealPath: jasmine.createSpy("revealPath").and.returnValue(Promise.resolve()),
    };
    treeDisposable = main.consumeTreeViewSelection(treeView);

    const paths = view.element.querySelectorAll("button.breadcrumbs-path");
    expect(Array.from(paths, (element) => element.textContent)).toEqual(["src", "sample.md"]);
    paths[0].click();
    expect(treeView.revealPath).toHaveBeenCalledWith(source, { show: true });

    item.setPath(path.join(source, "renamed.md"));
    expect(view.element.querySelectorAll(".breadcrumbs-path")[1].textContent).toBe("renamed.md");
  });

  it("keeps an empty bar for an active item with every crumb disabled", () => {
    lumine.config.set("breadcrumbs.filePath", "off");
    lumine.config.set("breadcrumbs.symbolPath", "off");

    expect(view.element.parentElement).toBe(pane.getElement());
    expect(view.element.hidden).toBe(false);
    expect(view.element.querySelectorAll(".breadcrumbs-crumb").length).toBe(0);
  });

  it("shows the containing symbol path and jumps to a clicked symbol", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);

    await waitForFrames(() => view.element.querySelectorAll(".breadcrumbs-symbol").length === 2, {
      description: "the nested symbol path to render",
    });
    const symbols = view.element.querySelectorAll(".breadcrumbs-symbol");
    expect(Array.from(symbols, (element) => element.textContent)).toEqual(["Outer", "inner"]);
    expect(symbols[0].querySelector(".breadcrumbs-icon").classList).toContain("icon-puzzle");
    expect(symbols[1].querySelector(".breadcrumbs-icon").classList).toContain("icon-code");
    expect(view.element.querySelector("[title], [data-original-title]")).toBeNull();
    expect(lumine.tooltips.findTooltips(symbols[0])).toEqual([]);

    lumine.config.set("editor.scrollZone", [25]);
    const scrollRequests = [];
    const subscription = editor.onDidRequestAutoscroll((request) => scrollRequests.push(request));
    symbols[0].click();
    subscription.dispose();
    expect(editor.getCursorBufferPosition().isEqual([0, 0])).toBe(true);
    expect(scrollRequests.length).toBe(1);
    expect(scrollRequests[0].options.mode).toEqual([25, 25]);
    expect(lumine.views.getView(editor).contains(document.activeElement)).toBe(true);
  });

  it("tracks the preview head using the cached symbol tree and restores the path", async () => {
    registryDisposable = main.consumeSymbolRegistry(makeRegistry());
    editor.setCursorBufferPosition([3, 0]);
    const symbols = () =>
      Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"), (item) => item.textContent);
    await waitForFrames(() => symbols().length === 2);
    const session = editor.beginColumnSelection([3, 0]);
    session.update([0, 0]);
    expect(symbols()).toEqual(["Outer"]);
    expect(editor.getCursorCount()).toBe(1);
    session.cancel();
    expect(symbols()).toEqual(["Outer", "inner"]);
  });

  it("does no DOM, icon, or scroll work while the active symbol is unchanged", async () => {
    registryDisposable = main.consumeSymbolRegistry(makeRegistry());
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelectorAll(".breadcrumbs-symbol").length === 2, {
      description: "the initial symbol path to render",
    });

    const pathCrumb = view.element.querySelector(".breadcrumbs-path");
    const symbolCrumbs = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    symbolCrumbs[1].focus();
    const focusedCrumb = document.activeElement;
    const fileReplacement = spyOn(view.fileContent, "replaceChildren").and.callThrough();
    const symbolReplacement = spyOn(view.symbolContent, "replaceChildren").and.callThrough();
    const iconApplication = spyOn(lumine.icons, "applyTo").and.callThrough();
    const pathCalculation = spyOn(PathSegments, "forItem").and.callThrough();
    const scrollScheduling = spyOn(view, "scheduleScrollToEnd").and.callThrough();

    for (let index = 0; index < 1000; index++) {
      editor.setCursorBufferPosition([3 + (index % 2), 0]);
    }

    expect(fileReplacement).not.toHaveBeenCalled();
    expect(symbolReplacement).not.toHaveBeenCalled();
    expect(iconApplication).not.toHaveBeenCalled();
    expect(pathCalculation).not.toHaveBeenCalled();
    expect(scrollScheduling).not.toHaveBeenCalled();
    expect(view.element.querySelector(".breadcrumbs-path")).toBe(pathCrumb);
    expect(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"))).toEqual(symbolCrumbs);
    expect(document.activeElement).toBe(focusedCrumb);
  });

  it("does not fetch or react to cursors while symbols or breadcrumbs are off", async () => {
    const registry = makeRegistry();
    spyOn(registry, "getFileSymbolTree").and.callThrough();
    lumine.config.set("breadcrumbs.symbolPath", "off");
    registryDisposable = main.consumeSymbolRegistry(registry);
    await Promise.resolve();

    const render = spyOn(view, "render").and.callThrough();
    editor.setCursorBufferPosition([1, 0]);
    editor.setCursorBufferPosition([2, 0]);
    expect(registry.getFileSymbolTree).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();

    lumine.config.set("breadcrumbs.symbolPath", "on");
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "symbols to load after enabling their path",
    });
    expect(registry.getFileSymbolTree).toHaveBeenCalledTimes(1);

    lumine.config.set("breadcrumbs.enabled", false);
    registry.getFileSymbolTree.calls.reset();
    render.calls.reset();
    editor.setCursorBufferPosition([3, 0]);
    editor.setCursorBufferPosition([4, 0]);
    expect(registry.getFileSymbolTree).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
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
    expect(view.element.querySelectorAll(".breadcrumbs-symbol").length).toBe(0);

    editor.setCursorBufferPosition([3, 0]);
    registry.tree = restoredTree;
    registry.invalidate(editor);
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "symbols to appear without reopening the restored editor",
    });
    expect(view.element.querySelector(".breadcrumbs-symbol").textContent).toBe("Outer");
  });

  it("adopts a tree another consumer cached after the initial request", async () => {
    const registry = makeRegistry();
    const cachedTree = registry.tree;
    registry.tree = null;
    registryDisposable = main.consumeSymbolRegistry(registry);
    await Promise.resolve();
    expect(view.symbolTree).toBeNull();

    // Simulate Outline warming the shared registry without another
    // invalidation after breadcrumbs' transient null result.
    registry.tree = cachedTree;
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "breadcrumbs to adopt the shared cached tree on cursor movement",
    });
    expect(view.element.querySelector(".breadcrumbs-symbol").textContent).toBe("Outer");
  });

  it("retries a transient null symbol request when the cursor moves", async () => {
    const registry = makeRegistry();
    const availableTree = registry.tree;
    let providerReady = false;
    registry.peekFileSymbolTree = () => null;
    registry.getFileSymbolTree = async () => (providerReady ? availableTree : null);
    registryDisposable = main.consumeSymbolRegistry(registry);
    await Promise.resolve();
    expect(view.symbolTree).toBeNull();

    providerReady = true;
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "cursor movement to retry the transient symbol request",
    });
    expect(view.element.querySelector(".breadcrumbs-symbol").textContent).toBe("Outer");
  });

  it("limits cursor retries after repeated null symbol results", async () => {
    const registry = makeRegistry();
    registry.peekFileSymbolTree = () => null;
    spyOn(registry, "getFileSymbolTree").and.resolveTo(null);
    registryDisposable = main.consumeSymbolRegistry(registry);
    await view.symbolRefresh.promise;
    expect(registry.getFileSymbolTree).toHaveBeenCalledTimes(1);

    editor.setCursorBufferPosition([1, 0]);
    await view.symbolRefresh.promise;
    expect(registry.getFileSymbolTree).toHaveBeenCalledTimes(2);

    for (let row = 2; row < 9; row++) editor.setCursorBufferPosition([row, 0]);
    await Promise.resolve();
    expect(registry.getFileSymbolTree).toHaveBeenCalledTimes(2);

    registry.invalidate(editor);
    await view.symbolRefresh.promise;
    expect(registry.getFileSymbolTree).toHaveBeenCalledTimes(3);
  });

  it("ignores a symbol response after switching to a non-editor item", async () => {
    const registry = makeRegistry();
    let resolveSymbols;
    registry.peekFileSymbolTree = () => null;
    registry.getFileSymbolTree = jasmine
      .createSpy("getFileSymbolTree")
      .and.callFake(() => new Promise((resolve) => (resolveSymbols = resolve)));
    registryDisposable = main.consumeSymbolRegistry(registry);
    const pending = view.symbolRefresh.promise;

    const item = makePaneItem({ title: "About", iconName: "info" });
    paneItems.push(item);
    pane.addItem(item);
    pane.activateItem(item);
    resolveSymbols(registry.tree);
    await pending;

    expect(view.item).toBe(item);
    expect(view.editor).toBeNull();
    expect(view.element.hidden).toBe(true);
    expect(view.element.querySelector(".breadcrumbs-path")).toBeNull();
    expect(view.element.querySelectorAll(".breadcrumbs-symbol").length).toBe(0);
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
    expect(view.element.querySelector(".breadcrumbs-symbol").textContent).toBe("Outer");
  });

  it("reveals project path segments through tree-view.selection", async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadcrumbs-"));
    const source = path.join(tempRoot, "src");
    fs.mkdirSync(source);
    const filePath = path.join(source, "sample.js");
    lumine.project.setPaths([tempRoot]);
    await editor.saveAs(filePath);

    const treeView = {
      revealPath: jasmine.createSpy("revealPath").and.returnValue(Promise.resolve()),
    };
    treeDisposable = main.consumeTreeViewSelection(treeView);
    view.render();
    const paths = view.element.querySelectorAll("button.breadcrumbs-path");
    expect(Array.from(paths, (element) => element.textContent)).toEqual(["src", "sample.js"]);
    expect(paths[0].hasAttribute("title")).toBe(false);
    expect(paths[0].hasAttribute("data-original-title")).toBe(false);
    expect(lumine.tooltips.findTooltips(paths[0])).toEqual([]);

    paths[0].click();
    expect(treeView.revealPath).toHaveBeenCalledWith(source, { show: true });
  });

  it("keeps the project root for multiple roots or when configured", async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadcrumbs-"));
    const source = path.join(tempRoot, "src");
    const otherRoot = path.join(tempRoot, "other-root");
    fs.mkdirSync(source);
    fs.mkdirSync(otherRoot);
    await editor.saveAs(path.join(source, "sample.js"));

    lumine.project.setPaths([tempRoot, otherRoot]);
    expect(
      Array.from(view.element.querySelectorAll(".breadcrumbs-path"), (item) => item.textContent),
    ).toEqual([path.basename(tempRoot), "src", "sample.js"]);

    lumine.project.setPaths([tempRoot]);
    lumine.config.set("breadcrumbs.hideSingleProjectRoot", false);
    expect(
      Array.from(view.element.querySelectorAll(".breadcrumbs-path"), (item) => item.textContent),
    ).toEqual([path.basename(tempRoot), "src", "sample.js"]);
  });

  it("receives repository icons from the central path resolver", async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadcrumbs-"));
    const repositoryPath = path.join(tempRoot, "nested-repository");
    fs.mkdirSync(repositoryPath);
    lumine.project.setPaths([tempRoot]);

    let repository = null;
    spyOn(lumine.repositories, "getForPath").and.callFake((filePath) =>
      filePath === repositoryPath ? repository : null,
    );
    await editor.saveAs(path.join(repositoryPath, "sample.js"));

    let repositoryIcon = view.element.querySelector(".breadcrumbs-path .breadcrumbs-icon");
    expect(repositoryIcon.classList).toContain("icon-file-directory");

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
    expect(repositoryIcon.classList).toContain("icon-repo");
    expect(repositoryIcon.classList).not.toContain("icon-file-directory");
  });

  it("updates only file crumbs when project roots change", async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadcrumbs-"));
    const source = path.join(tempRoot, "src");
    fs.mkdirSync(source);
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
    expect(pathCrumbs.map((item) => item.textContent)).toEqual(["src", "sample.js"]);
    expect(pathCrumbs[0]).not.toBe(previousPathCrumbs[0]);
    expect(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"))).toEqual(symbolCrumbs);
  });

  it("reports synchronous non-Error failures from tree reveal", async () => {
    spyOn(console, "warn");
    treeDisposable = main.consumeTreeViewSelection({
      revealPath() {
        throw "not available";
      },
    });

    await view.revealPath("missing.js");
    expect(console.warn).toHaveBeenCalledWith(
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
    expect(view.element.querySelectorAll(".breadcrumbs-path").length).toBe(1);
    expect(view.element.querySelector(".breadcrumbs-symbol").textContent).toBe("inner");

    lumine.commands.dispatch(lumine.workspace.getElement(), "breadcrumbs:toggle");
    expect(view.element.hidden).toBe(true);
    lumine.commands.dispatch(lumine.workspace.getElement(), "breadcrumbs:toggle");
    expect(view.element.hidden).toBe(false);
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
      expect(view.element.querySelector(".breadcrumbs-symbol").textContent).toBe("inner");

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

  it("uses an exposed grammar when resolving config for a non-editor item", async () => {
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

      expect(view.element.hidden).toBe(false);
      expect(view.element.querySelectorAll(".breadcrumbs-crumb").length).toBe(0);

      lumine.config.set("breadcrumbs.filePath", "on", options);
      expect(view.element.querySelector(".breadcrumbs-path:last-child").textContent).toBe(
        "preview.md",
      );

      lumine.config.set("breadcrumbs.enabled", false, options);
      expect(view.element.hidden).toBe(true);
    } finally {
      lumine.config.unset("breadcrumbs.enabled", options);
      lumine.config.unset("breadcrumbs.filePath", options);
    }
  });

  it("keeps file breadcrumbs when no symbol registry is available", () => {
    expect(view.element.hidden).toBe(false);
    expect(view.element.querySelectorAll(".breadcrumbs-path").length).toBe(1);
    expect(view.element.querySelector(".breadcrumbs-path").textContent).toBe("package.json");
    expect(view.element.querySelectorAll(".breadcrumbs-symbol").length).toBe(0);
  });

  it("shows unsaved text editors by default and honors showUnsavedEditors", async () => {
    const savedEditor = editor;
    const untitledEditor = await lumine.workspace.open();
    editor = untitledEditor;
    pane = lumine.workspace.getCenter().getActivePane();
    view = main.controller.views.get(pane);

    expect(view.editor).toBe(untitledEditor);
    expect(view.element.hidden).toBe(false);
    expect(view.element.querySelector(".breadcrumbs-path").textContent).toBe("untitled");

    lumine.config.set("breadcrumbs.showUnsavedEditors", false);
    expect(view.element.hidden).toBe(true);
    expect(view.element.querySelectorAll(".breadcrumbs-crumb").length).toBe(0);

    lumine.config.set("breadcrumbs.onlyWithPath", false);
    expect(view.element.hidden).toBe(true);

    lumine.config.set("breadcrumbs.showUnsavedEditors", true);
    expect(view.element.hidden).toBe(false);
    expect(view.element.querySelector(".breadcrumbs-path").textContent).toBe("untitled");

    untitledEditor.destroy();
    editor = savedEditor;
  });
  it("clears a current null symbol tree while retaining the file path", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await waitForFrames(() => view.element.querySelector(".breadcrumbs-symbol"), {
      description: "the initial symbol path to render",
    });
    const filePath = view.fileContent.textContent;
    registry.tree = null;
    registry.invalidate(editor);
    await view.symbolRefresh.promise;
    expect(view.symbolTree).toBeNull();
    expect(view.element.querySelectorAll(".breadcrumbs-symbol").length).toBe(0);
    expect(view.fileContent.textContent).toBe(filePath);
    expect(view.element.hidden).toBe(false);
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
    expect(view.symbolTree).toBe(registry.tree);
    expect(view.element.querySelector(".breadcrumbs-symbol")).not.toBeNull();
  });

  it("keeps symbol crumbs stable and interactive during a quick refresh", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    const tree = view.symbolTree;
    const symbols = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    const replacement = [
      {
        ...tree[0],
        name: "Updated",
        children: [{ ...tree[0].children[0], name: "updated" }],
      },
    ];
    const symbolReplacement = spyOn(view.symbolContent, "replaceChildren").and.callThrough();
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = installClock();
    try {
      const pending = view.invalidateSymbols();
      clock.tick(199);
      expect(view.symbolTree).toBe(tree);
      expect(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"))).toEqual(symbols);
      expect(symbolReplacement).not.toHaveBeenCalled();
      symbols[1].click();
      expect(editor.getCursorBufferPosition().isEqual([2, 2])).toBe(true);

      complete(replacement);
      await pending;
      expect(view.symbolTree).toBe(replacement);
      expect(symbolReplacement).toHaveBeenCalledTimes(1);
      expect(
        Array.from(
          view.element.querySelectorAll(".breadcrumbs-symbol"),
          (item) => item.textContent,
        ),
      ).toEqual(["Updated", "updated"]);
      clock.tick(1);
      expect(view.symbolTree).toBe(replacement);
      expect(symbolReplacement).toHaveBeenCalledTimes(1);
      expect(view.symbolRefresh).toBeNull();
    } finally {
      clock.uninstall();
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
    expect(view.symbolContent.textContent).toBe("Second scope");
    expect(view.symbolRefresh).toBe(request);
    editor.setCursorBufferPosition([3, 0]);
    expect(
      Array.from(view.symbolContent.querySelectorAll("button"), (item) => item.textContent),
    ).toEqual(["Outer", "inner"]);
    complete(registry.tree);
    await pending;
  });

  it("reuses unchanged crumbs while updating navigation to the replacement coordinates", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    const buttons = Array.from(view.symbolContent.querySelectorAll("button"));
    const replace = spyOn(view.symbolContent, "replaceChildren").and.callThrough();
    const replacement = makeRegistry().tree;
    replacement[0].position = new Point(1, 0);
    registry.tree = replacement;
    await view.invalidateSymbols();
    expect(replace).not.toHaveBeenCalled();
    expect(Array.from(view.symbolContent.querySelectorAll("button"))).toEqual(buttons);
    buttons[0].click();
    expect(editor.getCursorBufferPosition().isEqual([1, 0])).toBe(true);
  });

  it("cancels index preparation after an edit and ignores its late completion", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    const previous = view.symbolTree;
    const symbols = Array.from(view.symbolContent.children);
    const SymbolPath = require("../lib/symbol-path");
    let complete;
    let signal;
    spyOn(SymbolPath, "prepare").and.callFake((_tree, options) => {
      signal = options.signal;
      return new Promise((resolve) => (complete = resolve));
    });
    registry.tree = makeRegistry().tree;
    const pending = view.invalidateSymbols();
    await Promise.resolve();
    expect(signal.aborted).toBe(false);
    editor.insertText("x");
    expect(signal.aborted).toBe(true);
    complete();
    await pending;
    expect(view.symbolTree).toBe(previous);
    expect(Array.from(view.symbolContent.children)).toEqual(symbols);
  });

  it("retains interactive symbols throughout a slow replacement request", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    const filePath = view.fileContent.textContent;
    const symbols = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = installClock();
    try {
      const pending = view.invalidateSymbols();
      clock.tick(199);
      expect(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"))).toEqual(symbols);
      clock.tick(5000);
      expect(view.symbolTree).toBe(registry.tree);
      expect(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"))).toEqual(symbols);
      expect(view.fileContent.textContent).toBe(filePath);
      expect(view.element.hidden).toBe(false);

      complete(registry.tree);
      await pending;
      expect(view.symbolTree).toBe(registry.tree);
      expect(view.element.querySelectorAll(".breadcrumbs-symbol").length).toBe(2);
      expect(view.fileContent.textContent).toBe(filePath);
    } finally {
      clock.uninstall();
    }
  });

  it("applies an authoritative empty replacement tree", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    registry.getFileSymbolTree = async () => [];
    await view.invalidateSymbols();
    expect(view.symbolTree).toEqual([]);
    expect(view.element.querySelectorAll(".breadcrumbs-symbol").length).toBe(0);
    expect(view.symbolRefresh).toBeNull();
  });

  it("accepts symbols when only the editor display changed during a request", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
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
    expect(view.symbolTree).toBe(replacement);
    expect(view.element.querySelector(".breadcrumbs-symbol").textContent).toBe("Updated");
    expect(view.symbolRefresh).toBeNull();
  });

  it("keeps the displayed generation until the newest replacement finishes", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    const tree = view.symbolTree;
    const pending = [];
    registry.getFileSymbolTree = () => new Promise((resolve) => pending.push(resolve));
    const clock = installClock();
    try {
      const previous = view.invalidateSymbols();
      clock.tick(100);
      const current = view.invalidateSymbols();
      clock.tick(100);
      pending[0](null);
      await previous;
      expect(view.symbolTree).toBe(tree);
      expect(view.element.querySelector(".breadcrumbs-symbol")).not.toBeNull();
      clock.tick(99);
      expect(view.symbolTree).toBe(tree);
      clock.tick(1);
      expect(view.symbolTree).toBe(tree);
      pending[1](tree);
      await current;
      expect(view.symbolTree).toBe(tree);
    } finally {
      clock.uninstall();
    }
  });

  it("discards ranges returned after the buffer changed during a request", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    const tree = view.symbolTree;
    const symbols = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = installClock();
    try {
      const pending = view.invalidateSymbols();
      editor.insertText("\n");
      complete([{ ...tree[0], name: "Obsolete" }]);
      await pending;
      expect(view.symbolTree).toBe(tree);
      expect(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"))).toEqual(symbols);
      clock.tick(200);
      expect(view.symbolTree).toBe(tree);
      expect(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"))).toEqual(symbols);
      expect(view.element.querySelector(".breadcrumbs-path")).not.toBeNull();
    } finally {
      clock.uninstall();
    }
  });

  it("cancels a replacement request when symbols are disabled", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = installClock();
    try {
      const pending = view.invalidateSymbols();
      lumine.config.set("breadcrumbs.symbolPath", "off");
      expect(view.symbolRefresh).toBeNull();
      expect(view.element.querySelector(".breadcrumbs-symbol")).toBeNull();
      complete(registry.tree);
      await pending;
      clock.tick(200);
      expect(view.element.querySelector(".breadcrumbs-symbol")).toBeNull();
    } finally {
      clock.uninstall();
    }
  });

  it("retains the pending replacement through unrelated file-path settings", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    const symbols = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"));
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const pending = view.invalidateSymbols();
    const request = view.symbolRefresh;
    lumine.config.set("breadcrumbs.hideSingleProjectRoot", false);
    expect(view.symbolRefresh).toBe(request);
    expect(Array.from(view.element.querySelectorAll(".breadcrumbs-symbol"))).toEqual(symbols);
    complete(registry.tree);
    await pending;
    expect(view.symbolRefresh).toBeNull();
  });

  it("cancels a replacement when switching to a different pane item", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = installClock();
    try {
      const pending = view.invalidateSymbols();
      const item = makePaneItem({ title: "Preview", filePath: defaultFile });
      paneItems.push(item);
      pane.addItem(item);
      pane.activateItem(item);
      expect(view.symbolRefresh).toBeNull();
      complete(registry.tree);
      await pending;
      clock.tick(200);
      expect(view.item).toBe(item);
      expect(view.element.querySelector(".breadcrumbs-symbol")).toBeNull();
      expect(view.element.querySelector(".breadcrumbs-path").textContent).toBe("package.json");
    } finally {
      clock.uninstall();
    }
  });

  it("does not let an old request clear another registry's symbols", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    editor.setCursorBufferPosition([3, 0]);
    await view.symbolRefresh.promise;
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = installClock();
    try {
      const pending = view.invalidateSymbols();
      registryDisposable.dispose();
      const replacement = makeRegistry();
      replacement.tree[0].name = "Replacement";
      registryDisposable = main.consumeSymbolRegistry(replacement);
      await view.symbolRefresh.promise;
      expect(view.symbolRefresh).toBeNull();
      complete(null);
      await pending;
      clock.tick(200);
      expect(view.symbolTree).toBe(replacement.tree);
      expect(view.element.querySelector(".breadcrumbs-symbol").textContent).toBe("Replacement");
    } finally {
      clock.uninstall();
    }
  });

  it("cancels a replacement when the pane view is destroyed", async () => {
    const registry = makeRegistry();
    registryDisposable = main.consumeSymbolRegistry(registry);
    await view.symbolRefresh.promise;
    let complete;
    registry.getFileSymbolTree = () => new Promise((resolve) => (complete = resolve));
    const clock = installClock();
    try {
      const pending = view.invalidateSymbols();
      view.destroy();
      const render = spyOn(view, "render").and.callThrough();
      expect(view.symbolRefresh).toBeNull();
      complete(registry.tree);
      await pending;
      clock.tick(200);
      expect(render).not.toHaveBeenCalled();
      expect(view.element.isConnected).toBe(false);
    } finally {
      clock.uninstall();
    }
  });
});
