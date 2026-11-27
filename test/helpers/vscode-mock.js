// Minimal stand-in for the `vscode` module: enough for HeadingsView and the
// webview HTML. Install with install() before requiring ../extension.js.
const Module = require('module');

function createVscode() {
  const calls = []; // executeCommand / showTextDocument / update calls, in order
  const config = {};
  const inspect = {};
  const rangeListeners = new Set();
  const vs = {
    calls,
    config,
    inspect,
    Uri: { joinPath: (base, ...parts) => [String(base), ...parts].join('/') },
    Position: class { constructor(line, character) { this.line = line; this.character = character; } },
    Selection: class { constructor(anchor, active) { this.anchor = anchor; this.active = active; } },
    Range: class { constructor(start, end) { this.start = start; this.end = end; } },
    TextEditorRevealType: { AtTop: 3 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    workspace: {
      textDocuments: [],
      async openTextDocument(uri) { return this.textDocuments.find((d) => d.uri.toString() === uri.toString()); },
      getConfiguration: () => ({
        get: (key, def) => (key in config ? config[key] : def),
        inspect: (key) => inspect[key],
        update: async (key, value, target) => {
          config[key] = value;
          calls.push(['update', key, value, target]);
        },
      }),
    },
    window: {
      activeTextEditor: undefined,
      visibleTextEditors: [],
      // Set by tests with makeTabGroups: { activeTabGroup, all: [{ viewColumn, activeTab, tabs }] }
      tabGroups: makeTabGroups([], calls),
      onDidChangeTextEditorVisibleRanges(fn) {
        rangeListeners.add(fn);
        return { dispose: () => rangeListeners.delete(fn) };
      },
      /** Fire a visible-ranges change: the editor now shows `line` at the top. */
      scrollEditor(editor, line) {
        editor.visibleRanges = [{ start: { line } }];
        for (const fn of [...rangeListeners]) fn({ textEditor: editor, visibleRanges: editor.visibleRanges });
      },
      async showTextDocument(doc, opts = {}) {
        calls.push(['show', opts.viewColumn, !!opts.preserveFocus]);
        let ed = this.visibleTextEditors.find((e) => e.document === doc && (opts.viewColumn === undefined || e.viewColumn === opts.viewColumn));
        if (!ed) {
          ed = makeEditor(doc, opts.viewColumn || 1);
          this.visibleTextEditors.push(ed);
        }
        if (!opts.preserveFocus || !this.activeTextEditor) this.activeTextEditor = ed;
        // The group showing it gets a text tab (if it has none) and makes it active.
        const group = this.tabGroups.all.find((g) => g.viewColumn === ed.viewColumn);
        if (group) {
          let tab = group.tabs.find((t) => t.input && t.input.uri === doc.uri && t.input.viewType === undefined);
          if (!tab) group.tabs.push(tab = { label: 'text', input: { uri: doc.uri }, group });
          if (!opts.preserveFocus) group.activeTab = tab;
        }
        return ed;
      },
    },
    commands: {
      async executeCommand(...args) {
        if (args[0] !== 'setContext') calls.push(args);
      },
    },
  };
  return vs;
}

/** Tab groups for the mock: `close` records ['closeTab', label] and removes the tab. */
function makeTabGroups(all, calls) {
  return {
    all,
    activeTabGroup: all[0],
    async close(tab) {
      calls.push(['closeTab', tab.label]);
      const group = all.find((g) => g.tabs.includes(tab));
      if (group) group.tabs.splice(group.tabs.indexOf(tab), 1);
      return true;
    },
  };
}

function makeUri(uri) {
  const [base, fragment = ''] = uri.split('#');
  return {
    path: base.replace(/^file:\/\//, ''),
    fragment,
    toString: () => uri,
    with: (change) => makeUri(`${base}${change.fragment ? `#${change.fragment}` : ''}`),
  };
}

function makeDoc(text, uri = 'file:///notes/Shop.md') {
  return {
    uri: makeUri(uri),
    languageId: 'markdown',
    version: 1,
    isDirty: false,
    text,
    getText() { return this.text; },
    get lineCount() { return this.text.split('\n').length; },
    edit(text) { this.text = text; this.version++; },
    async save() { this.isDirty = false; return true; },
  };
}

function makeEditor(document, viewColumn, line = 0) {
  return {
    document,
    viewColumn,
    selection: { active: { line } },
    visibleRanges: [{ start: { line: 0 } }],
    revealed: [], // start lines passed to revealRange
    revealRange(range) { this.revealed.push(range.start.line); },
  };
}

function makeContext() {
  const data = {};
  return {
    extensionUri: 'ext',
    workspaceState: {
      data,
      get: (k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d),
      update: async (k, v) => { data[k] = JSON.parse(JSON.stringify(v)); },
    },
  };
}

function install(vs) {
  const orig = Module._load;
  Module._load = function (req, ...rest) {
    return req === 'vscode' ? vs : orig.call(this, req, ...rest);
  };
}

module.exports = { createVscode, makeTabGroups, makeUri, makeDoc, makeEditor, makeContext, install };
