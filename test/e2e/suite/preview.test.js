// The Headings view against VS Code's real Markdown preview. The preview's own scroll position
// can't be read from here, so a pass through the source is checked by where the source's top
// line was (view.lastFlash) just before the preview came back: that line is what it follows.
const assert = require('assert');
const fs = require('fs');
const vscode = require('vscode');

const EXT = 'niklasbuhl.markdown-outline-heading-colors';
const VIEW = 'markdownOutlineHeadingColors.headings';
const PREVIEW_EDITOR = 'vscode.markdown.preview.editor';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uri = (name) => vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, name);

/** Poll until `cond()` is truthy; fail with `what` after `ms`. */
async function until(what, cond, ms = 8000) {
  const start = Date.now();
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** Tab labels per group, custom and webview tabs marked with *. */
const tabs = () => vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => t.label + (t.input && t.input.viewType ? '*' : '')));
const activeLabel = () => {
  const t = vscode.window.tabGroups.activeTabGroup.activeTab;
  return t && t.label;
};

async function closeAll() {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await until('all editors closed', () => vscode.window.tabGroups.all.every((g) => g.tabs.length === 0));
}

async function openText(name, column) {
  const doc = await vscode.workspace.openTextDocument(uri(name));
  return vscode.window.showTextDocument(doc, { viewColumn: column, preview: false });
}

suite(`Headings view in VS Code ${process.env.E2E_VERSION}, sticky scroll ${process.env.E2E_STICKY}`, () => {
  let view;
  const rejections = [];
  // VS Code 1.74's preview posts to a preview editor's webview after it was hidden; the rejection
  // starts in the workbench, not here (it stays when this extension catches all of its own).
  const theirs = (err) => /^Unknown webview handle:/.test(err && err.message);
  const onRejection = (err) => { if (!theirs(err)) rejections.push(err); };
  const node = (text) => view.flat.find((n) => n.text === text);
  const showing = (name) => view.docKey && view.docKey.endsWith(`/${name}`);

  suiteSetup(async () => {
    process.on('unhandledRejection', onRejection);
    const ext = vscode.extensions.getExtension(EXT);
    await ext.activate();
    view = ext.exports.view;
    await vscode.commands.executeCommand(`${VIEW}.focus`);
    await until('the webview', () => view.view);
  });

  suiteTeardown(() => process.off('unhandledRejection', onRejection));

  setup(closeAll);

  teardown(() => {
    assert.deepStrictEqual(rejections.map((e) => String(e && e.stack || e)), [], 'no unhandled rejections');
  });

  test('outline follows a code editor, and the webview renders it', async () => {
    await openText('Notes.md');
    await until('Notes.md in the view', () => showing('Notes.md') && view.flat.length === 9);
    await until('rows rendered', () => view.rendered > 0);
    assert.strictEqual(view.isPreviewing(), false);
  });

  test('outline follows a preview editor opened with no code editor', async () => {
    await openText('sub/README.md');
    await closeAll();
    await vscode.commands.executeCommand('vscode.openWith', uri('Notes.md'), PREVIEW_EDITOR);
    await until('Notes.md from the preview tab', () => showing('Notes.md') && view.isPreviewing());
  });

  test('outline stays on a panel preview after its code tab is closed', async () => {
    await openText('Notes.md');
    await until('Notes.md', () => showing('Notes.md'));
    await vscode.commands.executeCommand('markdown.showPreview', uri('Notes.md'));
    await until('panel preview', () => activeLabel() === 'Preview Notes.md' && view.isPreviewing());
    const group = vscode.window.tabGroups.activeTabGroup;
    await vscode.window.tabGroups.close(group.tabs.find((t) => t.label === 'Notes.md'), true);
    await until('code tab closed', () => JSON.stringify(tabs()) === JSON.stringify([['Preview Notes.md*']]));
    await sleep(1500); // a closed document reaches the extension host after the tab change
    // Whether or not VS Code closed the document: the outline is on a live copy of the file.
    await until('outline on an open Notes.md', () => showing('Notes.md') && !view.document.isClosed
      && vscode.workspace.textDocuments.includes(view.document));
    assert.strictEqual(view.flat.length, 9);
    assert.ok(view.isPreviewing());
    await view.reveal(node('Mid'));
    await sleep(300);
    assert.deepStrictEqual(tabs(), [['Preview Notes.md*']]);
    // Its last tab closed: the view empties at once, the document may stay open long after.
    await vscode.window.tabGroups.close(vscode.window.tabGroups.activeTabGroup.tabs[0], true);
    await until('view emptied', () => !view.document);
  });

  test('closing the last code tab empties the view, another open Markdown tab keeps it', async () => {
    await openText('Deep.md', vscode.ViewColumn.Two);
    await openText('Notes.md', vscode.ViewColumn.One);
    await until('Notes.md', () => showing('Notes.md'));
    const notes = vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label === 'Notes.md');
    await vscode.window.tabGroups.close(notes, true);
    await until('Deep.md, the active editor now', () => showing('Deep.md'));
    await vscode.window.tabGroups.close(vscode.window.tabGroups.all.find((g) => g.tabs.length).tabs[0], true);
    await until('view emptied', () => !view.document);
    await sleep(300);
    assert.strictEqual(view.docKey, null);
  });

  test('toggle: code and panel preview swap in one tab', async () => {
    await openText('sub/README.md');
    await openText('Notes.md');
    await openText('other/README.md');
    await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', 1);
    await until('Notes.md', () => showing('Notes.md') && activeLabel() === 'Notes.md');
    await view.togglePreview();
    await until('panel preview', () => activeLabel() === 'Preview Notes.md' && view.isPreviewing());
    assert.deepStrictEqual(tabs(), [['README.md', 'Preview Notes.md*', 'README.md']]);
    await view.togglePreview();
    await until('code', () => activeLabel() === 'Notes.md' && !view.isPreviewing());
    assert.deepStrictEqual(tabs(), [['README.md', 'Notes.md', 'README.md']]);
    await view.togglePreview();
    await until('panel preview again', () => view.isPreviewing());
    assert.deepStrictEqual(tabs(), [['README.md', 'Preview Notes.md*', 'README.md']]);
  });

  test('toggle: a dirty file is saved, then swapped', async () => {
    const file = uri('Dirty.md'); // its own file: Notes.md stays as the other tests expect it
    fs.writeFileSync(file.fsPath, '# Dirty\n\n## Soon\n');
    try {
      const editor = await openText('Dirty.md');
      await until('Dirty.md', () => showing('Dirty.md'));
      await editor.edit((e) => e.insert(new vscode.Position(3, 0), 'text\n'));
      assert.ok(editor.document.isDirty);
      await view.togglePreview();
      await until('panel preview', () => view.isPreviewing());
      assert.strictEqual(view.document.isDirty, false);
      assert.strictEqual(fs.readFileSync(file.fsPath, 'utf8'), '# Dirty\n\n## Soon\ntext\n');
      assert.deepStrictEqual(tabs(), [['Preview Dirty.md*']]);
    } finally {
      await closeAll();
      fs.unlinkSync(file.fsPath);
    }
  });

  test('toggle: a preview editor swaps to code and back to a preview editor, in one tab', async () => {
    await vscode.commands.executeCommand('vscode.openWith', uri('Notes.md'), PREVIEW_EDITOR);
    await until('preview editor', () => showing('Notes.md') && view.isPreviewing());
    await view.togglePreview();
    await until('code', () => !view.isPreviewing());
    assert.deepStrictEqual(tabs(), [['Notes.md']]);
    await view.togglePreview();
    await until('preview editor again', () => view.isPreviewing());
    assert.deepStrictEqual(tabs(), [['Notes.md*']]);
    assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab.input.viewType, PREVIEW_EDITOR);
  });

  test('panel, plain heading: scrolls by fragment, no tabs change, heading highlighted', async () => {
    await openText('Notes.md');
    await view.togglePreview();
    await until('panel preview', () => view.isPreviewing());
    const before = JSON.stringify(tabs());
    view.lastFlash = undefined;
    const mid = node('Mid');
    await view.reveal(mid);
    await sleep(300);
    assert.strictEqual(view.lastFlash, undefined, 'no pass through the source');
    assert.strictEqual(JSON.stringify(tabs()), before);
    assert.ok(view.isPreviewing());
    assert.strictEqual(view.cursorId, mid.id);
  });

  for (const heading of ['Æbler og pærer', '_private notes']) {
    test(`panel, "${heading}": passes through the source with the heading on top`, async () => {
      await openText('Notes.md');
      await view.togglePreview();
      await until('panel preview', () => view.isPreviewing());
      const before = JSON.stringify(tabs());
      const h = node(heading);
      await view.reveal(h);
      assert.deepStrictEqual(view.lastFlash, { line: h.line, top: h.line });
      await until('back in preview', () => view.isPreviewing());
      assert.strictEqual(JSON.stringify(tabs()), before);
    });
  }

  test('duplicate heading name nested in a quote: passes through the source', async () => {
    await openText('Notes.md');
    await view.togglePreview();
    await until('panel preview', () => view.isPreviewing());
    const quoted = node('Quoted');
    await view.reveal(quoted);
    assert.deepStrictEqual(view.lastFlash, { line: quoted.line, top: quoted.line });
  });

  test('heading near the end of the file: lands as close as the file allows', async () => {
    // A preview editor always passes through the source.
    await vscode.commands.executeCommand('vscode.openWith', uri('Notes.md'), PREVIEW_EDITOR);
    await until('preview editor', () => showing('Notes.md') && view.isPreviewing());
    const last = node('Last');
    await view.reveal(last);
    // A sticky-scroll reveal aims below the heading; at the end of the file there is nothing below.
    const short = process.env.E2E_STICKY === 'on' ? 5 : 0;
    assert.strictEqual(view.lastFlash.line, last.line);
    assert.ok(view.lastFlash.top <= last.line && view.lastFlash.top >= last.line - short, JSON.stringify(view.lastFlash));
    await until('back in preview', () => view.isPreviewing());
  });

  for (const heading of ['Two', 'Three', 'Four', 'Back']) {
    test(`nested heading "${heading}": the source's top line is exactly the heading, whatever sticky shows`, async () => {
      await vscode.commands.executeCommand('vscode.openWith', uri('Deep.md'), PREVIEW_EDITOR);
      await until('preview editor', () => showing('Deep.md') && view.isPreviewing());
      const h = node(heading);
      await view.reveal(h);
      assert.deepStrictEqual(view.lastFlash, { line: h.line, top: h.line });
      await until('back in preview', () => view.isPreviewing());
    });
  }

  for (const left of [0, 1]) {
    test(`passing through the source keeps the tab order, preview moved ${left} left of its code tab`, async () => {
      await openText('Deep.md');
      await openText('Notes.md');
      await vscode.commands.executeCommand('markdown.showPreview', uri('Notes.md'));
      await until('panel preview', () => showing('Notes.md') && view.isPreviewing());
      for (let i = 0; i < left; i++) await vscode.commands.executeCommand('workbench.action.moveEditorLeftInGroup');
      await sleep(200);
      const before = JSON.stringify(tabs());
      assert.strictEqual(tabs()[0].length, 3, before);
      const h = node('Æbler og pærer');
      await view.reveal(h);
      assert.deepStrictEqual(view.lastFlash, { line: h.line, top: h.line });
      await until('back in preview', () => view.isPreviewing());
      await sleep(300);
      assert.strictEqual(JSON.stringify(tabs()), before);
    });
  }

  test('preview editor with no code tab: the source tab opened for the flash is closed again', async () => {
    await vscode.commands.executeCommand('vscode.openWith', uri('Notes.md'), PREVIEW_EDITOR);
    await until('preview editor', () => showing('Notes.md') && view.isPreviewing());
    const end = node('End');
    await view.reveal(end);
    assert.deepStrictEqual(view.lastFlash, { line: end.line, top: end.line });
    await until('one tab left', () => JSON.stringify(tabs()) === JSON.stringify([['Notes.md*']]));
    assert.ok(view.isPreviewing());
  });

  test('locked panel: reused, never an unlocked twin', async () => {
    await openText('Notes.md');
    await view.togglePreview();
    await until('panel preview', () => view.isPreviewing());
    await vscode.commands.executeCommand('markdown.preview.toggleLock');
    await until('locked label', () => (activeLabel() || '').startsWith('['));
    const tech = view.flat.filter((n) => n.text === 'Tech')[1]; // the second Tech
    view.lastFlash = undefined;
    await view.reveal(tech);
    await sleep(300);
    assert.strictEqual(view.lastFlash, undefined, 'scrolled by fragment, no pass through the source');
    await until('locked preview active', () => (activeLabel() || '').startsWith('['));
    assert.deepStrictEqual(tabs(), [['[Preview] Notes.md*']]);
    await view.togglePreview();
    await until('code', () => !view.isPreviewing());
    assert.deepStrictEqual(tabs(), [['Notes.md']]);
    await view.togglePreview();
    await until('locked preview again', () => view.isPreviewing() && (activeLabel() || '').startsWith('['));
    assert.deepStrictEqual(tabs(), [['[Preview] Notes.md*']]);
  });

  test('panel in the second group: passes through the source there', async () => {
    await openText('Notes.md', vscode.ViewColumn.Two);
    await view.togglePreview();
    await until('panel preview in group 2', () => view.isPreviewing() && view.previewTab().group.viewColumn === 2);
    const mid = node('Mid');
    await view.reveal(mid);
    assert.deepStrictEqual(view.lastFlash, { line: mid.line, top: mid.line });
    await until('back in preview', () => view.isPreviewing());
    assert.strictEqual(vscode.window.tabGroups.all.filter((g) => g.tabs.length).length, 1, 'nothing opened in group 1');
  });

  test('side-by-side preview: a click goes to the code editor', async () => {
    await openText('Notes.md');
    await vscode.commands.executeCommand('markdown.showPreviewToSide');
    await until('preview beside', () => tabs().length === 2);
    assert.strictEqual(view.isPreviewing(), false);
    const editor = await until('code editor', () => vscode.window.visibleTextEditors.find((e) => e.document.uri.path.endsWith('/Notes.md')));
    await view.reveal(node('End'));
    await until('cursor on End', () => editor.selection.active.line === node('End').line);
  });

  test('two open README.md: a panel preview is not guessed', async () => {
    await openText('other/README.md');
    await openText('sub/README.md');
    await until('sub/README.md', () => showing('sub/README.md'));
    await view.togglePreview();
    await until('panel preview', () => activeLabel() === 'Preview README.md');
    await sleep(300);
    assert.strictEqual(view.isPreviewing(), false);
    await view.reveal(node('Alpha'));
    await until('code editor', () => activeLabel() === 'README.md');
  });

  test('preview of a deleted file: switching tabs keeps working', async () => {
    const gone = uri('Gone.md');
    fs.writeFileSync(gone.fsPath, '# Gone\n\n## Soon\n');
    await vscode.commands.executeCommand('vscode.openWith', gone, PREVIEW_EDITOR);
    await until('Gone.md', () => showing('Gone.md'));
    fs.unlinkSync(gone.fsPath);
    await openText('Notes.md');
    await until('Notes.md', () => showing('Notes.md'));
    await vscode.commands.executeCommand('workbench.action.previousEditor');
    await sleep(500);
    await openText('Notes.md');
    await until('Notes.md again', () => showing('Notes.md'));
  });
});
