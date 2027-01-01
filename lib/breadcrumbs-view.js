const { AnimationFrame, CompositeDisposable, Disposable } = require("lumine");
const PathSegments = require("./path-segments");
const SymbolPath = require("./symbol-path");

const EMPTY_SEGMENTS = Object.freeze([]);
const GRAMMAR_SCOPED_SETTINGS = ["enabled", "filePath", "symbolPath"];
const SOURCE_CHANGE_GRACE_MS = 200;
const SELECTION_SETTLE_MS = 160;

function iconTargetForSymbol(symbol) {
  const explicit = symbol.icon;
  if (explicit?.startsWith("type-")) {
    return { kind: explicit.slice("type-".length), context: "breadcrumbs" };
  }
  if (explicit) {
    const name = explicit.startsWith("icon-") ? explicit.slice("icon-".length) : explicit;
    return { name, context: "breadcrumbs" };
  }
  const kind = symbol.tag ?? symbol.kind;
  return kind ? { kind, context: "breadcrumbs" } : { name: "code", context: "breadcrumbs" };
}

function trimCrumbs(crumbs, keep = 0) {
  while (crumbs.length > keep) {
    const { element, separator, disposables } = crumbs.pop();
    separator?.remove();
    element.remove();
    disposables.dispose();
  }
}

function sameFileSegment(left, right) {
  return (
    left.label === right.label &&
    left.path === right.path &&
    left.directory === right.directory &&
    left.project === right.project &&
    left.iconName === right.iconName
  );
}

function sameSymbolIcon(left, right) {
  return left.icon === right.icon && left.tag === right.tag && left.kind === right.kind;
}

module.exports = class BreadcrumbsView {
  constructor(pane, { config, registry, treeSelection }) {
    this.pane = pane;
    this.config = config;
    this.registry = registry;
    this.treeSelection = treeSelection;
    this.item = null;
    this.editor = null;
    this.symbolTree = null;
    this.localSymbols = null;
    this.symbolRefresh = null;
    this.preservedSymbolSegments = null;
    this.retrySymbolsAfterRefresh = false;
    this.cursorNullRetriesRemaining = 1;
    this.cachedFileSegments = null;
    this.cachedLastFileSegments = null;
    this.scrollFrame = new AnimationFrame();
    this.scrollMeasurement = null;
    this.overflowWidth = 0;
    this.selectionSpace = null;
    this.pendingCursorRender = null;
    this.scrolling = false;
    this.generation = 0;
    this.destroyed = false;
    this.itemSubscriptions = null;
    this.fileCrumbs = [];
    this.symbolCrumbs = [];
    this.subscriptions = new CompositeDisposable(this.scrollFrame);
    this.renderedFiles = null;
    this.renderedFileOptions = null;
    this.renderedSymbols = null;
    this.renderedSymbolOptions = null;

    const document = pane.getElement().ownerDocument;
    this.element = document.createElement("div");
    this.element.className = "breadcrumbs";
    this.element.setAttribute("data-scrollbar", "none");
    this.element.setAttribute("role", "navigation");
    this.element.setAttribute("aria-label", "Breadcrumbs");
    this.content = document.createElement("div");
    this.content.className = "breadcrumbs-content";
    this.fileContent = document.createElement("span");
    this.fileContent.className = "breadcrumbs-files";
    this.symbolContent = document.createElement("span");
    this.symbolContent.className = "breadcrumbs-symbols";
    this.content.append(this.fileContent, this.symbolContent);
    this.viewport = document.createElement("div");
    this.viewport.className = "breadcrumbs-viewport";
    this.viewport.appendChild(this.content);
    this.element.appendChild(this.viewport);

    this.subscriptions.add(
      pane.onDidChangeWindow(() => {
        this.releaseSelectionSpace();
        this.overflowWidth = 0;
        if (this.scrollFrame.pending || this.scrollMeasurement) this.scheduleScrollToEnd();
      }),
      pane.observeActiveItem((item) => this.setItem(item)),
    );
  }

  setItem(item) {
    if (this.destroyed || item === this.item) return;
    const editor = lumine.workspace.isTextEditor(item) ? item : null;

    this.resetSymbolSource();
    this.itemSubscriptions?.dispose();
    this.itemSubscriptions = null;
    this.item = item ?? null;
    this.editor = editor;
    this.config = this.configForItem();
    this.clearFileSegmentCache();
    this.symbolTree = this.canLoadSymbols() ? this.peekSymbolTree() : null;
    this.updateAttachment();
    this.configureItemSubscriptions();

    if (this.canLoadSymbols()) this.refreshSymbols();
    this.render();
  }

  configForItem() {
    const config = { ...lumine.config.get("breadcrumbs") };
    if (!this.item) return config;

    let scope = null;
    if (typeof this.item.getRootScopeDescriptor === "function") {
      scope = this.item.getRootScopeDescriptor();
    } else if (typeof this.item.getGrammar === "function") {
      const scopeName = this.item.getGrammar()?.scopeName;
      if (scopeName) scope = [scopeName];
    }
    if (!scope) return config;
    for (const setting of GRAMMAR_SCOPED_SETTINGS) {
      config[setting] = lumine.config.get(`breadcrumbs.${setting}`, { scope });
    }
    return config;
  }

  refreshConfig() {
    if (this.destroyed) return;
    this.setConfig(this.configForItem());
  }

  updateAttachment() {
    if (this.destroyed) return;
    if (!this.item) {
      this.element.remove();
      return;
    }
    const paneElement = this.pane.getElement();
    const itemViews = paneElement.querySelector(":scope > .item-views");
    if (
      this.element.parentElement !== paneElement ||
      this.element.nextElementSibling !== itemViews
    ) {
      paneElement.insertBefore(this.element, itemViews);
    }
  }

  setConfig(config) {
    if (this.destroyed) return;
    const couldLoadSymbols = this.canLoadSymbols();
    const wasTrackingFilePath = this.config?.enabled !== false && this.config?.filePath !== "off";
    const projectRootVisibilityChanged =
      this.config?.hideSingleProjectRoot !== config?.hideSingleProjectRoot;
    const iconVisibilityChanged = this.config?.icons !== config?.icons;
    if (this.config?.symbolPath !== config?.symbolPath) this.preservedSymbolSegments = null;
    this.config = config;
    const canLoadSymbols = this.canLoadSymbols();
    const isTrackingFilePath = this.config?.enabled !== false && this.config?.filePath !== "off";

    if (!canLoadSymbols && couldLoadSymbols) this.resetSymbolSource();
    else if (!canLoadSymbols) this.resetSymbolRetry();
    if (canLoadSymbols && !couldLoadSymbols) {
      this.resetSymbolRetry();
      this.symbolTree = this.peekSymbolTree();
    }
    if (
      projectRootVisibilityChanged ||
      iconVisibilityChanged ||
      (isTrackingFilePath && !wasTrackingFilePath)
    ) {
      this.clearFileSegmentCache();
    }

    this.configureItemSubscriptions();
    this.render();
    if (canLoadSymbols && !couldLoadSymbols) this.refreshSymbols();
  }

  setRegistry(registry) {
    if (this.destroyed || registry === this.registry) return;
    this.resetSymbolSource();
    this.registry = registry;
    this.symbolTree = this.canLoadSymbols() ? this.peekSymbolTree() : null;
    this.configureItemSubscriptions();
    this.render();
    if (this.canLoadSymbols()) this.refreshSymbols();
  }

  get canRevealPath() {
    return typeof this.treeSelection?.current?.revealPath === "function";
  }

  invalidateFilePath() {
    if (this.destroyed) return;
    this.clearFileSegmentCache();
    // Saving an untitled editor can make a symbol-only bar visible. Only
    // change cursor subscriptions when crossing that visibility boundary.
    if (
      this.editor &&
      this.config?.enabled !== false &&
      this.config?.showUnsavedEditors === false &&
      this.element.hidden === this.canShowForItem()
    ) {
      this.resetSymbolSource();
      this.symbolTree = this.canLoadSymbols() ? this.peekSymbolTree() : null;
      this.configureItemSubscriptions();
      if (this.canLoadSymbols()) this.refreshSymbols();
    }
    this.render();
  }

  canLoadSymbols() {
    return Boolean(
      !this.destroyed &&
      this.editor &&
      this.editor.getGrammar?.() !== lumine.grammars.nullGrammar &&
      this.registry &&
      this.config?.enabled !== false &&
      this.config?.symbolPath !== "off" &&
      (this.config?.showUnsavedEditors !== false || this.editor.getPath()),
    );
  }

  peekSymbolTree() {
    const tree = this.registry?.peekFileSymbolTree?.(this.editor) ?? null;
    return SymbolPath.isPrepared(tree) ? tree : null;
  }

  configureItemSubscriptions() {
    this.itemSubscriptions?.dispose();
    this.itemSubscriptions = null;
    this.releaseSelectionSpace();
    this.scrolling = false;
    if (this.destroyed || !this.item) return;

    const subscriptions = [];
    this.addItemSubscription(subscriptions, "onDidChangeGrammar", () => {
      if (this.destroyed) return;
      this.resetSymbolSource();
      this.symbolTree = this.canLoadSymbols() ? this.peekSymbolTree() : null;
      this.refreshConfig();
      if (this.canLoadSymbols()) this.refreshSymbols();
    });
    if (this.config?.enabled !== false) {
      this.addItemSubscription(subscriptions, "onDidChangePath", () => this.invalidateFilePath());
    }
    if (this.config?.enabled !== false && this.config?.filePath !== "off") {
      this.addItemSubscription(subscriptions, "onDidChangeTitle", () => this.invalidateFilePath());
      if (this.config?.icons !== false) {
        this.addItemSubscription(subscriptions, "onDidChangeIcon", () => this.invalidateFilePath());
      }
    }
    if (this.config?.enabled !== false && this.canLoadSymbols()) {
      const { editor } = this;
      const element = editor.getElement();
      // Follow the displayed head, including selection previews, while
      // retaining the reason for a committed cursor movement.
      let last = editor.getDisplayCursorBufferPosition();
      const follow = (textChanged) => {
        if (this.editor !== editor || editor.isDestroyed() || !editor.getCursorCount()) return;
        const position = editor.getDisplayCursorBufferPosition();
        if (last.isEqual(position)) return;
        last = position;
        this.didChangeCursorPosition(textChanged);
      };
      subscriptions.push(
        element.onDidStartScrollAnimation(() => {
          this.scrolling = true;
        }),
        element.onDidEndScrollAnimation(() => {
          this.scrolling = false;
          this.settleSelectionSpace();
        }),
        editor.onDidChangeSelectionPreview(() => follow(false)),
        editor.onDidChangeSelectionSet(({ textChanged }) => follow(textChanged)),
      );
    }
    this.itemSubscriptions = new CompositeDisposable(...subscriptions);
  }

  addItemSubscription(subscriptions, method, callback) {
    if (typeof this.item?.[method] !== "function") return;
    const disposable = this.item[method](callback);
    if (Disposable.isDisposable(disposable)) {
      subscriptions.push(disposable);
    } else {
      console.warn(`breadcrumbs: ${method} did not return a Disposable`, this.item);
    }
  }

  didChangeCursorPosition(textChanged) {
    if (this.destroyed) return;
    this.preservedSymbolSegments = null;
    if (textChanged && this.registry?.getFileSymbolPath) {
      // The registry tracks existing tree coordinates and invalidates after
      // typing settles. Asking for an uncached path here can start a full
      // server request for every key.
      this.pendingCursorRefresh = null;
      this.retireSymbolRefresh();
      if (this.symbolTree === null) return;
    }
    if (this.symbolTree === null) {
      if (this.pendingCursorRefresh) return;
      const cached = this.peekSymbolTree();
      if (cached !== null) {
        this.clearSourceChange();
        this.symbolTree = cached;
        this.localSymbols = null;
        this.resetSymbolRetry();
      } else if (this.localSymbols || this.symbolRefresh?.position) {
        this.scheduleCursorRefresh();
        return;
      } else {
        this.retrySymbolsForCursor();
      }
    } else if (this.symbolRefresh?.position) this.scheduleCursorRefresh();
    if (!this.scrolling || !this.editor.hasNonEmptySelection()) return this.render();

    // The editor still has to measure the new selection in this scroll
    // callback. Publish the last path before paint without dirtying that read.
    if (this.pendingCursorRender) return;
    const pending = (this.pendingCursorRender = {});
    queueMicrotask(() => {
      if (this.pendingCursorRender === pending) this.render();
    });
  }

  scheduleCursorRefresh() {
    // A selection command may publish several intermediate cursor positions.
    // Abort the obsolete request now, then ask for the final position once.
    const pending = (this.pendingCursorRefresh = {});
    this.retireSymbolRefresh();
    queueMicrotask(() => {
      if (this.pendingCursorRefresh === pending) this.refreshSymbols();
    });
  }

  async refreshSymbols({ force = false } = {}) {
    this.pendingCursorRefresh = null;
    if (!this.canLoadSymbols()) return null;
    if (force || this.sourceId === undefined) this.checkSourceChange();

    const editor = this.editor;
    const registry = this.registry;
    const position =
      typeof registry.getFileSymbolPath === "function"
        ? editor.getDisplayCursorBufferPosition()
        : null;
    if (
      !force &&
      this.symbolRefresh?.editor === editor &&
      this.symbolRefresh?.registry === registry &&
      (!position || (this.symbolRefresh.position && position.isEqual(this.symbolRefresh.position)))
    ) {
      return this.symbolRefresh.promise;
    }

    this.retireSymbolRefresh();
    const generation = ++this.generation;
    const controller = new AbortController();
    const buffer = editor.getBuffer();
    const revision = position && buffer.getTextRevision();
    const request = { editor, registry, position, promise: null, changes: null, controller };
    let bufferChanged = false;
    const changes = buffer.onDidChangeText(() => {
      bufferChanged = true;
      controller.abort();
    });
    request.changes = changes;
    this.symbolRefresh = request;
    const load = async () => {
      let tree;
      let path;
      try {
        if (position) {
          const result = await registry.getFileSymbolPath(editor, position, {
            signal: controller.signal,
          });
          tree = result?.tree ?? null;
          path = result?.path;
        } else {
          tree = await registry.getFileSymbolTree(editor);
        }
        if (controller.signal.aborted) return tree;
        if (tree !== null) await SymbolPath.prepare(tree, { signal: controller.signal });
      } catch (error) {
        if (
          !controller.signal.aborted &&
          generation === this.generation &&
          this.canLoadSymbols() &&
          !bufferChanged
        ) {
          console.error("breadcrumbs: failed to load symbols", error);
          this.recordNullSymbolResult();
          this.render();
        }
        return null;
      }
      if (
        controller.signal.aborted ||
        generation !== this.generation ||
        editor !== this.editor ||
        registry !== this.registry ||
        !this.canLoadSymbols() ||
        bufferChanged
      ) {
        return tree;
      }

      this.clearSourceChange();
      this.preservedSymbolSegments = null;
      if (path) {
        this.resetSymbolRetry();
        this.symbolTree = null;
        this.localSymbols = { path, revision };
      } else if (tree === null) {
        this.recordNullSymbolResult();
      } else {
        this.resetSymbolRetry();
        this.symbolTree = tree;
        this.localSymbols = null;
      }
      this.render();
      return path ?? tree;
    };

    request.promise = load().finally(() => {
      request.changes?.dispose();
      request.changes = null;
      if (this.symbolRefresh !== request) return;
      this.symbolRefresh = null;
      if (this.retrySymbolsAfterRefresh && this.symbolTree === null && !this.localSymbols) {
        this.retrySymbolsAfterRefresh = false;
        this.retrySymbolsForCursor();
      }
    });
    return request.promise;
  }

  retrySymbolsForCursor() {
    if (!this.canLoadSymbols() || this.symbolTree !== null || this.localSymbols) return;
    if (this.cursorNullRetriesRemaining <= 0) return;
    if (this.symbolRefresh) {
      this.retrySymbolsAfterRefresh = true;
      return;
    }
    this.cursorNullRetriesRemaining--;
    this.refreshSymbols();
  }

  recordNullSymbolResult() {
    this.clearSourceChange();
    this.preservedSymbolSegments = null;
    // Clear the previous generation's ranges without negatively caching this
    // request: a cursor retry or provider invalidation can still recover.
    this.symbolTree = null;
    this.localSymbols = null;
  }

  checkSourceChange() {
    const sourceId = this.registry.getDocumentSourceState?.(this.editor)?.sourceId ?? null;
    if (sourceId === this.sourceId) return;
    const previous = this.sourceChange ? this.sourceChange.previous : this.sourceId;
    this.clearSourceChange();
    this.sourceId = sourceId;
    if (previous === undefined || previous === sourceId || (!this.symbolTree && !this.localSymbols))
      return;
    // Keep tracked ranges during edits. Only an explicit source switch can
    // leave another provider's symbols visible while its replacement loads.
    const change = (this.sourceChange = { previous });
    change.timer = setTimeout(() => {
      if (this.sourceChange !== change) return;
      this.recordNullSymbolResult();
      this.render();
    }, SOURCE_CHANGE_GRACE_MS);
  }

  clearSourceChange() {
    if (!this.sourceChange) return;
    clearTimeout(this.sourceChange.timer);
    this.sourceChange = null;
  }

  invalidateSymbols() {
    if (!this.canLoadSymbols()) return Promise.resolve(null);
    this.generation++;
    this.retireSymbolRefresh();
    this.resetSymbolRetry();
    this.preservedSymbolSegments = this.renderedSymbols;
    return this.refreshSymbols({ force: true });
  }

  resetSymbolRetry() {
    this.retrySymbolsAfterRefresh = false;
    this.cursorNullRetriesRemaining = 1;
  }

  resetSymbolSource() {
    this.releaseSelectionSpace();
    this.overflowWidth = 0;
    this.clearSourceChange();
    this.sourceId = undefined;
    this.pendingCursorRefresh = null;
    this.symbolTree = null;
    this.preservedSymbolSegments = null;
    this.localSymbols = null;
    this.generation++;
    this.retireSymbolRefresh();
    this.resetSymbolRetry();
  }

  retireSymbolRefresh() {
    const request = this.symbolRefresh;
    this.symbolRefresh = null;
    if (!request) return;
    request.controller.abort();
    const changes = request.changes;
    request.changes = null;
    changes?.dispose();
  }

  fileSegments() {
    if (!this.item || this.config?.filePath === "off") return EMPTY_SEGMENTS;
    if (!this.cachedFileSegments) {
      this.cachedFileSegments = PathSegments.forItem(this.item, {
        hideSingleProjectRoot: this.config?.hideSingleProjectRoot !== false,
        titleFallback: true,
      });
      this.cachedLastFileSegments = this.cachedFileSegments.slice(-1);
    }
    return this.config?.filePath === "last" ? this.cachedLastFileSegments : this.cachedFileSegments;
  }

  clearFileSegmentCache() {
    this.cachedFileSegments = null;
    this.cachedLastFileSegments = null;
  }

  canShowForItem() {
    if (this.item?.getPath?.()) return true;
    if (this.editor) return this.config?.showUnsavedEditors !== false;
    return this.config?.onlyWithPath === false;
  }

  symbolSegments() {
    if (!this.editor || this.config?.symbolPath === "off") {
      return EMPTY_SEGMENTS;
    }
    if (this.preservedSymbolSegments !== null) return this.preservedSymbolSegments;
    if (this.localSymbols) {
      const { path } = this.localSymbols;
      return this.config?.symbolPath === "last" ? path.slice(-1) : path;
    }
    if (!this.symbolTree) return EMPTY_SEGMENTS;
    const position = this.editor.getDisplayCursorBufferPosition();
    return this.config?.symbolPath === "last"
      ? SymbolPath.lastForPosition(this.symbolTree, position)
      : SymbolPath.forPosition(this.symbolTree, position);
  }

  render() {
    this.pendingCursorRender = null;
    if (this.destroyed) return;
    if (this.config?.enabled === false || !this.item || !this.canShowForItem()) {
      this.element.hidden = true;
      this.clearRenderedContent();
      this.cancelScrollToEnd();
      return;
    }

    const files = this.fileSegments();
    const symbols = this.symbolSegments();
    const icons = this.config?.icons !== false;
    let contentChanged = false;

    const fileOptions = { icons, canReveal: this.canRevealPath };
    const reuseFiles =
      this.renderedFileOptions?.icons === fileOptions.icons &&
      this.renderedFileOptions.canReveal === fileOptions.canReveal;
    if (!reuseFiles || this.renderedFiles !== files) {
      contentChanged = this.renderFiles(files, reuseFiles);
      this.renderedFiles = files;
      this.renderedFileOptions = fileOptions;
    }
    const filesChanged = contentChanged;

    const symbolOptions = { icons, hasFiles: files.length > 0 };
    const reuseSymbols =
      this.renderedSymbolOptions?.icons === icons &&
      this.renderedSymbolOptions.hasFiles === symbolOptions.hasFiles;
    if (!reuseSymbols || this.renderedSymbols !== symbols) {
      if (this.renderSymbols(symbols, symbolOptions.hasFiles, reuseSymbols)) contentChanged = true;
      this.renderedSymbolOptions = symbolOptions;
      this.renderedSymbols = symbols;
    }

    this.element.hidden = false;
    if (files.length === 0 && symbols.length === 0) this.cancelScrollToEnd();
    else if (contentChanged) {
      if (
        !filesChanged &&
        (this.selectionSpace || (this.scrolling && this.overflowWidth)) &&
        this.editor?.hasNonEmptySelection()
      )
        this.holdSelectionSpace();
      else this.releaseSelectionSpace();
      this.scheduleScrollToEnd();
    }
  }

  renderFiles(files, reuse) {
    // Adjacent tabs commonly differ only in the file name. Keep the shared
    // folders, including their icon subscriptions, focus and click targets.
    let keep = 0;
    if (reuse) {
      while (
        keep < files.length &&
        keep < this.fileCrumbs.length &&
        sameFileSegment(this.renderedFiles[keep], files[keep])
      )
        keep++;
      if (keep === files.length && keep === this.fileCrumbs.length) return false;
    }
    trimCrumbs(this.fileCrumbs, keep);
    this.appendCrumbs(this.fileContent, this.fileCrumbs, files, this.createPathCrumb);
    return true;
  }

  renderSymbols(symbols, hasFiles, reuse) {
    // Entering or leaving a nested scope must not detach a focused parent.
    // A replacement tree can also change the destination without changing
    // the label. Retarget every retained button before exposing its children.
    let keep = 0;
    let changed = false;
    while (reuse && keep < symbols.length && keep < this.symbolCrumbs.length) {
      const { element } = this.symbolCrumbs[keep];
      const previous = element.breadcrumbsSymbol;
      const symbol = symbols[keep];
      if (!sameSymbolIcon(previous, symbol)) break;
      if (previous.name !== symbol.name) {
        const label = element.querySelector(".breadcrumbs-label");
        if (label.firstChild) label.firstChild.data = symbol.name;
        else label.textContent = symbol.name;
        changed = true;
      }
      element.breadcrumbsSymbol = symbol;
      keep++;
    }
    if (keep === symbols.length && keep === this.symbolCrumbs.length) return changed;
    trimCrumbs(this.symbolCrumbs, keep);
    this.appendCrumbs(
      this.symbolContent,
      this.symbolCrumbs,
      symbols,
      this.createSymbolCrumb,
      hasFiles,
    );
    return true;
  }

  appendCrumbs(container, crumbs, items, create, hasPrefix = false) {
    if (crumbs.length === items.length) return;
    const fragment = this.element.ownerDocument.createDocumentFragment();
    for (let index = crumbs.length; index < items.length; index++) {
      const disposables = new CompositeDisposable();
      const element = create.call(this, items[index], disposables);
      if (this.destroyed) {
        disposables.dispose();
        return;
      }
      const separator = hasPrefix || index > 0 ? this.createSeparator() : null;
      crumbs.push({ element, separator, disposables });
      if (separator) fragment.appendChild(separator);
      fragment.appendChild(element);
    }
    container.appendChild(fragment);
  }

  clearRenderedContent() {
    if (
      this.renderedFiles === null &&
      this.renderedSymbols === null &&
      this.fileContent.childNodes.length === 0 &&
      this.symbolContent.childNodes.length === 0
    ) {
      return;
    }
    trimCrumbs(this.fileCrumbs);
    trimCrumbs(this.symbolCrumbs);
    this.invalidateRenderedModels();
  }

  invalidateRenderedModels() {
    this.renderedFiles = null;
    this.renderedFileOptions = null;
    this.renderedSymbols = null;
    this.renderedSymbolOptions = null;
  }

  createSeparator() {
    const separator = this.element.ownerDocument.createElement("span");
    separator.className = "breadcrumbs-separator icon-chevron-right";
    separator.setAttribute("aria-hidden", "true");
    return separator;
  }

  createPathCrumb(segment, disposables) {
    const clickable = segment.project && segment.path && this.canRevealPath;
    const element = this.element.ownerDocument.createElement(clickable ? "button" : "span");
    element.className = "breadcrumbs-crumb breadcrumbs-path";
    if (clickable) {
      element.type = "button";
      element.addEventListener("click", () => {
        if (this.fileContent.contains(element)) this.revealPath(segment.path);
      });
    }
    const iconTarget = segment.path
      ? {
          path: segment.path,
          context: "breadcrumbs",
          hints: { directory: segment.directory },
        }
      : { name: segment.iconName, context: "breadcrumbs" };
    this.appendIcon(element, iconTarget, disposables);
    this.appendLabel(element, segment.label);
    return element;
  }

  createSymbolCrumb(symbol, disposables) {
    const element = this.element.ownerDocument.createElement("button");
    element.type = "button";
    element.className = "breadcrumbs-crumb breadcrumbs-symbol";
    element.breadcrumbsSymbol = symbol;
    element.addEventListener("click", () => {
      // A command can click before the scroll callback returns. Resolve the
      // current destination and ignore buttons retired by the new path.
      if (this.pendingCursorRender) this.render();
      if (this.symbolContent.contains(element)) this.revealSymbol(element.breadcrumbsSymbol);
    });
    this.appendIcon(element, iconTargetForSymbol(symbol), disposables);
    this.appendLabel(element, symbol.name);
    return element;
  }

  appendIcon(element, target, disposables) {
    if (this.config?.icons === false || (!target.path && !target.kind && !target.name)) return;
    const icon = this.element.ownerDocument.createElement("span");
    icon.className = "breadcrumbs-icon";
    element.appendChild(icon);
    disposables.add(lumine.icons.applyTo(icon, target, { setData: false }));
  }

  appendLabel(element, label) {
    const text = this.element.ownerDocument.createElement("span");
    text.className = "breadcrumbs-label";
    text.textContent = label;
    element.appendChild(text);
  }

  revealSymbol(symbol) {
    if (this.destroyed || !this.editor || !symbol?.position) return;
    if (
      this.localSymbols?.path.includes(symbol) &&
      this.localSymbols.revision !== this.editor.getBuffer().getTextRevision()
    )
      return;
    this.editor.setCursorBufferPosition(symbol.position, { autoscroll: false });
    this.editor.scrollToZone();
    lumine.views.getView(this.editor)?.focus();
  }

  revealPath(filePath) {
    if (this.destroyed) return Promise.resolve();
    let result;
    try {
      result = this.treeSelection?.current?.revealPath?.(filePath, { show: true });
    } catch (error) {
      this.warnRevealFailure(filePath, error);
      return Promise.resolve();
    }
    return Promise.resolve(result).catch((error) => this.warnRevealFailure(filePath, error));
  }

  warnRevealFailure(filePath, error) {
    const reason = error instanceof Error ? error.message : String(error ?? "unknown error");
    console.warn(`breadcrumbs: could not reveal ${filePath}: ${reason}`);
  }

  // Crossing in and out of a nested symbol can move the entire file path
  // sideways on every wheel pulse. Keep the widest recent extent while the
  // labels and their click targets continue to follow the selection.
  holdSelectionSpace() {
    if (!this.selectionSpace) {
      const element = this.element.ownerDocument.createElement("div");
      element.className = "breadcrumbs-selection-space";
      element.setAttribute("aria-hidden", "true");
      this.viewport.appendChild(element);
      this.selectionSpace = { element, width: 0 };
    }
    const space = this.selectionSpace;
    if (space.width < this.overflowWidth) {
      space.width = this.overflowWidth;
      space.element.style.width = space.width + "px";
    }
    this.settleSelectionSpace();
  }

  settleSelectionSpace() {
    const space = this.selectionSpace;
    if (!space) return;
    clearTimeout(space.timer);
    // Precision devices can end a scroll animation after each pulse.
    if (!this.scrolling) {
      space.timer = setTimeout(() => {
        if (space === this.selectionSpace && !this.scrolling) this.releaseSelectionSpace();
      }, SELECTION_SETTLE_MS);
    }
  }

  releaseSelectionSpace() {
    const space = this.selectionSpace;
    if (!space) return;
    this.selectionSpace = null;
    clearTimeout(space.timer);
    space.element.remove();
  }

  cancelScrollToEnd() {
    this.releaseSelectionSpace();
    this.overflowWidth = 0;
    this.scrollFrame.cancel();
    this.scrollMeasurement?.observer.disconnect();
    this.scrollMeasurement = null;
  }

  scheduleScrollToEnd() {
    const owner = this.element.ownerDocument.defaultView;
    // Another label may arrive between the animation callback and layout.
    // The pending observer in this window will already see its final width.
    if (this.scrollMeasurement?.owner === owner) return;
    if (this.scrollMeasurement) this.cancelScrollToEnd();
    this.scrollFrame.schedule(owner, () => {
      // DOM adoption may precede the pane's committed window change.
      if (this.element.ownerDocument.defaultView !== owner) return this.scheduleScrollToEnd();
      if (!this.element.isConnected || this.element.hidden) return;

      // Reading scrollWidth in the frame callback forces layout of the
      // editor, too. Observe once after layout, even for equal-width labels.
      const observer = new owner.ResizeObserver(() => {
        observer.disconnect();
        if (this.scrollMeasurement?.observer !== observer) return;
        this.scrollMeasurement = null;
        if (this.element.ownerDocument.defaultView !== owner) return this.scheduleScrollToEnd();
        if (!this.element.isConnected || this.element.hidden) return;
        const width = this.viewport.scrollWidth;
        const visible = this.viewport.clientWidth;
        const natural = this.selectionSpace ? this.content.scrollWidth : width;
        this.overflowWidth = natural > visible ? natural : 0;
        // A very long child must never leave the parent offscreen. Let
        // Chromium clamp the offset as soon as the spare width disappears.
        if (width <= visible || width - natural > visible / 3) {
          if (this.overflowWidth) this.viewport.scrollLeft = natural;
          this.releaseSelectionSpace();
          return;
        }
        this.viewport.scrollLeft = width;
      });
      this.scrollMeasurement = { owner, observer };
      observer.observe(this.viewport);
    });
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pendingCursorRender = null;
    this.cancelScrollToEnd();
    this.resetSymbolSource();
    this.itemSubscriptions?.dispose();
    this.itemSubscriptions = null;
    trimCrumbs(this.fileCrumbs);
    trimCrumbs(this.symbolCrumbs);
    this.subscriptions.dispose();
    this.element.remove();
    this.item = null;
    this.editor = null;
    this.registry = null;
    this.treeSelection = null;
    this.pane = null;
  }
};
