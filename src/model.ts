// The Gradle import: runs the init script, reads each module's model JSON, and maps files to modules.
import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { CompileSettings } from "./kotlin";

export interface RenderInputs {
  resourceMode: string;
  namespace: string;
  resourceApk: string | null;
  rJars: string[];
  runtimeClassPath: string[];
  androidJar: string[];
  fontsPath: string;
}

export interface ModuleModel {
  project: string;
  projectDir: string;
  variant: string;
  kind: "android-library" | "android-application" | "jvm";
  compile: CompileSettings;
  render?: RenderInputs;
  errors: string[];
}

export interface ImportOptions {
  initScript: string;
  variant: string;
  extraArgs: string[];
  javaHome?: string;
  log: (line: string) => void;
  cancel?: AbortSignal;
}

export class GradleModel {
  private readonly sources = new Map<string, ModuleModel>();

  constructor(readonly root: string, readonly modules: ModuleModel[], readonly importedAt: number) {
    for (const m of modules) for (const s of m.compile.sources) this.sources.set(s, m);
  }

  /** The module that compiles the file, else the module whose directory holds it. */
  moduleFor(file: string): ModuleModel | undefined {
    const direct = this.sources.get(file);
    if (direct) return direct;
    let best: ModuleModel | undefined;
    for (const m of this.modules) {
      if (file.startsWith(m.projectDir + path.sep) && (!best || m.projectDir.length > best.projectDir.length)) best = m;
    }
    return best;
  }

  byProject(project: string): ModuleModel | undefined {
    return this.modules.find((m) => m.project === project);
  }

  /**
   * The upstream modules of m that must be compiled again for edits in `edited` to reach it: the
   * edited ones and those depending on one, upstream first.
   */
  chain(m: ModuleModel, edited: Set<string>): ModuleModel[] {
    const isEdited = (x: ModuleModel) => edited.has(x.project);
    const ups = this.upstream(m);
    // A module's upstream set strictly contains each of its upstream modules' sets, so ordering by
    // size is a topological order.
    return ups
      .filter((x) => isEdited(x) || this.upstream(x).some(isEdited))
      .map((x) => ({ x, n: this.upstream(x).length }))
      .sort((a, b) => a.n - b.n || a.x.project.localeCompare(b.x.project))
      .map((e) => e.x);
  }

  /** The modules whose jars are on m's runtime class path, by their build directories. */
  upstream(m: ModuleModel): ModuleModel[] {
    const cp = [...(m.render?.runtimeClassPath ?? []), ...m.compile.classPath];
    return this.modules.filter((o) => o !== m && cp.some((e) => e.startsWith(path.join(o.projectDir, "build") + path.sep)));
  }
}

/** A module's classes compiled outside Gradle's jars, to put on others' class paths. */
export interface ClassesDir {
  dir: string;
  /**
   * Keep the module's jars after the directory, which then only shadows them. For kotlinc's output
   * (the Gradle fallback), which lacks the module's Java classes.
   */
  shadow?: boolean;
}

/**
 * Replaces other modules' class outputs on a class path with directories they were compiled into.
 * `dirs` is keyed by module directory. A module's outputs are the entries under its build directory
 * other than R jars and Java resources (classes.jar, libs/*.jar); the directory takes the place of
 * the first one.
 */
export function substituteClassPath(cp: string[], dirs: Map<string, ClassesDir>): string[] {
  if (!dirs.size) return cp;
  const out: string[] = [];
  const done = new Set<string>();
  for (const e of cp) {
    const owner = classOutputOwner(e, dirs.keys());
    if (owner === undefined) {
      out.push(e);
      continue;
    }
    const d = dirs.get(owner)!;
    if (!done.has(owner)) {
      done.add(owner);
      out.push(d.dir);
    }
    if (d.shadow) out.push(e);
  }
  return out;
}

function classOutputOwner(entry: string, projectDirs: Iterable<string>): string | undefined {
  if (path.basename(entry) === "R.jar") return undefined;
  for (const d of projectDirs) {
    const build = path.join(d, "build") + path.sep;
    if (entry.startsWith(build) && !entry.slice(build.length).startsWith("resources" + path.sep)) return d;
  }
  return undefined;
}

/** The Gradle build a file belongs to: its topmost ancestor (within the workspace folder) with a settings file. */
export function gradleRoot(file: string, workspaceFolder: string): string | undefined {
  let found: string | undefined;
  for (let dir = path.dirname(file); dir.startsWith(workspaceFolder); dir = path.dirname(dir)) {
    if (["settings.gradle.kts", "settings.gradle"].some((f) => fs.existsSync(path.join(dir, f)))) found = dir;
    if (dir === path.dirname(dir)) break;
  }
  return found;
}

export async function importModel(root: string, opts: ImportOptions): Promise<GradleModel> {
  const wrapper = path.join(root, process.platform === "win32" ? "gradlew.bat" : "gradlew");
  const cmd = fs.existsSync(wrapper) ? wrapper : "gradle";
  const args = ["-q", "--console=plain", "-I", opts.initScript];
  if (opts.variant) args.push(`-PcomposePreview.variant=${opts.variant}`);
  args.push(...opts.extraArgs, "composePreviewModel");
  opts.log(`$ ${cmd} ${args.join(" ")}`);
  const env = { ...process.env };
  if (opts.javaHome && !env.JAVA_HOME) env.JAVA_HOME = opts.javaHome;
  const started = Date.now();
  const { code, stdout, stderr } = await run(cmd, args, root, env, opts.cancel, opts.log);
  const paths = stdout.split(/\r?\n/).filter((l) => l.startsWith("COMPOSE_PREVIEW_MODEL ")).map((l) => l.slice(22).trim());
  if (code !== 0) {
    const tail = stderr.split(/\r?\n/).filter((l) => l.trim()).slice(-25).join("\n");
    throw new Error(`Gradle import failed (exit ${code}):\n${tail}`);
  }
  const modules = paths.map((p) => JSON.parse(fs.readFileSync(p, "utf8")) as ModuleModel);
  opts.log(`imported ${modules.length} modules in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return new GradleModel(root, modules, Date.now());
}

/** Runs Gradle tasks in the build, such as a module's Kotlin compile for the kotlinc fallback. */
export async function runGradle(root: string, tasks: string[], opts: Omit<ImportOptions, "initScript" | "variant" | "extraArgs">): Promise<void> {
  const wrapper = path.join(root, process.platform === "win32" ? "gradlew.bat" : "gradlew");
  const cmd = fs.existsSync(wrapper) ? wrapper : "gradle";
  const args = ["-q", "--console=plain", ...tasks];
  opts.log(`$ ${cmd} ${args.join(" ")}`);
  const env = { ...process.env };
  if (opts.javaHome && !env.JAVA_HOME) env.JAVA_HOME = opts.javaHome;
  const { code, stderr } = await run(cmd, args, root, env, opts.cancel, opts.log);
  if (code !== 0) throw new Error(`${tasks.join(" ")} failed (exit ${code}):\n${stderr.split(/\r?\n/).filter((l) => l.trim()).slice(-25).join("\n")}`);
}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, cancel: AbortSignal | undefined, log: (l: string) => void) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env, signal: cancel });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => {
      stderr += d;
      for (const line of String(d).split(/\r?\n/)) if (line.trim()) log(line);
    });
    p.on("error", reject);
    p.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}
