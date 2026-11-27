// The integration suite: opens a Kotlin file, shows its previews, edits and saves it, checks that an
// image changed, then reverts and checks the images are back. It restores the file in any case.
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type { Api, RenderEvent } from "../../src/extension";

function nextRender(api: Api, file: string, action: () => unknown, timeoutMs: number): Promise<RenderEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sub.dispose();
      reject(new Error(`no render of ${file} within ${timeoutMs / 1000} s`));
    }, timeoutMs);
    const sub = api.onDidRender((e) => {
      if (e.file !== file) return;
      clearTimeout(timer);
      sub.dispose();
      resolve(e);
    });
    Promise.resolve()
      .then(action)
      .catch((e) => {
        clearTimeout(timer);
        sub.dispose();
        reject(e);
      });
  });
}

function check(e: RenderEvent, expect: number): Map<string, string> {
  if (e.problem || !e.reply) throw new Error(`render failed: ${e.problem}`);
  const failed = e.reply.results.filter((r) => r.error);
  if (failed.length) throw new Error(`previews failed: ${failed.map((r) => `${r.previewId}: ${r.error!.status} ${r.error!.message}`).join("; ")}`);
  if (e.reply.results.length !== expect) throw new Error(`expected ${expect} previews, got ${e.reply.results.length}: ${e.reply.results.map((r) => r.previewId).join(", ")}`);
  const digests = new Map<string, string>();
  for (const r of e.reply.results) digests.set(r.previewId, crypto.createHash("sha1").update(fs.readFileSync(r.imagePath!)).digest("hex"));
  if (digests.size !== expect) throw new Error(`preview ids aren't unique: ${e.reply.results.map((r) => r.previewId).join(", ")}`);
  return digests;
}

function replaceAndSave(doc: vscode.TextDocument, from: string, to: string) {
  return async () => {
    const i = doc.getText().indexOf(from);
    if (i < 0) throw new Error(`"${from}" isn't in ${doc.fileName}`);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(i), doc.positionAt(i + from.length)), to);
    await vscode.workspace.applyEdit(edit);
    await doc.save();
  };
}

async function sameFile(api: Api, ws: string) {
  const file = path.join(ws, process.env.CP_TEST_FILE ?? "lib/src/main/kotlin/com/example/lib/Greeting.kt");
  const [from, to] = (process.env.CP_TEST_EDIT ?? "Hi, $name!=>Hello, $name!").split("=>");
  const expect = Number(process.env.CP_TEST_EXPECT ?? "5");
  const doc = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(doc);
  let t = Date.now();
  const first = await nextRender(api, file, () => api.show(), 20 * 60_000);
  const before = check(first, expect);
  console.log(`[same file] first render (import, toolchain, compile, cold renderer): ${Date.now() - t} ms, ${before.size} previews`);
  await api.whenIdle();

  await checkLenses(doc, first);

  t = Date.now();
  const edited = await nextRender(api, file, replaceAndSave(doc, from, to), 120_000);
  const saveMs = Date.now() - t;
  const after = check(edited, expect);
  const changed = [...after].filter(([id, d]) => before.get(id) !== d).map(([id]) => id);
  console.log(`[same file] save → images: ${saveMs} ms (compile ${edited.compileMs} ms, render ${edited.reply!.ms} ms, bootstrap ${edited.reply!.bootstrapMs} ms); ${changed.length} changed`);
  if (!changed.length) throw new Error("no image changed after the edit");
  await api.whenIdle();

  t = Date.now();
  const reverted = await nextRender(api, file, replaceAndSave(doc, to, from), 120_000);
  const revertMs = Date.now() - t;
  const back = check(reverted, expect);
  const differ = [...back].filter(([id, d]) => before.get(id) !== d).map(([id]) => id);
  console.log(`[same file] revert → images: ${revertMs} ms (compile ${reverted.compileMs} ms, render ${reverted.reply!.ms} ms); ${differ.length} differ from the first render`);
  if (differ.length) throw new Error(`images differ after reverting: ${differ.join(", ")}`);
  await api.whenIdle();
}

/** Each preview function gets a lens, and its title counts the function's images. */
async function checkLenses(doc: vscode.TextDocument, e: RenderEvent) {
  const images = new Map<string, number>();
  for (const r of e.reply!.results) {
    const m = r.methodFQN.slice(r.methodFQN.lastIndexOf(".") + 1);
    images.set(m, (images.get(m) ?? 0) + 1);
  }
  const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", doc.uri);
  const ours = lenses.filter((l) => l.command?.command === "composePreview.showFunction");
  const got = new Map(ours.map((l) => [l.command!.arguments![1] as string, l.command!.title]));
  for (const [m, n] of images) {
    const title = got.get(m);
    if (!title) throw new Error(`no lens for ${m}; lenses: ${[...got.keys()].join(", ")}`);
    if (n > 1 && !title.includes(`· ${n}`)) throw new Error(`the lens of ${m} doesn't count its ${n} images: ${title}`);
  }
  if (got.size !== images.size) throw new Error(`${got.size} lenses for ${images.size} preview functions: ${[...got.keys()].join(", ")}`);
  console.log(`[lenses] ${got.size} lenses: ${[...got.values()].join(" | ")}`);
}

/**
 * An upstream module's edit reaches a downstream file's previews: the downstream file is pinned, the
 * upstream file is edited in the active editor, and the downstream images change.
 */
async function upstream(api: Api, ws: string) {
  const file = path.join(ws, process.env.CP_TEST_DOWNSTREAM_FILE ?? "app/src/main/kotlin/com/example/app/Home.kt");
  const upFile = path.join(ws, process.env.CP_TEST_UPSTREAM_FILE ?? "lib/src/main/kotlin/com/example/lib/Greeting.kt");
  const [from, to] = (process.env.CP_TEST_UPSTREAM_EDIT ?? "Hi, $name!=>Hello, $name!").split("=>");
  const expect = Number(process.env.CP_TEST_DOWNSTREAM_EXPECT ?? "1");
  const doc = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(doc);
  let t = Date.now();
  const first = await nextRender(api, file, () => api.show(), 20 * 60_000);
  const before = check(first, expect);
  console.log(`[upstream] first render of ${path.basename(file)}: ${Date.now() - t} ms, ${before.size} previews`);
  await api.whenIdle();
  await vscode.commands.executeCommand("composePreview.togglePin");
  try {
    const upDoc = await vscode.workspace.openTextDocument(upFile);
    await vscode.window.showTextDocument(upDoc);
    t = Date.now();
    const edited = await nextRender(api, file, replaceAndSave(upDoc, from, to), 180_000);
    const after = check(edited, expect);
    const changed = [...after].filter(([id, d]) => before.get(id) !== d).map(([id]) => id);
    console.log(`[upstream] save ${path.basename(upFile)} → ${path.basename(file)} images: ${Date.now() - t} ms (compiled ${edited.compiled.join(", ")} in ${edited.compileMs} ms, render ${edited.reply!.ms} ms); ${changed.length} changed`);
    if (edited.compiled.length < 2) throw new Error(`expected the upstream and the downstream module to compile, got ${edited.compiled.join(", ")}`);
    if (!changed.length) throw new Error("no downstream image changed after the upstream edit");
    await api.whenIdle();

    t = Date.now();
    const reverted = await nextRender(api, file, replaceAndSave(upDoc, to, from), 180_000);
    const back = check(reverted, expect);
    const differ = [...back].filter(([id, d]) => before.get(id) !== d).map(([id]) => id);
    console.log(`[upstream] revert → images: ${Date.now() - t} ms; ${differ.length} differ from the first render`);
    if (differ.length) throw new Error(`images differ after reverting: ${differ.join(", ")}`);
    await api.whenIdle();
  } finally {
    await vscode.commands.executeCommand("composePreview.togglePin");
    await api.whenIdle();
  }
}

/** A resource edit (outside an editor, as a tool or git would make it) re-imports and renders again. */
async function resources(api: Api, ws: string) {
  const file = path.join(ws, process.env.CP_TEST_FILE ?? "lib/src/main/kotlin/com/example/lib/Greeting.kt");
  const res = path.join(ws, process.env.CP_TEST_RES_FILE ?? "lib/src/main/res/values/strings.xml");
  const [from, to] = (process.env.CP_TEST_RES_EDIT ?? "Hello from resources=>Hello from changed resources").split("=>");
  const expect = Number(process.env.CP_TEST_EXPECT ?? "5");
  const doc = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(doc);
  const first = await nextRender(api, file, () => api.show(), 20 * 60_000);
  const before = check(first, expect);
  await api.whenIdle();
  const original = fs.readFileSync(res, "utf8");
  if (!original.includes(from)) throw new Error(`"${from}" isn't in ${res}`);
  let t = Date.now();
  const edited = await nextRender(api, file, () => fs.writeFileSync(res, original.replace(from, to)), 300_000);
  const after = check(edited, expect);
  const changed = [...after].filter(([id, d]) => before.get(id) !== d).map(([id]) => id);
  console.log(`[resources] edit ${path.basename(res)} → images: ${Date.now() - t} ms (re-import included); ${changed.length} changed`);
  if (!changed.length) throw new Error("no image changed after the resource edit");
  await api.whenIdle();
  t = Date.now();
  const reverted = await nextRender(api, file, () => fs.writeFileSync(res, original), 300_000);
  const back = check(reverted, expect);
  const differ = [...back].filter(([id, d]) => before.get(id) !== d).map(([id]) => id);
  console.log(`[resources] revert → images: ${Date.now() - t} ms; ${differ.length} differ from the first render`);
  if (differ.length) throw new Error(`images differ after reverting: ${differ.join(", ")}`);
  await api.whenIdle();
}

export async function run(): Promise<void> {
  const ws = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const config = vscode.workspace.getConfiguration("composePreview");
  await config.update("kcPath", process.env.KC ?? path.join(os.homedir(), "dev", "kotlin-compiler-go", "bin", "kc"), vscode.ConfigurationTarget.Global);
  await config.update("variant", process.env.CP_TEST_VARIANT ?? "", vscode.ConfigurationTarget.Global);
  const api = await vscode.extensions.getExtension<Api>("barteo.compose-preview-kc")!.activate();

  // Every file a scenario may edit is restored afterwards, whatever happens.
  const files = [
    process.env.CP_TEST_FILE ?? "lib/src/main/kotlin/com/example/lib/Greeting.kt",
    process.env.CP_TEST_UPSTREAM_FILE ?? "lib/src/main/kotlin/com/example/lib/Greeting.kt",
    process.env.CP_TEST_RES_FILE ?? "lib/src/main/res/values/strings.xml",
  ].map((f) => path.join(ws, f));
  const originals = new Map(files.map((f) => [f, fs.readFileSync(f, "utf8")]));
  const scenarios = (process.env.CP_TEST_SCENARIOS ?? "same,upstream,resources").split(",");
  try {
    if (scenarios.includes("same")) await sameFile(api, ws);
    if (scenarios.includes("upstream")) await upstream(api, ws);
    if (scenarios.includes("resources")) await resources(api, ws);
    console.log("PASS");
  } finally {
    await api.whenIdle();
    for (const [f, text] of originals) if (fs.readFileSync(f, "utf8") !== text) fs.writeFileSync(f, text);
  }
}
