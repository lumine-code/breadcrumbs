const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const packagePath = (name) => {
  const sibling = path.resolve(__dirname, "../..", "..", name);
  return fs.existsSync(sibling) ? sibling : name;
};

describe("breadcrumbs real symbol registry integration", () => {
  let editor;
  let view;
  let registry;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    for (const name of ["language-javascript", "symbol", "symbol-tree-sitter"]) {
      await lumine.packages.activatePackage(packagePath(name));
    }
    const pack = await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    registry = lumine.packages.getActivePackage("symbol").mainModule.provideSymbolRegistry();
    editor = await lumine.workspace.open(path.resolve(__dirname, "../..", "package.json"));
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    editor.setText("class Outer {\n  inner() {\n    return 1;\n  }\n}\nfunction after() {}\n");
    await editor.whenGrammarSettled();
    await registry.getFileSymbolTree(editor);
    const pane = lumine.workspace.getCenter().getActivePane();
    view = pack.mainModule.ensureController().views.get(pane);
    editor.setCursorBufferPosition([2, 6]);
    await waitForFrames(() => names().includes("inner"), {
      description: "parsed symbols to reach the consumer through ServiceHub",
    });
  });

  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("language-text");
    for (const name of [
      "breadcrumbs",
      "symbol-tree-sitter",
      "symbol",
      "language-javascript",
      "language-text",
    ]) {
      await lumine.packages.deactivatePackage(name);
    }
  });

  function names() {
    return Array.from(
      view.element.querySelectorAll(".breadcrumbs-symbol"),
      (element) => element.textContent,
    );
  }

  it("navigates real symbols and retires a withdrawn provider generation", async () => {
    const inner = Array.from(view.element.querySelectorAll(".breadcrumbs-symbol")).find(
      (element) => element.textContent === "inner",
    );
    inner.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    assert.equal(editor.getCursorBufferPosition().isEqual([1, 2]), true);
    await lumine.packages.deactivatePackage("symbol-tree-sitter");
    await waitForFrames(() => names().length === 0, {
      description: "symbols from the withdrawn provider to disappear",
    });
    assert.notEqual(view.element.querySelector(".breadcrumbs-path"), null);
    assert.equal(view.element.hidden, false);
    await lumine.packages.activatePackage(packagePath("symbol-tree-sitter"));
    await registry.getFileSymbolTree(editor);
    editor.setCursorBufferPosition([2, 6]);
    await waitForFrames(() => names().includes("inner"), {
      description: "the replacement provider to restore symbols",
    });
  });

  it("refreshes unsaved edits and clears symbols for a grammar without tags", async () => {
    editor.setText(editor.getText().replace("inner", "updated"));
    await editor.whenGrammarSettled();
    await registry.getFileSymbolTree(editor);
    editor.setCursorBufferPosition([2, 6]);
    await waitForFrames(() => names().includes("updated"), {
      description: "unsaved symbols to replace the previous names",
    });
    assert.ok(!names().includes("inner"));
    await lumine.packages.activatePackage(packagePath("language-text"));
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    await editor.whenGrammarSettled();
    assert.deepEqual(await registry.getFileSymbolTree(editor), []);
    assert.equal(registry.getDocumentSourceState(editor).status, "ready");
    assert.equal(registry.getDocumentSourceState(editor).source.id, "symbol-tree-sitter");
    await waitForFrames(() => names().length === 0, {
      description: "a grammar without tags to clear the previous symbols",
    });
    assert.notEqual(view.element.querySelector(".breadcrumbs-path"), null);
    assert.equal(view.element.hidden, false);
  });

  it("uses tracked coordinates in the prepared index while a replacement is pending", async (t) => {
    const previousTree = view.symbolTree;
    const completions = [];
    const runtime = lumine.packages.getActivePackage("symbol").mainModule.registry;
    const pathLookup = typeof runtime.getFileSymbolPath === "function";
    t.mock.method(
      runtime,
      pathLookup ? "getFileSymbolPath" : "getFileSymbolTree",
      () => new Promise((resolve) => completions.push(resolve)),
    );
    editor.setCursorBufferPosition([0, 0]);
    editor.insertText("\n");
    editor.setCursorBufferPosition([3, 6]);
    assert.ok(names().includes("inner"));
    const pending = view.invalidateSymbols();
    const inner = Array.from(view.symbolContent.querySelectorAll("button")).find(
      (button) => button.textContent === "inner",
    );
    inner.click();
    assert.equal(editor.getCursorBufferPosition().isEqual([2, 2]), true);
    const latest = view.refreshSymbols();
    for (const complete of completions)
      complete(pathLookup ? { tree: previousTree } : previousTree);
    await pending;
    await latest;
    assert.ok(names().includes("inner"));
  });
});
