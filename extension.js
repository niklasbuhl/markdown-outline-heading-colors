// Markdown Outline Heading Colors
// A Headings view for the active Markdown file with per-level color, size and
// weight. Native tree views only allow a label color, so the view is a webview
// (media/main.js renders it). Colors are theme colors
// (markdownOutlineHeadingColors.h1..h6), which VS Code exposes to the webview
// as CSS variables, so workbench.colorCustomizations still works.
//
// The extension owns all state (headings, collapsed set, fold level, cursor
// heading, preview mode). The webview renders it and sends intents:
//   ready | reveal {id} | toggle {id, open?} | foldTo {level} | togglePreview
// and reports rendered {rows} after each render (read by the e2e tests).
//
// Preview: when the file is shown in VS Code's Markdown preview (and not as
// text), reveal scrolls the preview instead of switching to the editor.

const vscode = require('vscode');
const { slugsByLine } = require('./slug');

const NS = 'markdownOutlineHeadingColors';
const VIEW_ID = `${NS}.headings`;
const STATE_KEY = 'collapsedByDoc';
const MAX_DOCS = 100;
const DEBOUNCE_MS = 250;
// VS Code's Markdown preview comes in two kinds. A panel (markdown.showPreview) has a
// webview input with no uri, labelled "Preview x.md". An editor (Reopen Editor With >
// Markdown Preview) has a custom input with the file's uri, labelled "x.md".
const PREVIEW_PANEL = /markdown\.preview$/;
const PREVIEW_EDITOR = 'vscode.markdown.preview.editor';

// ---------- parsing ----------

const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const BLANK = /^\s*$/;
const INDENTED = /^( {4,}|\t)/;
const BLOCK_START = /^ {0,3}(>|[-+*][ \t]|[-+*]$|\d{1,9}[.)]([ \t]|$)|<)/; // blockquote, list item, HTML
const THEMATIC = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const TAG = /(^|\s)#([\p{L}\p{N}_\-/]+)/gu;

/** Remove Foam #tags from a heading ("Art #wishlist" -> "Art"). Pure numbers ("Issue #123") stay. */
function stripTags(text) {
  return text
    .replace(TAG, (match, pre, tag) => (/^\d+$/.test(tag) ? match : pre))
    .replace(/\s+/g, ' ')
    .trim();
}

const CODE_SPAN = /(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)/y;
const LINK_DEF = /^ {0,3}\[([^\]^][^\]]*)\]:[ \t]*\S/gm;

/** Normalised reference label: case and runs of whitespace don't matter. */
const refLabel = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/** Labels of the link reference definitions (`[ref]: url`) in a document. */
function linkRefs(text) {
  const refs = new Set();
  for (const m of text.matchAll(LINK_DEF)) refs.add(refLabel(m[1]));
  return refs;
}

/** Index of the bracket closing the one at `open`, nested ones and escapes skipped; -1 if none. */
function closing(text, open, o, c) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === o) depth++;
    else if (text[i] === c && --depth === 0) return i;
  }
  return -1;
}

/** Index of the `)` ending a link destination and title opened at `open`; -1 if none. */
function destinationEnd(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if ((ch === '"' || ch === "'") && /\s/.test(text[i - 1])) quote = ch; // a title
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

/**
 * Show links as their text: `[Title](url)`, and with the document's reference definitions `refs`
 * also `[Title][ref]`, `[Title][]` and `[Title]`. Images, [[wikilinks]], footnotes, escaped
 * brackets, code spans and brackets that aren't links (`config[a][b]`) stay as they are.
 */
function stripLinks(text, refs) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') { out += text.slice(i, i + 2); i += 2; continue; }
    if (ch === '`') {
      CODE_SPAN.lastIndex = i;
      const m = CODE_SPAN.exec(text);
      const span = m ? m[0] : /^`+/.exec(text.slice(i))[0];
      out += span;
      i += span.length;
      continue;
    }
    if (ch === '[' && text[i - 1] !== '!' && text[i - 1] !== '[' && text[i + 1] !== '[' && text[i + 1] !== '^') {
      const close = closing(text, i, '[', ']');
      if (close > 0) {
        const inner = text.slice(i + 1, close);
        let end = -1;
        if (text[close + 1] === '(') {
          end = destinationEnd(text, close + 1);
        } else if (refs && text[close + 1] === '[') {
          const ref = closing(text, close + 1, '[', ']');
          if (ref > 0 && refs.has(refLabel(text.slice(close + 2, ref) || inner))) end = ref;
        } else if (refs && refs.has(refLabel(inner))) {
          end = close;
        }
        if (end > 0) {
          out += stripLinks(inner, refs);
          i = end + 1;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** Can this line be (part of) a paragraph, and so the text of a setext heading? */
function isParagraphLine(line) {
  return !BLANK.test(line)
    && !INDENTED.test(line)
    && !ATX.test(line)
    && !FENCE.test(line)
    && !BLOCK_START.test(line)
    && !THEMATIC.test(line);
}

/**
 * Parse ATX (`## x`) and setext (`x` + `===`/`---`) headings, skipping front
 * matter and fenced code. Each heading gets its section end (last non-blank
 * line before the next heading of the same or higher level) and `foldable`:
 * whether VS Code has a folding range starting at its line. Folding a line
 * with no range of its own folds the enclosing section instead, so callers
 * must skip non-foldable headings.
 * @returns {{level:number, text:string, line:number, end:number, foldable:boolean}[]}
 */
function parseHeadings(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let i = 0;

  // YAML front matter
  if (lines[0] !== undefined && /^---\s*$/.test(lines[0])) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(---|\.\.\.)\s*$/.test(lines[j])) { i = j + 1; break; }
    }
  }

  let fence = null; // { char, len }
  let paraStart = -1; // first line of the current paragraph, -1 if none
  for (; i < lines.length; i++) {
    const line = lines[i];
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1][0] === fence.char && f[1].length >= fence.len
        && BLANK.test(line.slice(line.indexOf(f[1]) + f[1].length))) {
        fence = null;
      }
      continue;
    }
    if (f) { fence = { char: f[1][0], len: f[1].length }; paraStart = -1; continue; }

    const m = ATX.exec(line);
    if (m) {
      out.push({ level: m[1].length, text: (m[2] || '').trim(), line: i });
      paraStart = -1;
      continue;
    }

    const s = paraStart >= 0 ? SETEXT.exec(line) : null;
    if (s) {
      const textLines = lines.slice(paraStart, i).map((l) => l.trim());
      out.push({ level: s[1][0] === '=' ? 1 : 2, text: textLines.join(' '), line: paraStart, lines: textLines.length });
      paraStart = -1;
      continue;
    }

    if (paraStart >= 0 && !BLANK.test(line) && INDENTED.test(line)) continue; // lazy continuation
    if (isParagraphLine(line)) {
      if (paraStart < 0) paraStart = i;
    } else {
      paraStart = -1;
    }
  }

  // Sections: a stack gives each heading its next same-or-higher heading.
  const stack = [];
  const close = (h, nextLine) => {
    let end = nextLine - 1;
    while (end > h.line && BLANK.test(lines[end])) end--;
    h.end = end;
    h.foldable = end > h.line;
  };
  for (const h of out) {
    while (stack.length && stack[stack.length - 1].level >= h.level) close(stack.pop(), h.line);
    stack.push(h);
  }
  while (stack.length) close(stack.pop(), lines.length);

  return out;
}

// ---------- tree ----------

class Heading {
  constructor(h, parent, id) {
    this.level = h.level;
    this.text = h.text;
    this.line = h.line;
    this.end = h.end;
    this.foldable = h.foldable;
    this.parent = parent;
    this.id = id;
    this.children = [];
  }
}

/** Nest flat headings by level. Ids are built from the heading path, so they survive edits elsewhere. */
function buildTree(flat, maxLevel) {
  const roots = [];
  const stack = [];
  const seen = new Map();
  for (const h of flat) {
    if (h.level > maxLevel) continue;
    while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
    const parent = stack[stack.length - 1];
    const base = `${parent ? parent.id : ''}/${h.level}:${h.text}`;
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    const node = new Heading(h, parent, `${base}#${n}`);
    (parent ? parent.children : roots).push(node);
    stack.push(node);
  }
  return roots;
}

/** Tree in document order. */
function flatten(roots) {
  const out = [];
  const walk = (nodes) => nodes.forEach((n) => { out.push(n); walk(n.children); });
  walk(roots);
  return out;
}

/** Plain data for the webview, with display text applied. */
function serialize(nodes, opts) {
  return nodes.map((n) => {
    let text = stripLinks(n.text, opts.refs);
    if (opts.hideTags) text = stripTags(text);
    if (opts.showHashes) text = `${'#'.repeat(n.level)} ${text}`;
    return {
      id: n.id,
      level: n.level,
      line: n.line,
      foldable: n.foldable,
      text: text || '(empty heading)',
      children: serialize(n.children, opts),
    };
  });
}

/** Deepest heading at or above `line` in a flat, line-ordered list. */
function headingAt(flat, line) {
  let hit;
  for (const n of flat) {
    if (n.line <= line) hit = n; else break;
  }
  return hit;
}

/**
 * Lines to fold and unfold to show headings down to `level` (0 = expand all).
 * Only foldable headings are included; see parseHeadings.
 */
function foldPlan(flat, level) {
  const fold = [];
  const unfold = [];
  const collapsed = new Set();
  for (const n of flat) {
    if (!n.foldable) continue;
    if (level && n.level >= level) {
      fold.push(n.line);
      collapsed.add(n.id);
    } else {
      unfold.push(n.line);
    }
  }
  return { fold, unfold, collapsed };
}

const basename = (uri) => uri.path.slice(uri.path.lastIndexOf('/') + 1);

/**
 * The Markdown preview a tab shows: { kind: 'editor', uri } or { kind: 'panel', name, locked },
 * else undefined.
 */
function previewOf(tab) {
  const input = tab && tab.input;
  if (!input || typeof input.viewType !== 'string') return undefined;
  if (input.viewType === PREVIEW_EDITOR && input.uri) return { kind: 'editor', uri: input.uri };
  // "Preview x.md", "[Preview] x.md" when locked, or a translation of the first word.
  if (PREVIEW_PANEL.test(input.viewType)) {
    return { kind: 'panel', name: tab.label.replace(/^(\[[^\]]*\]|\S+)\s+/, ''), locked: tab.label.startsWith('[') };
  }
  return undefined;
}

/** A plain text tab (no custom editor) for the document with this uri string. */
const isTextTab = (tab, key) => !!(tab && tab.input && tab.input.uri && tab.input.viewType === undefined
  && tab.input.uri.toString() === key);

function nonce() {
  let s = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

// ---------- view ----------

class HeadingsView {
  constructor(context) {
    this.context = context;
    this.extensionUri = context.extensionUri;
    this.view = undefined;
    this.document = undefined;
    this.version = -1; // document version the headings were parsed from
    this.roots = [];
    this.flat = [];
    this.byId = new Map();
    this.cursorId = undefined; // heading containing the cursor
    this.collapsed = new Set();
    this.level = null; // fold-bar level last applied, null after a manual fold
    this.debounce = undefined;
    this.slugs = new Map(); // heading line -> preview element id
    this.previewing = false; // last preview mode sent to the view
    this.flashing = 0; // reveals passing through the source; the mode is held meanwhile
    this.lastFlash = undefined; // { line, top } of the last pass through the source (e2e tests)
    this.rendered = undefined; // rows the webview last rendered (e2e tests)
    this.closedUri = undefined; // file of the document last closed with no preview left, see onClosed
    this.previewKinds = new Map(); // docKey -> { kind, locked } of a preview the toggle closed
    this.toggling = undefined; // the running togglePreview, so a double click runs it once
    this.store = { ...context.workspaceState.get(STATE_KEY, {}) }; // docKey -> { collapsed, level }
  }

  get docKey() {
    return this.document ? this.document.uri.toString() : null;
  }

  config() {
    return vscode.workspace.getConfiguration(NS);
  }

  // ----- webview -----

  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    const sub = view.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
    view.onDidDispose(() => {
      sub.dispose();
      this.view = undefined;
    });
  }

  html(webview, media) {
    const n = nonce();
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js'));
    const btn = (level, label, title) =>
      `<button type="button" data-level="${level}" title="${title}" aria-pressed="false">${label}</button>`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<style id="levels"></style>
</head>
<body>
<div id="levelbar" role="toolbar" aria-label="Fold to level" hidden>
${btn(1, '#', 'Fold to #')}${btn(2, '##', 'Fold to ##')}${btn(3, '###', 'Fold to ###')}${btn(0, 'All', 'Expand all')}
<button type="button" id="preview" data-action="preview" title="Show preview">Preview</button>
</div>
<div id="tree" role="tree" tabindex="0" aria-label="Headings Overview"></div>
<p id="empty" hidden></p>
<script nonce="${n}" src="${js}"></script>
</body>
</html>`;
  }

  onMessage(msg) {
    switch (msg && msg.type) {
      case 'ready':
        this.post(true);
        break;
      case 'reveal': {
        const node = this.node(msg.id);
        if (node) this.reveal(node).catch((err) => console.error(`[${NS}] reveal:`, err));
        break;
      }
      case 'rendered':
        this.rendered = Number(msg.rows);
        break;
      case 'togglePreview':
        this.togglePreview().catch((err) => console.error(`[${NS}] togglePreview:`, err));
        break;
      case 'toggle':
        this.toggle(msg.id, msg.open, true);
        break;
      case 'foldTo':
        this.foldTo(Number(msg.level) || 0, true);
        break;
    }
  }

  style() {
    const cfg = this.config();
    const six = (key, fallback) => {
      const v = cfg.get(key);
      return Array.isArray(v) && v.length === 6 && v.every((x) => typeof x === 'number') ? v : fallback;
    };
    return {
      sizes: six('fontSizes', [17, 15, 13, 13, 12, 12]),
      weights: six('fontWeights', [700, 700, 400, 400, 400, 400]),
      family: cfg.get('fontFamily', 'ui'),
      levelBar: cfg.get('showLevelBar', true),
      indent: cfg.get('indent', 12),
      followCursor: cfg.get('followCursor', true),
    };
  }

  /** Post to the webview. A view being disposed rejects; nothing is lost, it re-renders on ready. */
  send(msg) {
    if (!this.view) return;
    Promise.resolve(this.view.webview.postMessage(msg)).catch(() => {});
  }

  /** Send the full state. `scroll` asks the view to bring the cursor heading into view. */
  post(scroll = false) {
    if (!this.view) return;
    const cfg = this.config();
    if (!this.flashing) this.previewing = this.isPreviewing();
    this.send({
      type: 'data',
      docKey: this.docKey,
      nodes: serialize(this.roots, { hideTags: cfg.get('hideTags', true), showHashes: cfg.get('showHashes', false), refs: this.refs }),
      collapsed: this.collapsedIds(),
      level: this.level,
      cursorId: this.cursorId,
      style: this.style(),
      preview: this.previewing,
      scroll,
    });
  }

  // ----- state -----

  setDocument(doc) {
    this.document = doc;
    this.closedUri = undefined;
    const saved = doc ? this.store[this.docKey] : undefined;
    this.collapsed = new Set(saved ? saved.collapsed : []);
    this.level = saved && saved.level !== undefined ? saved.level : null;
    this.cursorId = undefined;
    this.rebuild(true);
  }

  save() {
    const key = this.docKey;
    if (!key) return;
    delete this.store[key]; // re-insert so key order tracks recency
    this.store[key] = {
      collapsed: this.collapsedIds(),
      level: this.level,
    };
    const keys = Object.keys(this.store);
    for (let i = 0; i < keys.length - MAX_DOCS; i++) delete this.store[keys[i]];
    this.context.workspaceState.update(STATE_KEY, this.store);
  }

  /** Collapsed ids that exist and can fold in the current parse. */
  collapsedIds() {
    return [...this.collapsed].filter((id) => {
      const n = this.byId.get(id);
      return n && n.foldable;
    });
  }

  scheduleRebuild() {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.rebuild(), DEBOUNCE_MS);
  }

  rebuild(scroll = false) {
    clearTimeout(this.debounce);
    this.debounce = undefined;
    const doc = this.document;
    const text = doc ? doc.getText() : '';
    const parsed = doc ? parseHeadings(text) : [];
    this.roots = buildTree(parsed, this.config().get('maxLevel', 6));
    this.refs = linkRefs(text);
    try {
      this.slugs = slugsByLine(parsed, text); // all levels: the preview numbers duplicates across them
    } catch (err) {
      this.slugs = new Map(); // no slugs only costs the fragment route; never the outline
    }
    this.flat = flatten(this.roots);
    this.byId = new Map(this.flat.map((n) => [n.id, n]));
    this.version = doc ? doc.version : -1;

    // Cursor heading, computed before posting so the view gets one message.
    const editor = vscode.window.activeTextEditor;
    if (editor && editor.document === doc) {
      const node = headingAt(this.flat, editor.selection.active.line);
      this.cursorId = node ? node.id : undefined;
      if (this.config().get('followCursor', true) && this.expandAncestors(this.cursorId)) this.save();
    } else if (this.cursorId && !this.byId.has(this.cursorId)) {
      this.cursorId = undefined;
    }

    vscode.commands.executeCommand('setContext', `${NS}.hasDocument`, !!doc);
    this.post(scroll);
  }

  /** Re-parse now if the document changed since the last parse, so ids map to current lines. */
  ensureFresh() {
    if (this.document && this.document.version !== this.version) this.rebuild();
  }

  node(id) {
    this.ensureFresh();
    return this.byId.get(id);
  }

  /** Un-collapse the ancestors of `id`. Returns true if anything changed. */
  expandAncestors(id) {
    let changed = false;
    for (let n = this.byId.get(id); n && n.parent; n = n.parent) {
      if (this.collapsed.delete(n.parent.id)) changed = true;
    }
    if (changed) this.level = null;
    return changed;
  }

  onCursor(editor) {
    if (!editor || editor.document !== this.document) return;
    const node = headingAt(this.flat, editor.selection.active.line);
    const id = node ? node.id : undefined;
    if (id === this.cursorId) return;
    this.cursorId = id;
    if (this.config().get('followCursor', true) && this.expandAncestors(id)) {
      this.save();
      this.post(true);
    } else if (this.view) {
      this.send({ type: 'cursor', id });
    }
  }

  // ----- folding -----

  toggle(id, open, fromView) {
    const node = this.node(id);
    if (!node || !node.foldable) return;
    const isOpen = !this.collapsed.has(id);
    const next = open === undefined || open === null ? !isOpen : !!open;
    if (next === isOpen) return;
    if (next) this.collapsed.delete(id); else this.collapsed.add(id);
    this.level = null;
    this.save();
    this.post();
    this.applyFolds(next ? [] : [node.line], next ? [node.line] : [], fromView);
  }

  /** Show headings down to `level` (0 = expand all), in the view and the editor. */
  foldTo(level, fromView = false) {
    this.ensureFresh();
    if (!this.document) return;
    const plan = foldPlan(this.flat, level);
    this.collapsed = plan.collapsed;
    this.level = level;
    this.save();
    this.post();
    this.applyFolds(plan.fold, plan.unfold, fromView);
  }

  /**
   * Run the editor's fold commands on the editor showing this document. Those
   * commands act on the active editor, so if another editor is active (a split),
   * the document's editor is focused first and, when the request came from the
   * view, focus goes back to the view afterwards.
   */
  async applyFolds(fold, unfold, fromView) {
    if (!this.document || (!fold.length && !unfold.length)) return;
    const editor = await this.showEditor(true);
    let refocus = false;
    if (vscode.window.activeTextEditor !== editor) {
      await this.showEditor(false);
      refocus = fromView;
    }
    if (unfold.length) await vscode.commands.executeCommand('editor.unfold', { levels: 1, selectionLines: unfold });
    if (fold.length) await vscode.commands.executeCommand('editor.fold', { levels: 1, selectionLines: fold });
    if (refocus) await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  }

  /** Show the document in the editor that already has it (active one first), not a new tab in another group. */
  showEditor(preserveFocus) {
    const doc = this.document;
    const active = vscode.window.activeTextEditor;
    const target = active && active.document === doc
      ? active
      : vscode.window.visibleTextEditors.find((e) => e.document === doc);
    return vscode.window.showTextDocument(doc, { viewColumn: target ? target.viewColumn : undefined, preserveFocus });
  }

  async revealLine(line) {
    if (!this.document) return;
    const editor = await this.showEditor(false);
    const pos = new vscode.Position(line, 0);
    editor.selection = new vscode.Selection(pos, pos);
    // Keep a few lines above the heading in view; the cursor stays on the heading. At most half
    // the lines the editor shows, so a short split still shows the heading.
    let margin = Math.max(0, Math.floor(Number(this.config().get('revealMargin', 2)) || 0));
    const shown = editor.visibleRanges && editor.visibleRanges[0];
    if (shown && shown.end) margin = Math.min(margin, Math.floor((shown.end.line - shown.start.line) / 2));
    const top = new vscode.Position(Math.max(0, line - margin), 0);
    editor.revealRange(new vscode.Range(top, top), vscode.TextEditorRevealType.AtTop);
  }

  // ----- preview -----

  /** Does this tab preview the current document? */
  isPreviewOfDoc(tab) {
    const p = previewOf(tab);
    if (!p || !this.document) return false;
    return (p.kind === 'editor' ? p.uri.toString() : this.panelUri(p.name)) === this.docKey;
  }

  /** The visible tab showing this document in a Markdown preview, active group first. */
  previewTab() {
    const groups = vscode.window.tabGroups;
    if (!this.document || !groups) return undefined;
    const all = [groups.activeTabGroup, ...groups.all.filter((g) => g !== groups.activeTabGroup)];
    for (const group of all) {
      const tab = group && group.activeTab;
      if (this.isPreviewOfDoc(tab)) return tab;
    }
    return undefined;
  }

  /**
   * The file (uri string) a preview panel labelled with file `name` shows. A panel has no uri, so
   * this is the one Markdown file with that name among the open documents (the preview keeps its
   * file open), the current one and the one last closed, or undefined when several share it (two
   * README.md): better no preview handling than the wrong file.
   */
  panelUri(name) {
    const hits = new Set();
    // A fragment click leaves a second document open for the same file (x.md#tech): not another file.
    for (const d of vscode.workspace.textDocuments) {
      if (d.languageId === 'markdown' && !d.uri.fragment && basename(d.uri) === name) hits.add(d.uri.toString());
    }
    // The current document may be closed already, or reopened as another object: same file.
    for (const uri of [this.document && this.document.uri, this.closedUri]) {
      if (uri && basename(uri) === name) hits.add(uri.toString());
    }
    return hits.size === 1 ? [...hits][0] : undefined;
  }

  /** The open document a preview panel labelled `name` shows (see panelUri), if it is open. */
  panelDocument(name) {
    const key = this.panelUri(name);
    if (!key) return undefined;
    if (this.document && this.docKey === key) return this.document;
    return vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
  }

  /** Is this document still shown in a Markdown preview, in any tab of any group? */
  hasPreview() {
    const groups = vscode.window.tabGroups;
    return !!groups && groups.all.some((g) => g.tabs.some((t) => this.isPreviewOfDoc(t)));
  }

  /**
   * Is this document in any tab of any group: as code, in a diff, or as a preview? VS Code closes
   * a document only some time after its last tab (or never, while another extension holds it), so
   * a closed tab is told by this, not by onDidCloseTextDocument.
   */
  isInTab() {
    const groups = vscode.window.tabGroups;
    if (!this.document || !groups) return false;
    const key = this.docKey;
    const diff = (t) => !!(t.input && t.input.modified && t.input.modified.toString() === key);
    return groups.all.some((g) => g.tabs.some((t) => isTextTab(t, key) || diff(t) || this.isPreviewOfDoc(t)));
  }

  /** The document's last tab closed: clear the view, and remember the file as onClosed does. */
  onTabsClosed() {
    if (!this.document || this.flashing || this.toggling || this.isInTab()) return false;
    const doc = this.document;
    this.setDocument(undefined);
    if (!doc.isUntitled) this.closedUri = doc.uri;
    return true;
  }

  /**
   * The document was closed: its last code tab went, or its language changed. A preview showing
   * it keeps the outline: reopen it, so panelDocument, reveal and edits on disk keep working, and
   * keep the folds and the highlighted heading. Else clear the view and remember the file, so a
   * panel preview of it can still be told later. An untitled file is never reopened: that would
   * make a new, empty one.
   */
  async onClosed(doc) {
    if (doc !== this.document) return;
    if (!doc.isUntitled && this.hasPreview()) {
      let fresh;
      try {
        fresh = await vscode.workspace.openTextDocument(doc.uri);
      } catch (err) {
        // deleted on disk: clear below
      }
      if (this.document !== doc) return;
      if (fresh && fresh.languageId === 'markdown' && !fresh.isClosed) {
        this.document = fresh; // same file: state stays
        this.rebuild();
        return;
      }
    }
    this.setDocument(undefined);
    if (!doc.isUntitled) this.closedUri = doc.uri;
  }

  /** The Markdown document a preview tab shows, if it can be told. */
  async documentFor(tab) {
    const p = previewOf(tab);
    if (!p) return undefined;
    if (p.kind === 'panel') {
      const key = this.panelUri(p.name);
      if (!key) return undefined;
      // Not open any more: the file closed before its panel did.
      return this.panelDocument(p.name) || vscode.workspace.openTextDocument(this.closedUri);
    }
    const key = p.uri.toString();
    return vscode.workspace.textDocuments.find((d) => d.uri.toString() === key)
      || vscode.workspace.openTextDocument(p.uri);
  }

  /** Shown as a preview and not as text. A side-by-side preview follows the editor, so it doesn't count. */
  isPreviewing() {
    const doc = this.document;
    return !!this.previewTab() && !vscode.window.visibleTextEditors.some((e) => e.document === doc);
  }

  /** Post the preview mode if it changed. */
  syncPreview() {
    if (this.flashing) return;
    const on = this.isPreviewing();
    if (on === this.previewing || !this.view) return;
    this.previewing = on;
    this.send({ type: 'mode', preview: on });
  }

  /** Highlight a heading the preview was moved to; no editor selection moves to do it. */
  setCursor(id) {
    if (id === this.cursorId) return;
    this.cursorId = id;
    this.send({ type: 'cursor', id });
  }

  /** Go to a heading: in the preview when the file is shown as one, else in the editor. */
  async reveal(node) {
    const tab = this.isPreviewing() ? this.previewTab() : undefined;
    if (!tab) return this.revealLine(node.line);
    const doc = this.document;
    const p = previewOf(tab);
    const column = tab.group.viewColumn;
    const slug = this.slugs.get(node.line);
    // A panel: markdown.showPreview reuses the one in the active text editor's column (1 without
    // one), locked or not as asked, and scrolls to the element whose id is
    // encodeURIComponent(fragment), so ASCII slugs only.
    const active = vscode.window.activeTextEditor;
    if (p.kind === 'panel' && slug && encodeURIComponent(slug) === slug
      && column === ((active && active.viewColumn) || 1)) {
      this.setCursor(node.id);
      await vscode.commands.executeCommand('markdown.showPreview', doc.uri.with({ fragment: slug }), undefined, { locked: !!p.locked });
      return;
    }
    // Otherwise put the heading at the top of the source in the preview's group, then replace the
    // preview with a new one of its kind: a new preview opens at the source's top line. The old
    // one, hidden meanwhile, would come back at its own old scroll position.
    this.flashing++; // the button stays on Code through the round trip
    try {
      const key = this.docKey;
      const hadText = tab.group.tabs.some((t) => isTextTab(t, key));
      const index = tab.group.tabs.indexOf(tab);
      const editor = await vscode.window.showTextDocument(doc, { viewColumn: column });
      const top = await scrollToTop(editor, node.line);
      this.lastFlash = { line: node.line, top };
      const old = tabIn(column, (t) => t.label === tab.label && this.isPreviewOfDoc(t));
      if (old) await vscode.window.tabGroups.close(old, true);
      if (p.kind === 'editor') await vscode.commands.executeCommand('vscode.openWith', doc.uri, PREVIEW_EDITOR, column);
      else await vscode.commands.executeCommand('markdown.showPreview', doc.uri, undefined, { locked: !!p.locked });
      // showPreview returns before its tab reaches tabGroups: moving it earlier would move the source.
      await tabShown(column, (t) => this.isPreviewOfDoc(t));
      if (!hadText && !doc.isDirty) {
        // The source tab was only opened for the flash: close it again.
        const extra = tabIn(column, (t) => isTextTab(t, key));
        if (extra) await vscode.window.tabGroups.close(extra, true);
      }
      await keepPosition(column, index);
    } finally {
      this.flashing--;
      this.syncPreview();
    }
  }

  /** Bring back the preview `p` (labelled `label`) in `column`, scrolled to the active editor's top line. */
  async showPreviewTab(p, column) {
    const doc = this.document;
    if (p.kind === 'editor') {
      await vscode.commands.executeCommand('vscode.openWith', doc.uri, PREVIEW_EDITOR, column);
    } else {
      // showPreview reuses a locked panel only when asked for a locked one.
      await vscode.commands.executeCommand('markdown.showPreview', doc.uri, undefined, { locked: !!p.locked });
    }
  }

  /**
   * Swap the document between code and preview in one tab: the other one opens (or is shown, if
   * the group has it), the old one is closed, and a newly opened one takes the old one's place.
   * A preview comes back as the kind it was (panel, locked panel, or Reopen Editor With).
   * An untitled file keeps its code tab: closing it would discard it, saving would ask for a path.
   */
  togglePreview() {
    if (!this.toggling) {
      this.toggling = this.swap().finally(() => { this.toggling = undefined; });
    }
    return this.toggling;
  }

  async swap() {
    const doc = this.document;
    if (!doc) return;
    const key = this.docKey;
    this.flashing++; // the button flips once, when the swap is done
    try {
      const tab = this.isPreviewing() ? this.previewTab() : undefined;
      if (tab) {
        const column = tab.group.viewColumn;
        const p = previewOf(tab);
        // A code tab the group already has stays where it is; a new one takes the preview's place.
        const index = tabIn(column, (t) => isTextTab(t, key)) ? -1 : tab.group.tabs.indexOf(tab);
        await vscode.window.showTextDocument(doc, { viewColumn: column, preview: false });
        const old = tabIn(column, (t) => t === tab) || tabIn(column, (t) => t.label === tab.label && this.isPreviewOfDoc(t));
        if (old) {
          this.previewKinds.set(key, { kind: p.kind, locked: !!p.locked });
          await vscode.window.tabGroups.close(old, true);
        }
        await keepPosition(column, index);
        return;
      }
      const editor = await this.showEditor(false); // a preview opens in the editor's group, at its top line
      const column = editor.viewColumn;
      const text = tabIn(column, (t) => isTextTab(t, key));
      const index = text ? text.group.tabs.indexOf(text) : -1;
      if (doc.isDirty && !doc.isUntitled) await doc.save(); // closing the code tab would ask
      // Return to a preview the group already has, rather than open another kind beside it.
      const existing = tabIn(column, (t) => this.isPreviewOfDoc(t));
      const was = this.previewKinds.get(key) || { kind: 'panel', locked: false };
      if (existing) await this.showPreviewTab(previewOf(existing), column);
      else if (was.kind === 'editor') await vscode.commands.executeCommand('vscode.openWith', doc.uri, PREVIEW_EDITOR, column);
      else await vscode.commands.executeCommand('markdown.showPreview', doc.uri, undefined, { locked: was.locked });
      this.previewKinds.delete(key);
      const old = tabIn(column, (t) => isTextTab(t, key));
      if (old && !doc.isUntitled && !doc.isDirty) await vscode.window.tabGroups.close(old, true); // onClosed keeps the outline
      if (!existing && !doc.isUntitled) await keepPosition(column, index);
    } finally {
      this.flashing--;
      this.syncPreview();
    }
  }
}

/** The first tab in the group at `column` that matches. */
function tabIn(column, match) {
  const group = vscode.window.tabGroups.all.find((g) => g.viewColumn === column);
  return group ? group.tabs.find(match) : undefined;
}

/** Resolve once the active tab of the group at `column` matches, or after `ms`. */
function tabShown(column, match, ms = 1000) {
  const now = () => {
    const group = vscode.window.tabGroups.all.find((g) => g.viewColumn === column);
    return !!(group && group.activeTab && match(group.activeTab));
  };
  const groups = vscode.window.tabGroups;
  if (now() || !groups.onDidChangeTabs) return Promise.resolve(now());
  return new Promise((resolve) => {
    const subs = [groups.onDidChangeTabs(check)];
    if (groups.onDidChangeTabGroups) subs.push(groups.onDidChangeTabGroups(check));
    const timer = setTimeout(() => done(false), ms);
    function check() { if (now()) done(true); }
    function done(ok) {
      clearTimeout(timer);
      subs.forEach((s) => s.dispose());
      resolve(ok);
    }
  });
}

/** Move the active tab of the group at `column` to `index`, where the tab it replaced sat. */
async function keepPosition(column, index) {
  const group = vscode.window.tabGroups.all.find((g) => g.viewColumn === column);
  if (!group || index < 0 || !group.activeTab) return;
  const at = group.tabs.indexOf(group.activeTab);
  if (at < 0 || at === index) return;
  await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'tab', value: index + 1 });
}

/**
 * Scroll `editor` so `line` is exactly its top visible line, which is what a preview follows.
 * With sticky scroll on, a reveal at top stops short by the number of sticky lines shown there,
 * which depends on the heading's nesting (at most editor.stickyScroll.maxLineCount). So the first
 * reveal aims that many lines lower, and each next one corrects by how far the top missed.
 * Visible ranges reach the extension host after the fact, hence the waits.
 */
async function scrollToTop(editor, line) {
  const cfg = vscode.workspace.getConfiguration('editor', editor.document.uri);
  const short = cfg.get('stickyScroll.enabled') ? Math.max(0, Number(cfg.get('stickyScroll.maxLineCount')) || 0) : 0;
  const last = editor.document.lineCount - 1;
  const ok = (top) => top === line;
  const pos = new vscode.Position(line, 0);
  editor.selection = new vscode.Selection(pos, pos);
  let aim = Math.min(line + short, last);
  let top;
  let prev;
  for (let i = 0; i < 4; i++) {
    const settled = topLine(editor, ok);
    const at = new vscode.Position(aim, 0);
    editor.revealRange(new vscode.Range(at, at), vscode.TextEditorRevealType.AtTop);
    top = await settled;
    if (top === undefined || ok(top)) break;
    if (prev && prev.aim === aim && prev.top === top) break; // the end of the file: it can't scroll further
    prev = { aim, top };
    // A miss sticky lines explain is corrected. A bigger one is a freshly opened tab restoring its
    // old scroll position after the reveal: aim the same again.
    const off = line - top;
    if (Math.abs(off) <= short) aim = Math.max(0, Math.min(last, aim + off));
  }
  return top;
}

/**
 * Resolve with the editor's top visible line once `ok(top)` holds, once it stops changing for
 * `quiet` ms, or after `ms` with whatever it is then (near the end of the file it can't scroll
 * that far).
 */
function topLine(editor, ok, ms = 300, quiet = 100) {
  const first = (ranges) => (ranges && ranges.length ? ranges[0].start.line : undefined);
  const now = first(editor.visibleRanges);
  if (now !== undefined && ok(now)) return Promise.resolve(now); // already there: no event will come
  // Match by document and column: a freshly opened editor may report under another object.
  const same = (ed) => ed === editor || (ed.document === editor.document && ed.viewColumn === editor.viewColumn);
  return new Promise((resolve) => {
    let settle;
    let finished = false;
    const sub = vscode.window.onDidChangeTextEditorVisibleRanges((e) => {
      const top = first(e.visibleRanges);
      if (!same(e.textEditor) || top === undefined) return;
      if (ok(top)) return done(top);
      clearTimeout(settle);
      settle = setTimeout(() => done(top), quiet);
    });
    const timer = setTimeout(() => done(first(editor.visibleRanges)), ms);
    function done(top) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(settle);
      sub.dispose();
      resolve(top);
    }
  });
}

// ---------- follow cursor ----------

async function setFollowCursor(on) {
  const cfg = vscode.workspace.getConfiguration(NS);
  const inspect = cfg.inspect('followCursor');
  // Write where the effective value comes from, so a workspace setting doesn't override the toggle.
  const target = inspect && inspect.workspaceValue !== undefined
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
  await cfg.update('followCursor', on, target);
}

function syncFollowContext() {
  const on = vscode.workspace.getConfiguration(NS).get('followCursor', true);
  vscode.commands.executeCommand('setContext', `${NS}.followCursor`, on);
}

// ---------- activation ----------

function activate(context) {
  const view = new HeadingsView(context);
  const isMarkdown = (doc) => doc && doc.languageId === 'markdown';

  const onEditor = (editor) => {
    if (editor && isMarkdown(editor.document)) {
      if (editor.document !== view.document) view.setDocument(editor.document);
      else view.onCursor(editor);
    } else if (editor) {
      // A non-Markdown editor took focus. With no editor (panel focused) keep the last file.
      view.setDocument(undefined);
    }
  };

  // A preview tab became active: it has no text editor, so follow it here.
  const onTabs = async () => {
    try {
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      const doc = await view.documentFor(tab);
      if (vscode.window.tabGroups.activeTabGroup.activeTab !== tab) return; // switched while loading
      if (doc && doc !== view.document) view.setDocument(doc);
      else if (!view.onTabsClosed()) view.syncPreview();
    } catch (err) {
      view.syncPreview(); // e.g. a preview of a file deleted on disk
    }
  };

  const command = (name, fn) => vscode.commands.registerCommand(`${NS}.${name}`, fn);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, view),

    vscode.window.onDidChangeActiveTextEditor(onEditor),

    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document === view.document && e.contentChanges.length) view.scheduleRebuild();
    }),

    vscode.workspace.onDidCloseTextDocument((doc) => {
      view.onClosed(doc).catch((err) => console.error(`[${NS}] close:`, err));
    }),

    vscode.window.onDidChangeTextEditorSelection((e) => view.onCursor(e.textEditor)),

    vscode.window.tabGroups.onDidChangeTabs(onTabs),
    vscode.window.tabGroups.onDidChangeTabGroups(onTabs),
    vscode.window.onDidChangeVisibleTextEditors(() => view.syncPreview()),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(NS)) return;
      syncFollowContext();
      view.rebuild();
    }),

    command('refresh', () => view.rebuild()),
    command('expandAll', () => view.foldTo(0)),
    command('collapseAll', () => view.foldTo(1)),
    command('foldTo1', () => view.foldTo(1)),
    command('foldTo2', () => view.foldTo(2)),
    command('foldTo3', () => view.foldTo(3)),
    command('followCursorOn', () => setFollowCursor(true)),
    command('followCursorOff', () => setFollowCursor(false)),
    command('togglePreview', () => view.togglePreview()),
    command('toggleFollowCursor', () => setFollowCursor(!vscode.workspace.getConfiguration(NS).get('followCursor', true))),

    { dispose: () => clearTimeout(view.debounce) }
  );

  syncFollowContext();
  const editor = vscode.window.activeTextEditor;
  if (editor && isMarkdown(editor.document)) view.setDocument(editor.document);
  else onTabs();
  return { view };
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
  parseHeadings,
  buildTree,
  flatten,
  stripTags,
  stripLinks,
  linkRefs,
  serialize,
  headingAt,
  foldPlan,
  previewOf,
  HeadingsView,
  setFollowCursor,
};
