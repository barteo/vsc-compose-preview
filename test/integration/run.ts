// Runs the integration suite in a downloaded VS Code with this extension.
//
// Environment (the defaults fit test/fixtures/simple):
//   CP_TEST_EXTENSION          the extension to test: an unpacked .vsix's extension/ folder (default: this folder)
//   CP_TEST_WORKSPACE          the Gradle project to open (default: test/fixtures/simple)
//   CP_TEST_SCENARIOS          which to run, comma-separated: same, upstream, resources (default: all)
//   CP_TEST_VARIANT            composePreview.variant, such as demoDebug
//   KC                         the kc binary
// same: an edit in the previewed file changes an image; also checks the lenses.
//   CP_TEST_FILE               the Kotlin file to preview, relative to the workspace
//   CP_TEST_EDIT               "from=>to": the text edit that must change an image
//   CP_TEST_EXPECT             how many previews the file has
// upstream: with a downstream file pinned, an edit in an upstream module changes its images.
//   CP_TEST_DOWNSTREAM_FILE, CP_TEST_DOWNSTREAM_EXPECT, CP_TEST_UPSTREAM_FILE, CP_TEST_UPSTREAM_EDIT
// resources: a resource file edit re-imports and changes an image of CP_TEST_FILE.
//   CP_TEST_RES_FILE, CP_TEST_RES_EDIT
import * as path from "path";
import { runTests } from "@vscode/test-electron";

async function main() {
  const root = path.resolve(__dirname, "../../..");
  const workspace = process.env.CP_TEST_WORKSPACE ?? path.join(root, "test", "fixtures", "simple");
  await runTests({
    extensionDevelopmentPath: process.env.CP_TEST_EXTENSION ? path.resolve(process.env.CP_TEST_EXTENSION) : root,
    extensionTestsPath: path.join(__dirname, "suite.js"),
    launchArgs: [workspace, "--disable-extensions", "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes"],
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
