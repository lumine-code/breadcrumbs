const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "breadcrumbs",
      tips: ["Breadcrumbs show the active item path and text-editor symbols above each pane."],
    };
  },

  registry: null,

  activate() {
    const owner = {
      registries: [],
      creating: false,
      treeSelection: new ServiceSelection({
        onDidChange: () => this.controller?.refreshTreeSelection(),
      }),
    };
    const subscriptions = new CompositeDisposable(owner.treeSelection);
    this.owner = owner;
    this.subscriptions = subscriptions;
    const retain = (resource) => {
      if (this.owner === owner) subscriptions.add(resource);
      else resource.dispose();
    };
    retain(
      lumine.commands.add("lumine-workspace", {
        "breadcrumbs:toggle": {
          description: "Show or hide breadcrumbs above pane items.",
          didDispatch: () => {
            if (this.owner !== owner) return;
            const enabled = lumine.config.get("breadcrumbs.enabled");
            lumine.config.set("breadcrumbs.enabled", !enabled);
          },
        },
      }),
    );
    // Breadcrumbs show paths for every pane item with a path, not only text
    // editors. Image editors and other custom pane items do not trigger the
    // text-editor hook, so initialize the controller when the first pane
    // item is used instead.
    if (this.owner === owner) {
      retain(
        lumine.hooks.on("core:pane-item-used", () => {
          if (this.owner === owner) this.ensureController();
        }),
      );
    }
  },

  deactivate() {
    const subscriptions = this.subscriptions;
    const controller = this.controller;
    const owner = this.owner;
    this.owner = null;
    this.subscriptions = null;
    this.controller = null;
    this.registry = null;
    if (owner) {
      for (const edge of owner.registries) edge.value = null;
      owner.registries.length = 0;
    }
    subscriptions?.dispose();
    controller?.destroy();
  },

  ensureController() {
    if (this.controller) return this.controller;
    const owner = this.owner;
    if (!owner || owner.creating) return null;
    const BreadcrumbsController = require("./breadcrumbs-controller");
    owner.creating = true;
    let controller;
    try {
      controller = new BreadcrumbsController(owner.treeSelection);
      if (this.owner !== owner) {
        controller.destroy();
        return null;
      }
      this.controller = controller;
      controller.setRegistry(this.registry);
      return this.owner === owner && this.controller === controller ? controller : null;
    } finally {
      owner.creating = false;
    }
  },

  get treeView() {
    return this.owner?.treeSelection.current ?? null;
  },

  consumeTreeViewSelection(service, delivery) {
    return this.owner?.treeSelection.add(service, delivery) ?? new Disposable();
  },

  consumeSymbolRegistry(value) {
    const owner = this.owner;
    if (!owner) return new Disposable();
    const edges = owner.registries;
    const edge = { value };
    edges.push(edge);
    this.registry = value;
    this.controller?.setRegistry(value);
    return new Disposable(() => {
      edge.value = null;
      if (this.owner !== owner) return;
      const index = edges.indexOf(edge);
      if (index === -1) return;
      edges.splice(index, 1);
      const current = edges.at(-1)?.value ?? null;
      this.registry = current;
      this.controller?.setRegistry(current);
    });
  },
};
