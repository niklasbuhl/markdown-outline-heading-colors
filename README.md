# Markdown Headings Overview

A **Headings Overview** view for the active Markdown file with its own color, font size and weight per heading level (`#` to `######`). Works in VS Code and VSCodium.

VS Code gives extensions no way to restyle the built-in Outline, and native tree views only allow a label color. So this view is a small webview. It has its own Headings Overview icon in the activity bar; drag it to the secondary sidebar (or wherever the Outline lives) and close the built-in Outline if you like.

## Features
- Per-level color, font size and weight. `#` and `##` bold by default. Colors follow the active theme (text, ANSI blue, cyan, magenta, yellow, then the muted description color); override `markdownOutlineHeadingColors.h1` to `h6` in `workbench.colorCustomizations` or a theme.
- Click a heading to jump to it. Click its chevron to fold it, in the view and the editor.
- Links in a heading show as their text only, without the URL, and are not clickable. Reference links count when the file defines the reference.
- Follows the cursor and expands the view to show it. The title-bar button shows whether it's on (target) or off (circle).
- Fold bar `# ## ### All`: fold to a heading level, in the view and the editor. Expand all / collapse all in the title bar, Fold to ## / ### in its `...` menu. Collapsed sections are remembered per file.
- `Preview` / `Code` at the end of the fold bar swaps the file between the editor and the Markdown preview in one tab, at the same tab position. Unsaved changes are saved first; an Untitled file keeps its code tab. The preview comes back as the kind it was (panel, locked panel, or Reopen Editor With).
- Closing the code tab while the preview is open keeps the outline on the previewed file.
- While the file shows as a preview, clicking a heading scrolls the preview to it and stays in preview. Headings with non-ASCII slugs (æ ø å, emoji), or a preview outside the first editor group, switch to code for a moment to land: VS Code's preview only finds ASCII heading ids by fragment.
- Keyboard: arrows, Home/End, Left/Right to collapse/expand, Enter to jump, Space to fold.
- Hides Foam `#tags` (not numbers like `#123`). Reads `#` headings and underlined (`===` / `---`) headings. Skips front matter and fenced code blocks.
- Headings with nothing under them have no chevron and don't fold: VS Code has no fold range for them, and folding their line would fold the parent section instead.

## Limitations

- Folds you make directly in the editor (gutter chevrons, `Cmd+K Cmd+0`) don't show in the view. VS Code gives extensions no event or API for folding state.
- Font size and weight need the webview; the built-in Outline can't be restyled.
- Fold actions while previewing fold the editor, so they switch back to code.

## Settings

- `markdownOutlineHeadingColors.fontSizes` (default `[17, 15, 13, 13, 12, 12]`): px for `#` to `######`.
- `markdownOutlineHeadingColors.fontWeights` (default `[700, 700, 400, 400, 400, 400]`): 400 normal, 700 bold.
- `markdownOutlineHeadingColors.fontFamily` (default `ui`): `ui` like the Outline, `editor` for your editor font.
- `markdownOutlineHeadingColors.indent` (default `12`): px per level.
- `markdownOutlineHeadingColors.showLevelBar` (default `true`): show the `# ## ### All` fold bar.
- `markdownOutlineHeadingColors.showHashes` (default `false`): prefix labels with `##`.
- `markdownOutlineHeadingColors.hideTags` (default `true`): drop Foam `#tags` from labels.
- `markdownOutlineHeadingColors.followCursor` (default `true`): highlight the heading around the cursor.
- `markdownOutlineHeadingColors.maxLevel` (default `6`): deepest level shown.
- `markdownOutlineHeadingColors.revealMargin` (default `2`): lines kept above a clicked heading in the editor, so it lands a little below the top.

## Colors

Theme colors, based on Tokyo Night / Tokyo Night Light. Override them globally or per theme:

```jsonc
"workbench.colorCustomizations": {
  "[Tokyo Night Light]": {
    "markdownOutlineHeadingColors.h1": "#343b58",
    "markdownOutlineHeadingColors.h2": "#34548a",
    "markdownOutlineHeadingColors.h3": "#166775",
    "markdownOutlineHeadingColors.h4": "#5a4a78",
    "markdownOutlineHeadingColors.h5": "#8f5e15",
    "markdownOutlineHeadingColors.h6": "#6c6e75"
  }
}
```

## Install

```sh
cd ~/dev/markdown-outline-heading-colors
npm run package                      # builds markdown-outline-heading-colors-<version>.vsix
code   --install-extension markdown-outline-heading-colors-<version>.vsix
codium --install-extension markdown-outline-heading-colors-<version>.vsix
```

No `code`/`codium` on PATH: Command Palette → "Extensions: Install from VSIX...".

## Develop

Open this folder, press F5. The dev host opens `~/dev/notes`. Tests: `npm install` once, then `npm test` (parser, extension logic against a mocked VS Code API, and the webview in jsdom). `npm run test:e2e` runs `test/e2e/` in real VS Code: the minimum version from `package.json` and the latest stable, each with sticky scroll on and off, downloaded into `.vscode-test/`. Narrow it with `E2E_VERSIONS=stable E2E_STICKY=on`, and to matching tests with `E2E_GREP=toggle`.

- `extension.js`: parses headings, owns all state (collapsed headings per file, fold level, cursor heading), runs the editor's fold commands. The webview sends intents (`reveal`, `toggle`, `foldTo`, `togglePreview`), and the extension re-parses first if the file changed, so lines are never stale.
- `slug.js`: heading slugs as the Markdown preview makes them (its heading ids), so a click can scroll the preview by fragment.
- `media/main.js`, `media/main.css`: render the tree and report clicks and keys. Theme colors arrive as CSS variables (`--vscode-markdownOutlineHeadingColors-h1`).
- `test/`: `parse.test.js`, `view.test.js`, `webview.test.js`; `helpers/vscode-mock.js` stands in for the `vscode` module.
