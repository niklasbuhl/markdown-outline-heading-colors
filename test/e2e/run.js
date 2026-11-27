// End-to-end tests in a real VS Code: the minimum version from package.json and the latest
// stable, each with sticky scroll on and off. VS Code is downloaded into .vscode-test/.
// Run: npm run test:e2e   Narrow: E2E_VERSIONS=stable E2E_STICKY=on E2E_GREP=toggle npm run test:e2e
const fs = require('fs');
const path = require('path');
const { runTests } = require('@vscode/test-electron');

const root = path.resolve(__dirname, '..', '..');
const minimum = require(path.join(root, 'package.json')).engines.vscode.replace(/^\^/, '');
const versions = (process.env.E2E_VERSIONS || `${minimum},stable`).split(',');
const sticky = (process.env.E2E_STICKY || 'on,off').split(',');

async function main() {
  const failed = [];
  for (const version of versions) {
    for (const mode of sticky) {
      const name = `VS Code ${version}, sticky scroll ${mode}`;
      console.log(`\n=== ${name}`);
      // A fresh profile per run. Short path: VS Code's IPC socket lives in it (103 char limit).
      const profile = fs.mkdtempSync('/tmp/mohc-');
      fs.mkdirSync(path.join(profile, 'User'));
      fs.writeFileSync(path.join(profile, 'User', 'settings.json'), JSON.stringify({
        'editor.stickyScroll.enabled': mode === 'on',
        'workbench.startupEditor': 'none',
        'security.workspace.trust.enabled': false,
      }));
      // The tests write and delete files: work on a copy of the fixtures.
      const workspace = path.join(profile, 'workspace');
      fs.cpSync(path.join(__dirname, 'fixtures'), workspace, { recursive: true });
      try {
        await runTests({
          version,
          extensionDevelopmentPath: root,
          extensionTestsPath: path.join(__dirname, 'suite', 'index.js'),
          launchArgs: [workspace, '--disable-extensions', `--user-data-dir=${profile}`, `--extensions-dir=${path.join(profile, 'ext')}`],
          extensionTestsEnv: { E2E_STICKY: mode, E2E_VERSION: version, E2E_GREP: process.env.E2E_GREP },
        });
      } catch (err) {
        failed.push(name);
      } finally {
        fs.rmSync(profile, { recursive: true, force: true });
      }
    }
  }
  if (failed.length) {
    console.error(`\nFailed: ${failed.join('; ')}`);
    process.exit(1);
  }
  console.log('\nAll e2e runs passed.');
}

main();
