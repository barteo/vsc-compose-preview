// Finds kc and a JDK, and provides the pinned renderer and layoutlib: from Gradle's cache when they
// are there, else downloaded from Google's Maven repository and checked against their SHA-1.
import { execFile, spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as https from "https";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";

const execFileP = promisify(execFile);

// The renderer and layoutlib come as a pair: AGP's screenshot plugin 0.0.1-alpha16 uses these.
export const RENDERER_VERSION = "0.0.1-alpha16";
export const LAYOUTLIB_VERSION = "16.1.0-jdk17";

interface Artifact {
  group: string;
  name: string;
  version: string;
}

const ARTIFACTS = {
  renderer: { group: "com.android.tools.compose", name: "compose-preview-renderer", version: RENDERER_VERSION },
  layoutlib: { group: "com.android.tools.layoutlib", name: "layoutlib", version: LAYOUTLIB_VERSION },
  runtime: { group: "com.android.tools.layoutlib", name: "layoutlib-runtime", version: LAYOUTLIB_VERSION },
  resources: { group: "com.android.tools.layoutlib", name: "layoutlib-resources", version: LAYOUTLIB_VERSION },
} satisfies Record<string, Artifact>;

export interface RendererToolchain {
  rendererJar: string;
  layoutlibJar: string;
  layoutlibDataDir: string;
}

export interface Progress {
  report(message: string): void;
}

/** kc: the setting, else the kcls extension's bundled binary, else kc on PATH. */
export function findKc(setting: string, kclsExtensionPath: string | undefined): string {
  if (setting) {
    const p = setting.replace(/^~(?=$|\/)/, os.homedir());
    if (!fs.existsSync(p)) throw new Error(`composePreview.kcPath: ${p} doesn't exist`);
    return p;
  }
  if (kclsExtensionPath) {
    const p = path.join(kclsExtensionPath, "server", process.platform === "win32" ? "kc.exe" : "kc");
    if (fs.existsSync(p)) return p;
  }
  const onPath = which(process.platform === "win32" ? "kc.exe" : "kc");
  if (onPath) return onPath;
  throw new Error("kc not found: install the kcls extension, put kc on PATH, or set composePreview.kcPath");
}

export interface Jdk {
  home: string;
  java: string;
  javac: string;
  major: number;
}

/** A JDK 17+: the setting, else JAVA_HOME, else /usr/libexec/java_home on macOS, else java on PATH. */
export async function findJdk(setting: string): Promise<Jdk> {
  const candidates: string[] = [];
  if (setting) candidates.push(setting.replace(/^~(?=$|\/)/, os.homedir()));
  if (process.env.JAVA_HOME) candidates.push(process.env.JAVA_HOME);
  if (process.platform === "darwin") {
    try {
      candidates.push((await execFileP("/usr/libexec/java_home", ["-v", "17+"])).stdout.trim());
    } catch {
      // no JDK registered
    }
  }
  const java = which(process.platform === "win32" ? "java.exe" : "java");
  if (java) candidates.push(path.dirname(path.dirname(fs.realpathSync(java))));
  const errors: string[] = [];
  for (const home of candidates) {
    const exe = (n: string) => path.join(home, "bin", process.platform === "win32" ? `${n}.exe` : n);
    if (!fs.existsSync(exe("java"))) {
      errors.push(`${home}: no bin/java`);
      continue;
    }
    const major = await javaMajor(exe("java"));
    if (major < 17) {
      errors.push(`${home}: Java ${major}`);
      continue;
    }
    return { home, java: exe("java"), javac: exe("javac"), major };
  }
  throw new Error(`no JDK 17 or newer found (set composePreview.javaHome)${errors.length ? ": " + errors.join("; ") : ""}`);
}

async function javaMajor(java: string): Promise<number> {
  const { stderr } = await execFileP(java, ["-version"]);
  const m = /version "(\d+)(?:\.(\d+))?/.exec(stderr);
  if (!m) return 0;
  return m[1] === "1" ? Number(m[2]) : Number(m[1]);
}

function which(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // not here
    }
  }
  return undefined;
}

/**
 * The renderer jar, the layoutlib jar and layoutlib's data directory (the runtime jar extracted, with
 * the framework resources as data/framework_res.jar), under storageDir.
 */
export async function ensureRendererToolchain(storageDir: string, daemonJar: string, jdk: Jdk, progress: Progress): Promise<RendererToolchain> {
  const rendererJar = await artifact(ARTIFACTS.renderer, storageDir, progress);
  const layoutlibJar = await artifact(ARTIFACTS.layoutlib, storageDir, progress);
  const dataDir = path.join(storageDir, "layoutlib-data", LAYOUTLIB_VERSION);
  const marker = path.join(dataDir, ".complete");
  if (!fs.existsSync(marker)) {
    const runtimeJar = await artifact(ARTIFACTS.runtime, storageDir, progress);
    const resourcesJar = await artifact(ARTIFACTS.resources, storageDir, progress);
    progress.report("Extracting layoutlib data");
    const tmp = `${dataDir}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    await new Promise<void>((resolve, reject) => {
      const p = spawn(jdk.java, ["-cp", daemonJar, "Unzip", runtimeJar, tmp], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("error", reject);
      p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`extracting ${runtimeJar} failed: ${err}`))));
    });
    fs.mkdirSync(path.join(tmp, "data"), { recursive: true });
    fs.copyFileSync(resourcesJar, path.join(tmp, "data", "framework_res.jar"));
    fs.writeFileSync(path.join(tmp, ".complete"), "");
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dataDir), { recursive: true });
    fs.renameSync(tmp, dataDir);
  }
  return { rendererJar, layoutlibJar, layoutlibDataDir: dataDir };
}

function fileName(a: Artifact): string {
  return `${a.name}-${a.version}.jar`;
}

/** A Maven artifact: from Gradle's cache, else from storageDir, else downloaded there. */
async function artifact(a: Artifact, storageDir: string, progress: Progress): Promise<string> {
  const gradleHome = process.env.GRADLE_USER_HOME ?? path.join(os.homedir(), ".gradle");
  const cached = path.join(gradleHome, "caches", "modules-2", "files-2.1", a.group, a.name, a.version);
  if (fs.existsSync(cached)) {
    for (const hash of fs.readdirSync(cached)) {
      const p = path.join(cached, hash, fileName(a));
      if (fs.existsSync(p)) return p;
    }
  }
  const local = path.join(storageDir, "maven", a.group, a.name, a.version, fileName(a));
  if (fs.existsSync(local)) return local;
  const url = `https://dl.google.com/android/maven2/${a.group.replace(/\./g, "/")}/${a.name}/${a.version}/${fileName(a)}`;
  fs.mkdirSync(path.dirname(local), { recursive: true });
  const tmp = `${local}.download`;
  const expected = (await fetchText(`${url}.sha1`)).trim().split(/\s+/)[0];
  await download(url, tmp, (done, total) => progress.report(`Downloading ${a.name} ${a.version}: ${mb(done)}${total ? ` of ${mb(total)}` : ""}`));
  const actual = await sha1(tmp);
  if (actual !== expected) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`${fileName(a)}: SHA-1 ${actual}, expected ${expected}`);
  }
  fs.renameSync(tmp, local);
  return local;
}

function mb(n: number): string {
  return `${(n / 1048576).toFixed(0)} MB`;
}

function get(url: string, redirects = 5): Promise<import("http").IncomingMessage> {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          res.resume();
          resolve(get(new URL(res.headers.location, url).toString(), redirects - 1));
        } else if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`GET ${url}: HTTP ${res.statusCode}`));
        } else resolve(res);
      })
      .on("error", reject);
  });
}

async function fetchText(url: string): Promise<string> {
  const res = await get(url);
  let s = "";
  for await (const chunk of res) s += chunk;
  return s;
}

async function download(url: string, dest: string, onProgress: (done: number, total: number) => void): Promise<void> {
  const res = await get(url);
  const total = Number(res.headers["content-length"] ?? 0);
  let done = 0;
  let last = 0;
  const out = fs.createWriteStream(dest);
  for await (const chunk of res) {
    done += chunk.length;
    if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", () => r()));
    if (done - last > 4 * 1048576) {
      last = done;
      onProgress(done, total);
    }
  }
  await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
}

function sha1(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha1");
    fs.createReadStream(file)
      .on("data", (d) => h.update(d))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}
