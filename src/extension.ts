// The Compose preview extension: shows the @Preview functions of the open Kotlin file beside it and
// renders them again when a file is saved. kc compiles the file's module, a long-lived layoutlib
// renderer draws the previews, and a Gradle init script provides what only Gradle can make.
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { Compiler } from "./compile";
import { fileClasses, functionLine, previewLabel } from "./kotlin";
import { FunctionResult, PreviewLenses } from "./lens";
import { ClassesDir, GradleModel, gradleRoot, importModel, ModuleModel, runGradle, substituteClassPath } from "./model";
import { Card, PreviewPanel } from "./panel";
import { InitParams, PreviewResult, RenderReply, Renderer } from "./renderer";
import { ensureRendererToolchain, findJdk, findKc, Jdk } from "./toolchain";

/** What a render produced; the integration tests wait for it. */
export interface RenderEvent {
  file: string;
  project: string;
  /** The time spent compiling for this render, upstream modules included; 0 when nothing changed. */
  compileMs: number;
  /** The modules compiled for this render, upstream first. */
  compiled: string[];
  reply?: RenderReply;
  problem?: string;
}

export interface Api {
  readonly onDidRender: vscode.Event<RenderEvent>;
  show(): void;
  /** Resolves when no refresh is running or waiting. */
  whenIdle(): Promise<void>;
}

export function activate(context: vscode.ExtensionContext): Api {
  const controller = new Controller(context);
  context.subscriptions.push(controller);
  return controller.api;
}

export function deactivate() {}

interface Compiled {
  classesDir: string;
  ms: number;
  /** kotlinc's output (the Gradle fallback) rather than kc's. */
  byGradle: boolean;
  /** The upstream directories it was compiled against, with their compile stamps. */
  inputs: string;
  stamp: number;
}

interface Tools {
  jdk: Jdk;
  compiler: Compiler;
  renderer: Renderer;
  layoutlibDataDir: string;
}

class ProblemError extends Error {
  constructor(
    readonly title: string,
    readonly detail: string,
    readonly actions: { id: string; label: string }[] = [],
  ) {
    super(title);
  }
}

class Controller implements vscode.Disposable {
  private readonly out = vscode.window.createOutputChannel("Compose Preview");
  private readonly disposables: vscode.Disposable[] = [];
  private readonly panel: PreviewPanel;
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  private readonly work: string;
  private readonly onDidRenderEmitter = new vscode.EventEmitter<RenderEvent>();

  private readonly models = new Map<string, GradleModel>();
  private readonly importing = new Map<string, Promise<GradleModel>>();
  private readonly staleRoots = new Set<string>();
  private readonly compiled = new Map<string, Compiled>();
  private readonly dirty = new Set<string>();
  /** Modules with a Kotlin or Java file saved this session: their Gradle jars may be out of date. */
  private readonly edited = new Set<string>();
  private readonly gradleCompiled = new Set<string>();
  private readonly lenses = new PreviewLenses();
  private compileStamps = 0;
  /** The file the panel keeps showing while other files are edited. */
  private pinned?: string;
  private idleStatus = { text: "$(open-preview) Preview", tooltip: "Show Compose Preview" };
  private tools?: Promise<Tools>;

  private pendingFile?: string;
  private running = false;
  private idleWaiters: (() => void)[] = [];
  /** Counts what changes a render's outcome (saves, imports, actions), to drop duplicate requests. */
  private changes = 0;
  private inflight?: { file: string; changes: number };
  private renders = 0;
  private shown?: { file: string; root: string; project: string };

  readonly api: Api = {
    onDidRender: this.onDidRenderEmitter.event,
    show: () => this.show(),
    whenIdle: () => (this.running ? new Promise<void>((resolve) => this.idleWaiters.push(resolve)) : Promise.resolve()),
  };

  constructor(private readonly context: vscode.ExtensionContext) {
    this.work = (context.storageUri ?? vscode.Uri.joinPath(context.globalStorageUri, "no-workspace")).fsPath;
    fs.mkdirSync(this.work, { recursive: true });
    this.panel = new PreviewPanel(context.extensionUri, [vscode.Uri.file(this.work)]);
    this.status.text = "$(open-preview) Preview";
    this.status.tooltip = "Show Compose Preview";
    this.status.command = "composePreview.show";

    const d = this.disposables;
    d.push(
      this.out,
      this.status,
      this.panel,
      this.lenses,
      vscode.languages.registerCodeLensProvider({ scheme: "file", pattern: "**/*.kt" }, this.lenses),
      vscode.commands.registerCommand("composePreview.show", () => this.show()),
      vscode.commands.registerCommand("composePreview.showFunction", (file: string, method: string) => this.showFunction(file, method)),
      vscode.commands.registerCommand("composePreview.togglePin", () => this.togglePin()),
      vscode.commands.registerCommand("composePreview.refreshModel", () => {
        this.changes++;
        for (const r of this.models.keys()) this.staleRoots.add(r);
        this.refreshActive();
      }),
      vscode.commands.registerCommand("composePreview.restartRenderer", async () => {
        (await this.tools)?.renderer.restart();
        this.changes++;
        this.refreshActive();
      }),
      vscode.commands.registerCommand("composePreview.showLog", () => this.out.show()),
      vscode.workspace.onDidSaveTextDocument((doc) => this.onSave(doc)),
      vscode.window.onDidChangeActiveTextEditor((e) => {
        this.updateStatusBar(e);
        if (e && isKotlin(e.document) && this.panel.visible && !this.pinned) this.refresh(e.document.uri.fsPath);
      }),
      this.panel.onVisible(() => this.refreshActive()),
      this.panel.onMessage((m) => {
        if (m.type === "reveal") void this.reveal(m.method);
        else if (m.type === "action") this.onAction(m.id);
        else if (m.type === "pin") this.togglePin();
      }),
    );
    const buildFiles = vscode.workspace.createFileSystemWatcher("**/{build.gradle,build.gradle.kts,settings.gradle,settings.gradle.kts,gradle.properties,libs.versions.toml}");
    const resources = vscode.workspace.createFileSystemWatcher("**/src/*/res/**");
    for (const w of [buildFiles, resources]) {
      d.push(w);
      for (const ev of [w.onDidChange, w.onDidCreate, w.onDidDelete]) d.push(ev((uri) => this.onBuildInputChanged(uri)));
    }
    this.updateStatusBar(vscode.window.activeTextEditor);
  }

  private log(line: string) {
    this.out.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`);
  }

  private updateStatusBar(e: vscode.TextEditor | undefined) {
    if ((e && isKotlin(e.document)) || this.pinned) this.status.show();
    else this.status.hide();
  }

  private setIdleStatus(text: string, tooltip: string) {
    this.idleStatus = { text, tooltip };
    if (!this.running) {
      this.status.text = text;
      this.status.tooltip = tooltip;
    }
  }

  private show() {
    this.panel.show();
    this.refreshActive();
  }

  /** From a lens: shows the file's previews and scrolls to the function's. */
  private showFunction(file: string, method: string) {
    if (this.pinned && this.pinned !== file) this.setPin(file);
    this.panel.show();
    this.panel.post({ type: "focus", file, method });
    this.refresh(file);
  }

  private togglePin() {
    const e = vscode.window.activeTextEditor;
    const current = this.shown?.file ?? (e && isKotlin(e.document) ? e.document.uri.fsPath : undefined);
    this.setPin(this.pinned ? undefined : current);
    if (!this.pinned) this.refreshActive();
  }

  private setPin(file: string | undefined) {
    this.pinned = file;
    this.panel.post({ type: "pin", pinned: !!file, file });
    this.updateStatusBar(vscode.window.activeTextEditor);
  }

  private refreshActive() {
    const e = vscode.window.activeTextEditor;
    if (this.pinned) this.refresh(this.pinned);
    else if (e && isKotlin(e.document)) this.refresh(e.document.uri.fsPath);
    else if (this.shown) this.refresh(this.shown.file);
    else this.panel.post({ type: "status", text: "Open a Kotlin file to preview it", busy: false });
  }

  private onSave(doc: vscode.TextDocument) {
    const file = doc.uri.fsPath;
    if (!/\.(kt|java)$/.test(file)) return;
    this.changes++;
    for (const model of this.models.values()) {
      const m = model.moduleFor(file);
      if (m) {
        this.dirty.add(m.project);
        this.edited.add(m.project);
      }
    }
    if (this.panel.visible) this.refreshActive();
  }

  private onBuildInputChanged(uri: vscode.Uri) {
    if (uri.fsPath.split(path.sep).includes("build")) return;
    this.changes++;
    for (const root of this.models.keys()) if (uri.fsPath.startsWith(root + path.sep)) this.staleRoots.add(root);
    if (this.panel.visible && /[\\/]res[\\/]/.test(uri.fsPath)) this.refreshActive();
  }

  /** Queues a refresh of the file's previews; only the latest request waits. */
  private refresh(file: string) {
    // The render in progress already shows this file as it is now.
    if (!this.pendingFile && this.inflight?.file === file && this.inflight.changes === this.changes) return;
    this.pendingFile = file;
    if (this.running) return;
    this.running = true;
    void (async () => {
      while (this.pendingFile) {
        const f = this.pendingFile;
        this.pendingFile = undefined;
        this.inflight = { file: f, changes: this.changes };
        await this.pipeline(f);
        this.inflight = undefined;
      }
      this.running = false;
      for (const w of this.idleWaiters.splice(0)) w();
    })();
  }

  private async pipeline(file: string) {
    let project = "";
    let compileMs = 0;
    let compiledNow: string[] = [];
    try {
      const ws = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
      const root = ws && gradleRoot(file, ws.uri.fsPath);
      if (!root) throw new ProblemError("Not in a Gradle build", `${file} isn't inside a Gradle build of this workspace.`);
      const model = await this.model(root);
      const m = model.moduleFor(file);
      if (!m) throw new ProblemError("Not in a module", `The Gradle import found no module for ${vscode.workspace.asRelativePath(file)}.`, [{ id: "reimport", label: "Re-import Gradle project" }]);
      project = m.project;
      this.shown = { file, root, project };
      const r = this.checkModule(m, file);
      const tools = await this.toolchain();
      const chain = await this.compileChain(model, m, root, tools);
      const compiled = chain.target;
      compileMs = chain.ms;
      compiledNow = chain.compiled;
      // Upstream modules edited this session run from their new classes, not Gradle's jars.
      const runtime = substituteClassPath(r.runtimeClassPath, chain.dirs);
      const upstreamDirs = [...chain.dirs.values()].map((d) => d.dir).filter((d) => runtime.includes(d));

      this.status.text = "$(sync~spin) Preview";
      this.panel.post({ type: "status", text: `Rendering ${path.basename(file)}…`, busy: true });
      const text = await readText(file);
      const init: InitParams = {
        layoutlibDir: tools.layoutlibDataDir,
        fontsPath: r.fontsPath,
        resourceApk: r.resourceApk!,
        namespace: r.namespace,
        // The test component's R classes carry the resource APK's ids, so they go first.
        classPath: [compiled.classesDir, ...r.rJars, ...runtime],
        projectClassPath: [compiled.classesDir, ...upstreamDirs, ...r.rJars],
      };
      const outDir = path.join(this.work, "png", String(++this.renders));
      const reply = await tools.renderer.render(init, r.androidJar, { classesDirs: [compiled.classesDir], classes: fileClasses(text, file), outDir });
      this.showResults(file, text, reply, compiled, chain);
      this.cleanImages();
      this.log(`${path.basename(file)}: ${reply.results.length} previews, render ${reply.ms} ms (bootstrap ${reply.bootstrapMs} ms), ${JSON.stringify(reply.stats)}`);
      this.onDidRenderEmitter.fire({ file, project, compileMs, compiled: compiledNow, reply });
    } catch (e) {
      const p = e instanceof ProblemError ? e : new ProblemError("Preview failed", (e as Error).message ?? String(e), [{ id: "log", label: "Show log" }]);
      this.log(`${p.title}: ${p.detail}`);
      this.panel.post({ type: "problem", title: p.title, detail: p.detail, actions: p.actions });
      this.panel.post({ type: "status", text: path.basename(file), busy: false });
      this.setIdleStatus("$(error) Preview", `Compose Preview: ${p.title}`);
      this.onDidRenderEmitter.fire({ file, project, compileMs, compiled: compiledNow, problem: `${p.title}: ${p.detail}` });
    } finally {
      this.status.text = this.idleStatus.text;
      this.status.tooltip = this.idleStatus.tooltip;
    }
  }

  private checkModule(m: ModuleModel, file: string) {
    if (m.errors.length) throw new ProblemError(`The import of ${m.project} has errors`, m.errors.join("\n"), [{ id: "reimport", label: "Re-import Gradle project" }]);
    const r = m.render;
    if (!r) throw new ProblemError("No Compose here", `${m.project} doesn't apply the Compose compiler plugin, so it has no previews to render.`);
    if (!r.resourceApk) throw new ProblemError(`No resources for ${m.project}`, "The import didn't produce the linked resources of the module.", [{ id: "reimport", label: "Re-import Gradle project" }]);
    if (!m.compile.sources.includes(file)) {
      throw new ProblemError("Not in the previewed variant", `${vscode.workspace.asRelativePath(file)} isn't a source of ${m.project}'s ${m.variant} variant.`, [{ id: "reimport", label: "Re-import Gradle project" }]);
    }
    // ComposeViewAdapter, which renders a preview, is in ui-tooling (not ui-tooling-preview or -data).
    if (!r.runtimeClassPath.some((p) => /^ui-tooling(?!-preview|-data)/.test(path.basename(p)))) {
      this.log(`${m.project}: androidx.compose.ui:ui-tooling isn't on the ${m.variant} runtime class path; rendering may fail`);
    }
    return r;
  }

  private async model(root: string): Promise<GradleModel> {
    const have = this.models.get(root);
    if (have && !this.staleRoots.has(root)) return have;
    let p = this.importing.get(root);
    if (!p) {
      this.panel.post({ type: "status", text: "Importing the Gradle project…", busy: true });
      this.status.text = "$(sync~spin) Preview";
      const config = vscode.workspace.getConfiguration("composePreview");
      p = (async () => {
        const jdk = await findJdk(config.get("javaHome", ""));
        return vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Compose Preview: importing Gradle project" }, () =>
          importModel(root, {
            initScript: this.context.asAbsolutePath(path.join("gradle", "compose-preview.init.gradle")),
            variant: config.get("variant", ""),
            extraArgs: config.get<string[]>("gradleArgs", []),
            javaHome: jdk.home,
            log: (l) => this.log(l),
          }),
        );
      })();
      this.importing.set(root, p);
    }
    try {
      const model = await p;
      this.models.set(root, model);
      this.staleRoots.delete(root);
      // A new model may change class paths; compile again.
      for (const m of model.modules) this.dirty.add(m.project);
      return model;
    } catch (e) {
      throw new ProblemError("Gradle import failed", (e as Error).message, [
        { id: "reimport", label: "Try again" },
        { id: "log", label: "Show log" },
      ]);
    } finally {
      this.importing.delete(root);
    }
  }

  private toolchain(): Promise<Tools> {
    if (!this.tools) {
      this.tools = (async () => {
        const config = vscode.workspace.getConfiguration("composePreview");
        const kc = findKc(config.get("kcPath", ""), vscode.extensions.getExtension("barteo.kcls")?.extensionPath);
        const jdk = await findJdk(config.get("javaHome", ""));
        const daemonJar = this.context.asAbsolutePath(path.join("dist", "daemon.jar"));
        if (!fs.existsSync(daemonJar)) throw new Error(`${daemonJar} is missing: run npm run build-daemon`);
        const tc = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Compose Preview" },
          (progress) => ensureRendererToolchain(this.context.globalStorageUri.fsPath, daemonJar, jdk, { report: (message) => progress.report({ message }) }),
        );
        this.log(`kc: ${kc}; JDK ${jdk.major}: ${jdk.home}; layoutlib data: ${tc.layoutlibDataDir}`);
        const tools: Tools = {
          jdk,
          compiler: new Compiler(kc, jdk.javac, (l) => this.log(l)),
          renderer: new Renderer(tc, jdk.java, daemonJar, (l) => this.log(l)),
          layoutlibDataDir: tc.layoutlibDataDir,
        };
        this.disposables.push(tools.compiler, tools.renderer);
        return tools;
      })();
      this.tools.catch(() => (this.tools = undefined));
    }
    return this.tools.catch((e) => {
      throw new ProblemError("Compose Preview isn't set up", (e as Error).message, [{ id: "log", label: "Show log" }]);
    });
  }

  /**
   * Compiles the module, after the upstream modules that edits must reach it through (see
   * GradleModel.chain); each one compiles against the new classes of those before it.
   */
  private async compileChain(model: GradleModel, m: ModuleModel, root: string, tools: Tools) {
    const dirs = new Map<string, ClassesDir>();
    const compiled: string[] = [];
    let ms = 0;
    for (const x of model.chain(m, this.edited)) {
      try {
        const c = await this.compile(x, root, tools, dirs);
        dirs.set(x.projectDir, { dir: c.classesDir, shadow: c.byGradle });
        if (c.fresh) {
          compiled.push(x.project);
          ms += c.ms;
        }
      } catch (e) {
        // Only an edited module has to compile; one in between keeps its Gradle jar.
        if (this.edited.has(x.project)) throw e;
        this.log(`${x.project}: using its Gradle jar for ${m.project}, since it didn't compile${e instanceof ProblemError ? ": " + e.detail.split("\n")[0] : ""}`);
      }
    }
    const target = await this.compile(m, root, tools, dirs);
    if (target.fresh) {
      compiled.push(m.project);
      ms += target.ms;
    }
    return { target, dirs, compiled, ms };
  }

  private async compile(m: ModuleModel, root: string, tools: Tools, upstream: Map<string, ClassesDir>): Promise<Compiled & { fresh: boolean }> {
    const settings = { ...m.compile, classPath: substituteClassPath(m.compile.classPath, upstream) };
    const stamps = new Map([...this.compiled.values()].map((c) => [c.classesDir, c.stamp]));
    const inputs = settings.classPath.filter((e) => stamps.has(e)).map((e) => `${e}@${stamps.get(e)}`).join(";");
    const have = this.compiled.get(m.project);
    const byGradle = this.gradleCompiled.has(m.project);
    if (have && !this.dirty.has(m.project) && have.byGradle === byGradle && (byGradle || have.inputs === inputs)) return { ...have, fresh: false };
    let compiled: Compiled;
    if (byGradle) {
      this.panel.post({ type: "status", text: `Compiling ${m.project} with Gradle (kotlinc)…`, busy: true });
      const started = Date.now();
      await runGradle(root, [m.compile.task], { javaHome: tools.jdk.home, log: (l) => this.log(l) }).catch((e) => {
        throw new ProblemError(`Gradle couldn't compile ${m.project}`, (e as Error).message, [{ id: "log", label: "Show log" }]);
      });
      compiled = { classesDir: m.compile.output!, ms: Date.now() - started, byGradle, inputs, stamp: ++this.compileStamps };
    } else {
      this.panel.post({ type: "status", text: `Compiling ${m.project} with kc…`, busy: true });
      const dir = path.join(this.work, "classes", m.project.replace(/^:/, "").replace(/:/g, "_") || "root");
      const res = await tools.compiler.compile(m, dir, settings);
      if (res.unknownPlugins.length) this.log(`${m.project}: kc leaves out compiler plugins ${res.unknownPlugins.join(", ")}`);
      if (!res.ok) {
        const actions = m.compile.output ? [{ id: `gradle:${m.project}`, label: `Compile ${m.project} with Gradle (kotlinc)` }] : [];
        throw new ProblemError(`kc couldn't compile ${m.project}`, trimOutput(res.output), [...actions, { id: "log", label: "Show log" }]);
      }
      compiled = { classesDir: res.classesDir, ms: res.ms, byGradle, inputs, stamp: ++this.compileStamps };
    }
    this.compiled.set(m.project, compiled);
    this.dirty.delete(m.project);
    return { ...compiled, fresh: true };
  }

  private showResults(file: string, text: string, reply: RenderReply, compiled: Compiled, chain: { compiled: string[]; ms: number }) {
    const method = (r: PreviewResult) => r.methodFQN.slice(r.methodFQN.lastIndexOf(".") + 1);
    const order = (r: PreviewResult) => {
      const line = functionLine(text, method(r));
      return line < 0 ? Number.MAX_SAFE_INTEGER : line;
    };
    const label = (r: PreviewResult) => [previewLabel(r.previewParams), r.parameterIndex === undefined ? "" : `#${r.parameterIndex}`].filter(Boolean).join(" ");
    const results = [...reply.results].sort(
      (a, b) => order(a) - order(b) || previewLabel(a.previewParams).localeCompare(previewLabel(b.previewParams)) || (a.parameterIndex ?? 0) - (b.parameterIndex ?? 0),
    );
    const cards: Card[] = results.map((r) => ({
      id: r.previewId,
      method: method(r),
      label: label(r),
      image: r.imagePath && fs.existsSync(r.imagePath) ? this.panel.imageUri(r.imagePath) : undefined,
      error: r.error ? errorCard(r) : undefined,
    }));
    const failed = cards.filter((c) => c.error).length;
    const how = compiled.byGradle ? "kotlinc" : "kc";
    const upstream = chain.compiled.length > 1 ? ` (${chain.compiled.length} modules)` : "";
    const compileText = chain.compiled.length ? `${how} ${chain.ms} ms${upstream}` : `${how}: up to date`;
    const summary = `${cards.length} preview${cards.length === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""} · ${compileText} · render ${reply.ms} ms`;
    this.panel.post({ type: "previews", file, cards, summary });
    const byFunction = new Map<string, FunctionResult>();
    for (const c of cards) {
      const f = byFunction.get(c.method) ?? { images: 0, failed: 0 };
      f.images++;
      if (c.error) f.failed++;
      byFunction.set(c.method, f);
    }
    this.lenses.update(file, byFunction);
    if (failed) this.setIdleStatus("$(warning) Preview", `Compose Preview: ${failed} of ${cards.length} previews failed`);
    else this.setIdleStatus("$(open-preview) Preview", `Compose Preview: ${cards.length} previews of ${path.basename(file)}`);
    this.panel.post({ type: "status", text: `${path.basename(file)} · ${new Date().toLocaleTimeString()}`, busy: false });
  }

  private cleanImages() {
    const dir = path.join(this.work, "png");
    for (const name of fs.readdirSync(dir)) {
      if (Number(name) < this.renders - 1) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
  }

  private async reveal(method: string) {
    const file = this.shown?.file;
    if (!file) return;
    const doc = await vscode.workspace.openTextDocument(file);
    const line = functionLine(doc.getText(), method);
    const editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preserveFocus: false });
    if (line >= 0) {
      const pos = new vscode.Position(line, doc.lineAt(line).firstNonWhitespaceCharacterIndex);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
  }

  private onAction(id: string) {
    const shown = this.shown;
    this.changes++;
    if (id === "log") this.out.show();
    else if (id === "reimport") {
      if (shown) this.staleRoots.add(shown.root);
      this.refreshActive();
    } else if (id.startsWith("gradle:") && shown) {
      const project = id.slice("gradle:".length);
      this.gradleCompiled.add(project);
      this.dirty.add(project);
      this.refresh(shown.file);
    }
  }

  dispose() {
    for (const d of this.disposables) d.dispose();
  }
}

function isKotlin(doc: vscode.TextDocument): boolean {
  return doc.uri.scheme === "file" && doc.uri.fsPath.endsWith(".kt");
}

async function readText(file: string): Promise<string> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file);
  return open ? open.getText() : fs.promises.readFile(file, "utf8");
}

function trimOutput(s: string): string {
  const lines = s.split(/\r?\n/).filter((l) => l.trim());
  return lines.length > 60 ? [...lines.slice(0, 60), `… ${lines.length - 60} more lines`].join("\n") : lines.join("\n");
}

function errorCard(r: PreviewResult): Card["error"] {
  const e = r.error!;
  const details: string[] = [];
  for (const p of e.problems) {
    const html = (p.html ?? "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
    if (html) details.push(html);
    if (p.stackTrace) details.push(p.stackTrace);
  }
  for (const b of e.brokenClasses) details.push(`Broken class ${b.className}:\n${b.stackTrace}`);
  if (e.missingClasses.length) details.push(`Missing classes: ${e.missingClasses.join(", ")}`);
  if (!details.length && e.stackTrace) details.push(e.stackTrace);
  return { status: e.status ?? "Render failed", message: (e.message ?? "").split("\n")[0], details: details.join("\n\n") };
}
