// HeadingsView against a mocked vscode API: folding, freshness, splits, state.
const test = require('node:test');
const assert = require('node:assert');
const { createVscode, makeTabGroups, makeDoc, makeEditor, makeContext, install } = require('./helpers/vscode-mock');

const vs = createVscode();
install(vs);
const { HeadingsView } = require('../extension.js');

const MD = [
  '# Shop', //            0
  'intro', //             1
  '## Home', //           2
  '### Toiletries', //    3  empty leaf: not foldable
  '### Vesterhavsgade', // 4
  '- lamp', //            5
  '## Tech', //           6
  '### Laptop', //        7
  '- mac', //             8
].join('\n');

function setup({ withView = true, text = MD } = {}) {
  vs.calls.length = 0;
  for (const k of Object.keys(vs.config)) delete vs.config[k];
  for (const k of Object.keys(vs.inspect)) delete vs.inspect[k];
  vs.window.tabGroups = makeTabGroups([], vs.calls);
  vs.workspace.textDocuments = [];
  const doc = makeDoc(text);
  const editor = makeEditor(doc, 1, 0);
  vs.window.visibleTextEditors = [editor];
  vs.window.activeTextEditor = editor;
  const context = makeContext();
  const view = new HeadingsView(context);
  const posted = [];
  if (withView) view.view = { webview: { postMessage: (m) => posted.push(m) } };
  view.setDocument(doc);
  vs.calls.length = 0;
  posted.length = 0;
  return { view, doc, editor, context, posted };
}

const id = (view, text) => view.flat.find((n) => n.text === text).id;
const folds = () => vs.calls.filter((c) => c[0] === 'editor.fold' || c[0] === 'editor.unfold');

test('foldTo(3) folds only headings that have a folding range', async () => {
  const { view } = setup();
  view.foldTo(3);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(folds(), [
    ['editor.unfold', { levels: 1, selectionLines: [0, 2, 6] }],
    ['editor.fold', { levels: 1, selectionLines: [4, 7] }], // not 3 (Toiletries)
  ]);
});

test('toggling an empty heading does nothing', async () => {
  const { view, posted } = setup();
  view.toggle(id(view, 'Toiletries'), undefined, true);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(folds(), []);
  assert.strictEqual(posted.length, 0);
});

test('toggle uses current lines when an edit is still debounced', async () => {
  const { view, doc } = setup();
  const laptop = id(view, 'Laptop');
  doc.edit('new first line\n' + MD); // everything moves down one line
  view.scheduleRebuild();
  view.toggle(laptop, false, true);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(folds(), [['editor.fold', { levels: 1, selectionLines: [8] }]]);
  assert.strictEqual(view.debounce, undefined);
});

test('split editor: folds in the document\'s own group, then refocuses the view', async () => {
  const { view, doc } = setup();
  const other = makeEditor(makeDoc('x', 'file:///other.ts'), 2);
  const mdEditor = makeEditor(doc, 1);
  vs.window.visibleTextEditors = [mdEditor, other];
  vs.window.activeTextEditor = other;
  view.toggle(id(view, 'Home'), false, true);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(vs.calls.map((c) => c.slice(0, 1).concat(c[0] === 'show' ? c.slice(1) : [])), [
    ['show', 1, true],
    ['show', 1, false],
    ['editor.fold'],
    ['markdownOutlineHeadingColors.headings.focus'],
  ]);
  assert.strictEqual(vs.window.visibleTextEditors.length, 2, 'no duplicate editor opened');
});

test('palette command works before the view is opened', async () => {
  const { view } = setup({ withView: false });
  view.foldTo(2);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(folds().map((c) => c[1].selectionLines), [[0], [2, 4, 6, 7]]);
  assert.ok(!vs.calls.some((c) => String(c[0]).endsWith('.focus')), 'no refocus for palette commands');
});

test('cursor entering a collapsed section expands and persists', () => {
  const { view, context, editor, posted } = setup();
  view.foldTo(2);
  posted.length = 0;
  editor.selection.active.line = 8; // inside "Laptop" under collapsed "Tech"
  view.onCursor(editor);
  assert.strictEqual(posted.length, 1);
  assert.strictEqual(posted[0].type, 'data');
  assert.ok(!posted[0].collapsed.includes(id(view, 'Tech')));
  assert.strictEqual(posted[0].level, null);
  const saved = context.workspaceState.data.collapsedByDoc['file:///notes/Shop.md'];
  assert.ok(!saved.collapsed.includes(id(view, 'Tech')));
});

test('cursor move without expansion sends a small cursor message', () => {
  const { view, editor, posted } = setup();
  editor.selection.active.line = 5;
  view.onCursor(editor);
  assert.deepStrictEqual(posted, [{ type: 'cursor', id: id(view, 'Vesterhavsgade') }]);
});

test('rebuild posts one message', () => {
  const { view, posted } = setup();
  view.rebuild();
  assert.strictEqual(posted.length, 1);
});

test('collapse state survives switching files', () => {
  const { view, doc } = setup();
  view.foldTo(2);
  view.setDocument(makeDoc('# Other\ntext', 'file:///other.md'));
  assert.strictEqual(view.collapsed.size, 0);
  view.setDocument(doc);
  assert.strictEqual(view.level, 2);
  assert.ok(view.collapsed.has(id(view, 'Home')));
});

test('follow cursor writes to the scope that sets it', async () => {
  const { setFollowCursor } = require('../extension.js');
  setup();
  await setFollowCursor(false);
  vs.inspect.followCursor = { workspaceValue: true };
  await setFollowCursor(true);
  const updates = vs.calls.filter((c) => c[0] === 'update').map((c) => c[3]);
  assert.deepStrictEqual(updates, [vs.ConfigurationTarget.Global, vs.ConfigurationTarget.Workspace]);
});

// ---------- preview ----------

/**
 * Show `doc` as a Markdown preview in `column`: no text editor for it is visible.
 * kind 'panel' is markdown.showPreview, 'editor' is Reopen Editor With > Markdown Preview.
 */
function preview(doc, column = 1, { sideBySide = false, kind = 'panel', locked = false, textTab = true } = {}) {
  const tab = kind === 'panel'
    ? { label: locked ? '[Preview] Shop.md' : 'Preview Shop.md', input: { viewType: 'mainThreadWebview-markdown.preview' } }
    : { label: 'Shop.md', input: { viewType: 'vscode.markdown.preview.editor', uri: doc.uri } };
  const text = { label: 'text', input: { uri: doc.uri } };
  const group = { viewColumn: column, activeTab: tab, tabs: textTab ? [text, tab] : [tab] };
  tab.group = group;
  text.group = group;
  vs.window.tabGroups = makeTabGroups([group], vs.calls);
  if (!sideBySide) {
    vs.window.visibleTextEditors = [];
    vs.window.activeTextEditor = undefined;
  }
}

const shows = () => vs.calls.filter((c) => c[0] === 'show');
const previews = () => vs.calls.filter((c) => c[0] === 'markdown.showPreview').map((c) => c[1].toString());

test('preview: a click scrolls the preview by heading id, no editor', async () => {
  const { view, doc } = setup();
  preview(doc);
  await view.reveal(view.node(id(view, 'Vesterhavsgade')));
  assert.deepStrictEqual(previews(), ['file:///notes/Shop.md#vesterhavsgade']);
  assert.deepStrictEqual(shows(), []);
});

test('preview: non-ASCII heading puts it at the source top, then shows the preview again', async () => {
  const { view, doc } = setup({ text: '# Shop\n## Æbler\n- grøn' });
  preview(doc, 2);
  const done = view.reveal(view.node(id(view, 'Æbler')));
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(shows(), [['show', 2, false]], 'source in the preview\'s group');
  assert.deepStrictEqual(previews(), [], 'waits for the editor to scroll');
  vs.window.scrollEditor(vs.window.activeTextEditor, 1);
  await done;
  assert.deepStrictEqual(previews(), ['file:///notes/Shop.md']);
  assert.strictEqual(vs.window.activeTextEditor.selection.active.line, 1);
});

test('preview outside the active editor\'s column falls back to the source route', async () => {
  const { view, doc } = setup();
  preview(doc, 2);
  const done = view.reveal(view.node(id(view, 'Tech')));
  await new Promise((r) => setImmediate(r));
  vs.window.scrollEditor(vs.window.activeTextEditor, 6);
  await done;
  assert.deepStrictEqual(previews(), ['file:///notes/Shop.md']);
});

test('side-by-side preview: a click still goes to the editor', async () => {
  const { view, doc } = setup();
  preview(doc, 2, { sideBySide: true });
  await view.reveal(view.node(id(view, 'Tech')));
  assert.deepStrictEqual(previews(), []);
  assert.strictEqual(shows().length, 1);
});

/** One group in `column` with a single text tab for `doc`, showing. */
function codeTab(doc, column = 1) {
  const text = { label: 'text', input: { uri: doc.uri } };
  const group = { viewColumn: column, activeTab: text, tabs: [text] };
  text.group = group;
  vs.window.tabGroups = makeTabGroups([group], vs.calls);
  return group;
}

test('toggle preview: code to preview in one tab, preview back to code in one tab', async () => {
  const { view, doc } = setup();
  codeTab(doc);
  await view.togglePreview();
  assert.deepStrictEqual(vs.calls.map((c) => c[0]), ['show', 'markdown.showPreview', 'closeTab']);
  vs.calls.length = 0;
  preview(doc, 2, { textTab: false });
  await view.togglePreview();
  assert.deepStrictEqual(vs.calls, [['show', 2, false], ['closeTab', 'Preview Shop.md']]);
  assert.deepStrictEqual(vs.window.tabGroups.all[0].tabs.map((t) => t.label), ['text']);
});

test('toggle preview: a dirty file is saved before its code tab closes', async () => {
  const { view, doc } = setup();
  codeTab(doc);
  doc.isDirty = true;
  await view.togglePreview();
  assert.strictEqual(doc.isDirty, false);
  assert.deepStrictEqual(vs.calls.filter((c) => c[0] === 'closeTab'), [['closeTab', 'text']]);
});

test('toggle preview: a code tab the group already has is shown, the preview closed, nothing moved', async () => {
  const { view, doc } = setup();
  preview(doc, 2);
  await view.togglePreview();
  assert.deepStrictEqual(vs.calls, [['show', 2, false], ['closeTab', 'Preview Shop.md']]);
});

test('closing the code tab under a preview keeps the outline on the file', async () => {
  const { makeDoc: mk } = require('./helpers/vscode-mock');
  const { view, doc } = setup();
  preview(doc, 1, { textTab: false });
  const fresh = mk(doc.text, doc.uri.toString());
  vs.workspace.textDocuments = [fresh];
  await view.onClosed(doc);
  assert.strictEqual(view.document, fresh);
  assert.strictEqual(view.flat.length, 6);
  assert.strictEqual(view.isPreviewing(), true);
});

test('closing a file with no preview clears the outline; a panel of it found later reopens it', async () => {
  const { makeDoc: mk } = require('./helpers/vscode-mock');
  const { view, doc } = setup();
  await view.onClosed(doc);
  assert.strictEqual(view.document, undefined);
  const fresh = mk(doc.text, doc.uri.toString());
  const panel = { label: 'Preview Shop.md', input: { viewType: 'mainThreadWebview-markdown.preview' } };
  const realOpen = vs.workspace.openTextDocument;
  vs.workspace.openTextDocument = async (uri) => (uri.toString() === doc.uri.toString() ? fresh : undefined);
  try {
    assert.strictEqual(await view.documentFor(panel), fresh);
  } finally {
    vs.workspace.openTextDocument = realOpen;
  }
});

test('preview mode reaches the view in data, then only on change', () => {
  const { view, doc, posted } = setup();
  view.rebuild();
  assert.strictEqual(posted[0].preview, false);
  posted.length = 0;
  view.syncPreview();
  assert.deepStrictEqual(posted, []);
  preview(doc);
  view.syncPreview();
  view.syncPreview();
  assert.deepStrictEqual(posted, [{ type: 'mode', preview: true }]);
});

test('a preview of another file does not count', () => {
  const { view, doc } = setup();
  preview(doc);
  vs.window.tabGroups.activeTabGroup.activeTab.label = 'Preview MyShop.md';
  assert.strictEqual(view.isPreviewing(), false);
});

test('preview editor: a click goes through the source, then reopens the preview editor', async () => {
  const { view, doc } = setup();
  preview(doc, 1, { kind: 'editor' });
  assert.strictEqual(view.isPreviewing(), true);
  const done = view.reveal(view.node(id(view, 'Tech')));
  await new Promise((r) => setImmediate(r));
  vs.window.scrollEditor(vs.window.activeTextEditor, 6);
  await done;
  const open = vs.calls.filter((c) => c[0] === 'vscode.openWith');
  assert.deepStrictEqual(open.map((c) => [c[1].toString(), c[2], c[3]]), [['file:///notes/Shop.md', 'vscode.markdown.preview.editor', 1]]);
  assert.deepStrictEqual(previews(), []);
});

test('preview editor: toggle swaps it for code in its group', async () => {
  const { view, doc } = setup();
  preview(doc, 2, { kind: 'editor', textTab: false });
  await view.togglePreview();
  assert.deepStrictEqual(vs.calls, [['show', 2, false], ['closeTab', 'Shop.md']]);
});

test('documentFor finds the file a preview tab shows', async () => {
  const { makeDoc: mk } = require('./helpers/vscode-mock');
  const { view, doc } = setup();
  const sell = mk('# Sell', 'file:///notes/Sell.md');
  vs.workspace.textDocuments = [doc, sell];
  const panel = { label: 'Preview Sell.md', input: { viewType: 'mainThreadWebview-markdown.preview' } };
  const editor = { label: 'Sell.md', input: { viewType: 'vscode.markdown.preview.editor', uri: sell.uri } };
  assert.strictEqual(await view.documentFor(panel), sell);
  assert.strictEqual(await view.documentFor(editor), sell);
  assert.strictEqual(await view.documentFor({ label: 'Sell.md', input: { uri: sell.uri } }), undefined, 'text tab');
});

test('previewOf reads the file name from a panel label', () => {
  const { previewOf } = require('../extension.js');
  const panel = (label) => previewOf({ label, input: { viewType: 'mainThreadWebview-markdown.preview' } });
  assert.strictEqual(panel('Preview My Note.md').name, 'My Note.md');
  assert.strictEqual(panel('[Preview] Shop.md').name, 'Shop.md');
});

test('two open files with the same name: a panel preview is not guessed', async () => {
  const { makeDoc: mk } = require('./helpers/vscode-mock');
  const { view, doc } = setup();
  const twin = mk('# Other shop', 'file:///elsewhere/Shop.md');
  vs.workspace.textDocuments = [doc, mk('', 'file:///notes/Shop.md#tech')];
  preview(doc);
  assert.strictEqual(view.isPreviewing(), true, 'a fragment copy of the same file is not a twin');
  vs.workspace.textDocuments = [doc, twin];
  assert.strictEqual(view.isPreviewing(), false);
  assert.strictEqual(await view.documentFor(vs.window.tabGroups.activeTabGroup.activeTab), undefined);
  await view.reveal(view.node(id(view, 'Tech')));
  assert.deepStrictEqual(previews(), [], 'falls back to the editor');
});

test('source route: no wait when the heading is already at the top, no button flicker', async () => {
  const { view, doc, posted } = setup();
  preview(doc, 2);
  const group = vs.window.tabGroups.all[0];
  const previewTab = group.activeTab;
  view.syncPreview();
  posted.length = 0;
  const realShow = vs.window.showTextDocument;
  const realExec = vs.commands.executeCommand;
  vs.window.showTextDocument = async function (...args) {
    const ed = await realShow.apply(this, args);
    view.syncPreview(); // VS Code reports the source as visible mid-flash
    return ed;
  };
  vs.commands.executeCommand = async function (...args) {
    if (args[0] === 'markdown.showPreview') { // the preview covers the source again
      vs.window.visibleTextEditors = [];
      group.activeTab = previewTab;
    }
    return realExec.apply(this, args);
  };
  try {
    await view.reveal(view.node(id(view, 'Shop'))); // line 0 is already the top line
  } finally {
    vs.window.showTextDocument = realShow;
    vs.commands.executeCommand = realExec;
  }
  assert.deepStrictEqual(previews(), ['file:///notes/Shop.md']);
  assert.deepStrictEqual(posted.filter((m) => m.type === 'mode'), []);
});

test('a heading with an invalid entity does not break the outline', () => {
  const { view, posted } = setup({ text: '# Bad &#x110000; entity\n## Fine' });
  view.rebuild();
  assert.strictEqual(posted[posted.length - 1].nodes.length, 1);
  assert.strictEqual(view.flat.length, 2);
});

const tick = () => new Promise((r) => setImmediate(r));

test('locked panel: scrolled by fragment, asked for as locked so no unlocked twin opens', async () => {
  const { view, doc } = setup();
  preview(doc, 1, { locked: true });
  await view.reveal(view.node(id(view, 'Tech')));
  const shown = vs.calls.filter((c) => c[0] === 'markdown.showPreview');
  assert.strictEqual(shown.length, 1);
  assert.strictEqual(shown[0][1].fragment, 'tech');
  assert.deepStrictEqual(shown[0][3], { locked: true });
  assert.deepStrictEqual(vs.calls.filter((c) => c[0] === 'show'), [], 'no pass through the source');
});

test('source route replaces the preview with a new one, closes a text tab it opened, keeps one that was there', async () => {
  const { view, doc } = setup();
  preview(doc, 1, { kind: 'editor', textTab: false });
  let done = view.reveal(view.node(id(view, 'Tech')));
  await tick();
  vs.window.scrollEditor(vs.window.activeTextEditor, 6);
  await done;
  assert.deepStrictEqual(vs.calls.filter((c) => c[0] === 'closeTab' || c[0] === 'vscode.openWith').map((c) => c.slice(0, 2)),
    [['closeTab', 'Shop.md'], ['vscode.openWith', doc.uri], ['closeTab', 'text']]);
  vs.calls.length = 0;
  preview(doc, 1, { kind: 'editor' });
  done = view.reveal(view.node(id(view, 'Home')));
  await tick();
  vs.window.scrollEditor(vs.window.activeTextEditor, 2);
  await done;
  assert.deepStrictEqual(vs.calls.filter((c) => c[0] === 'closeTab'), [['closeTab', 'Shop.md']]);
});

test('toggle from code returns to the preview editor the group has, not a new panel', async () => {
  const { view, doc, editor } = setup();
  preview(doc, 1, { kind: 'editor' });
  const group = vs.window.tabGroups.all[0];
  group.activeTab = group.tabs[0]; // the text tab is showing
  vs.window.visibleTextEditors = [editor];
  vs.window.activeTextEditor = editor;
  await view.togglePreview();
  assert.deepStrictEqual(previews(), []);
  assert.strictEqual(vs.calls.filter((c) => c[0] === 'vscode.openWith').length, 1);
});

test('fast path highlights the clicked heading', async () => {
  const { view, doc, posted } = setup();
  preview(doc);
  await view.reveal(view.node(id(view, 'Tech')));
  assert.deepStrictEqual(posted.filter((m) => m.type === 'cursor'), [{ type: 'cursor', id: id(view, 'Tech') }]);
});

test('sticky scroll: the reveal aims maxLineCount lines lower, so the heading ends up on top', async () => {
  const { view, doc } = setup();
  vs.config['stickyScroll.enabled'] = true;
  vs.config['stickyScroll.maxLineCount'] = 5;
  preview(doc, 2);
  const done = view.reveal(view.node(id(view, 'Home'))); // line 2, file has 9 lines
  await tick();
  const ed = vs.window.activeTextEditor;
  vs.window.scrollEditor(ed, 2);
  await done;
  assert.deepStrictEqual(ed.revealed, [7], 'line 2 + 5');
  assert.strictEqual(ed.selection.active.line, 2);
  assert.deepStrictEqual(previews(), ['file:///notes/Shop.md']);
});

test('sticky scroll: the aim is clamped to the last line', async () => {
  const { view, doc } = setup();
  vs.config['stickyScroll.enabled'] = true;
  vs.config['stickyScroll.maxLineCount'] = 5;
  preview(doc, 2);
  const done = view.reveal(view.node(id(view, 'Laptop'))); // line 7 of 9
  await tick();
  const ed = vs.window.activeTextEditor;
  vs.window.scrollEditor(ed, 7);
  await done;
  assert.deepStrictEqual(ed.revealed, [8]);
});

test('a click in code keeps revealMargin lines above the heading, cursor on the heading', async () => {
  const { view, editor } = setup();
  await view.reveal(view.node(id(view, 'Tech'))); // line 6
  assert.deepStrictEqual(editor.revealed, [4], 'default margin 2');
  assert.strictEqual(editor.selection.active.line, 6);
  vs.config.revealMargin = 0;
  await view.reveal(view.node(id(view, 'Home'))); // line 2
  vs.config.revealMargin = 5;
  await view.reveal(view.node(id(view, 'Home')));
  assert.deepStrictEqual(editor.revealed, [4, 2, 0], 'clamped at the first line');
});

// ---------- review fixes ----------

test('preview to code closes this file\'s preview, not a same-named one before it', async () => {
  const { makeDoc: mk } = require('./helpers/vscode-mock');
  const { view, doc } = setup();
  preview(doc, 1, { kind: 'editor', textTab: false });
  const group = vs.window.tabGroups.all[0];
  const other = mk('# Other', 'file:///elsewhere/Shop.md');
  const otherTab = { label: 'Shop.md', input: { viewType: 'vscode.markdown.preview.editor', uri: other.uri }, group };
  group.tabs.unshift(otherTab);
  await view.togglePreview();
  assert.deepStrictEqual(group.tabs.map((t) => t.input.uri.toString() + (t.input.viewType ? '*' : '')),
    ['file:///elsewhere/Shop.md*', 'file:///notes/Shop.md']);
});

test('reopening a file closed under its preview keeps folds and the highlighted heading', async () => {
  const { makeDoc: mk } = require('./helpers/vscode-mock');
  const { view, doc, posted } = setup();
  view.toggle(id(view, 'Tech'), false);
  view.setCursor(id(view, 'Home'));
  preview(doc, 1, { textTab: false });
  const fresh = mk(doc.text, doc.uri.toString());
  vs.workspace.textDocuments = [fresh];
  posted.length = 0;
  await view.onClosed(doc);
  assert.strictEqual(view.document, fresh);
  assert.strictEqual(view.cursorId, id(view, 'Home'));
  assert.deepStrictEqual(view.collapsedIds(), [id(view, 'Tech')]);
  assert.strictEqual(posted[posted.length - 1].scroll, false);
});

test('a file switched away from Markdown under its preview is not kept', async () => {
  const { view, doc } = setup();
  preview(doc, 1, { textTab: false });
  vs.workspace.textDocuments = [doc];
  doc.languageId = 'plaintext'; // openTextDocument hands back the same object
  await view.onClosed(doc);
  assert.strictEqual(view.document, undefined);
});

test('an untitled file is never reopened or remembered', async () => {
  const { makeDoc: mk } = require('./helpers/vscode-mock');
  const { view } = setup();
  const untitled = mk('# A', 'untitled:Untitled-1');
  untitled.isUntitled = true;
  view.setDocument(untitled);
  await view.onClosed(untitled);
  assert.strictEqual(view.document, undefined);
  assert.strictEqual(view.closedUri, undefined);
});

test('a closed file does not win a panel over another open file with its name', async () => {
  const { makeDoc: mk } = require('./helpers/vscode-mock');
  const { view, doc } = setup();
  await view.onClosed(doc); // no preview: cleared, remembered
  vs.workspace.textDocuments = [mk('# Other', 'file:///elsewhere/Shop.md')];
  const panel = { label: 'Preview Shop.md', input: { viewType: 'mainThreadWebview-markdown.preview' } };
  assert.strictEqual(await view.documentFor(panel), undefined);
});

test('toggle: an untitled file is not saved and keeps its code tab', async () => {
  const { makeDoc: mk } = require('./helpers/vscode-mock');
  const { view, editor } = setup();
  const untitled = mk('# A', 'untitled:Untitled-1');
  untitled.isUntitled = true;
  untitled.isDirty = true;
  editor.document = untitled;
  view.setDocument(untitled);
  codeTab(untitled);
  vs.calls.length = 0;
  await view.togglePreview();
  assert.strictEqual(untitled.isDirty, true);
  assert.deepStrictEqual(vs.calls.map((c) => c[0]), ['show', 'markdown.showPreview']);
});

test('toggle: a Reopen Editor With preview comes back as one, a locked panel locked', async () => {
  const { view, doc, editor } = setup();
  preview(doc, 1, { kind: 'editor', textTab: false });
  await view.togglePreview();
  vs.window.visibleTextEditors = [editor];
  vs.window.activeTextEditor = editor;
  vs.calls.length = 0;
  await view.togglePreview();
  assert.deepStrictEqual(vs.calls.filter((c) => c[0] === 'vscode.openWith').map((c) => c[2]), ['vscode.markdown.preview.editor']);
  assert.deepStrictEqual(previews(), []);

  preview(doc, 1, { locked: true, textTab: false });
  await view.togglePreview();
  vs.window.visibleTextEditors = [editor];
  vs.window.activeTextEditor = editor;
  vs.calls.length = 0;
  await view.togglePreview();
  assert.deepStrictEqual(vs.calls.filter((c) => /^markdown\./.test(c[0])).map((c) => [c[0], c[3]]),
    [['markdown.showPreview', { locked: true }]]);
});

test('toggle: a double click swaps once', async () => {
  const { view, doc } = setup();
  codeTab(doc);
  await Promise.all([view.togglePreview(), view.togglePreview()]);
  assert.strictEqual(previews().length, 1);
  assert.strictEqual(vs.calls.filter((c) => c[0] === 'closeTab').length, 1);
});

test('revealMargin is at most half the lines the editor shows', async () => {
  const { view, editor } = setup();
  vs.config.revealMargin = 15;
  editor.visibleRanges = [{ start: { line: 0 }, end: { line: 4 } }];
  await view.reveal(view.node(id(view, 'Laptop'))); // line 7
  assert.deepStrictEqual(editor.revealed, [5]);
});

/** Resolve once `ed` has been revealed `n` times. */
async function revealedTimes(ed, n) {
  while (ed.revealed.length < n) await new Promise((r) => setTimeout(r, 5));
}

test('sticky scroll: a reveal that stops short by fewer sticky lines is corrected until the heading is on top', async () => {
  const { view, doc } = setup();
  vs.config['stickyScroll.enabled'] = true;
  vs.config['stickyScroll.maxLineCount'] = 5;
  preview(doc, 2);
  const done = view.reveal(view.node(id(view, 'Home'))); // line 2
  await tick();
  const ed = vs.window.activeTextEditor;
  vs.window.scrollEditor(ed, 5); // only 2 sticky lines: aimed at 7, top is 5
  await revealedTimes(ed, 2);
  vs.window.scrollEditor(ed, 2);
  await done;
  assert.deepStrictEqual(ed.revealed, [7, 4]);
  assert.deepStrictEqual(view.lastFlash, { line: 2, top: 2 });
});

test('a restored scroll position far off is not taken for sticky lines: the same aim is tried again', async () => {
  const { view, doc } = setup();
  vs.config['stickyScroll.enabled'] = true;
  vs.config['stickyScroll.maxLineCount'] = 5;
  preview(doc, 2);
  const done = view.reveal(view.node(id(view, 'Tech'))); // line 6
  await tick();
  const ed = vs.window.activeTextEditor;
  vs.window.scrollEditor(ed, 0); // the tab's old position came back after the reveal
  await revealedTimes(ed, 2);
  vs.window.scrollEditor(ed, 6);
  await done;
  assert.deepStrictEqual(ed.revealed, [8, 8]);
});

test('locked panel outside the active column: passes through the source, then a new locked panel replaces it', async () => {
  const { view, doc } = setup();
  preview(doc, 2, { locked: true });
  const done = view.reveal(view.node(id(view, 'Tech')));
  await tick();
  vs.window.scrollEditor(vs.window.activeTextEditor, 6);
  await done;
  assert.deepStrictEqual(view.lastFlash, { line: 6, top: 6 });
  assert.deepStrictEqual(vs.calls.filter((c) => c[0] === 'closeTab'), [['closeTab', '[Preview] Shop.md']], 'the text tab that was there stays');
  const shown = vs.calls.filter((c) => c[0] === 'markdown.showPreview');
  assert.deepStrictEqual(shown.map((c) => [c[1].fragment, c[3]]), [['', { locked: true }]]);
});

test('the last tab of the document closed: the view empties, a tab left keeps it', async () => {
  const { view, doc, posted } = setup();
  const text = { label: 'text', input: { uri: doc.uri } };
  const group = { viewColumn: 1, activeTab: text, tabs: [text] };
  text.group = group;
  vs.window.tabGroups = makeTabGroups([group], vs.calls);
  assert.strictEqual(view.onTabsClosed(), false);
  assert.strictEqual(view.document, doc);
  group.tabs = [];
  group.activeTab = undefined;
  assert.strictEqual(view.onTabsClosed(), true);
  assert.strictEqual(view.document, undefined);
  assert.strictEqual(posted[posted.length - 1].docKey, null);
});

test('the last tab closing while the view swaps or passes through the source is not a close', async () => {
  const { view } = setup();
  view.flashing = 1;
  assert.strictEqual(view.onTabsClosed(), false);
  view.flashing = 0;
  view.toggling = Promise.resolve();
  assert.strictEqual(view.onTabsClosed(), false);
});
