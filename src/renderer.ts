// Runs ComposePreviewDaemon, the long-lived renderer. Every re-bootstrap leaks about 18 MB of
// Metaspace (the renderer keeps old class loaders), so the daemon is replaced before it fills up: a
// spare starts in the background, renders once to warm up, and takes over on the next request.
import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as readline from "readline";
import { RendererToolchain } from "./toolchain";

export interface InitParams {
  layoutlibDir: string;
  fontsPath: string;
  resourceApk: string;
  namespace: string;
  classPath: string[];
  projectClassPath: string[];
}

export interface RenderParams {
  classesDirs: string[];
  classes?: string[];
  outDir: string;
}

export interface PreviewError {
  status: string | null;
  message: string | null;
  stackTrace: string | null;
  problems: { html: string | null; stackTrace: string | null }[];
  brokenClasses: { className: string; stackTrace: string }[];
  missingClasses: string[];
}

export interface PreviewResult {
  previewId: string;
  methodFQN: string;
  previewParams: Record<string, string>;
  /** Which @PreviewParameter value this image is, when the preview has several. */
  parameterIndex?: number;
  imagePath?: string;
  error?: PreviewError;
}

export interface RenderReply {
  ms: number;
  bootstrapped: boolean;
  bootstrapMs: number;
  discoverMs: number;
  renderMs: number;
  results: PreviewResult[];
  stats: { bootstraps: number; heapUsedMb: number; metaspaceMb?: number };
}

const MAX_BOOTSTRAPS = 25;
const MAX_METASPACE_MB = 600;

class Daemon {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve: (r: any) => void; reject: (e: Error) => void }>();
  private seq = 0;
  private stderrTail: string[] = [];
  initKey?: string;
  dead = false;

  constructor(readonly javaCp: string, java: string, private readonly log: (l: string) => void, readonly name: string) {
    this.proc = spawn(java, ["-Xmx2g", "-XX:MaxMetaspaceSize=768m", "-Djava.awt.headless=true", "-cp", javaCp, "ComposePreviewDaemon"], { stdio: "pipe" });
    readline.createInterface({ input: this.proc.stdout }).on("line", (line) => {
      let r: any;
      try {
        r = JSON.parse(line);
      } catch {
        return;
      }
      const p = this.pending.get(r.id);
      if (!p) return;
      this.pending.delete(r.id);
      if (r.error) p.reject(new Error(`${r.error}\n${r.stackTrace ?? ""}`));
      else p.resolve(r);
    });
    readline.createInterface({ input: this.proc.stderr }).on("line", (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 40) this.stderrTail.shift();
    });
    this.proc.on("error", (e) => this.die(`the renderer could not start: ${e.message}`));
    this.proc.on("exit", (code) => this.die(`the renderer exited (${code})`));
  }

  private die(message: string) {
    if (this.dead) return;
    this.dead = true;
    const err = new Error(`${message}\n${this.stderrTail.slice(-15).join("\n")}`);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.log(`${this.name}: ${message}`);
  }

  call<T>(cmd: string, params: object): Promise<T> {
    if (this.dead) return Promise.reject(new Error("the renderer is not running"));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ ...params, id, cmd }) + "\n");
    });
  }

  async init(p: InitParams) {
    const key = JSON.stringify(p);
    if (this.initKey === key) return;
    await this.call("init", p);
    this.initKey = key;
  }

  shutdown() {
    if (this.dead) return;
    try {
      this.proc.stdin.write(JSON.stringify({ id: 0, cmd: "shutdown" }) + "\n");
      this.proc.stdin.end();
    } catch {
      // already gone
    }
    const p = this.proc;
    setTimeout(() => p.kill(), 10_000).unref();
  }
}

export class Renderer {
  private current?: Daemon;
  private spare?: Promise<Daemon | undefined>;
  private queue: Promise<unknown> = Promise.resolve();
  private names = 0;

  constructor(
    private readonly toolchain: RendererToolchain,
    private readonly java: string,
    private readonly daemonJar: string,
    private readonly log: (line: string) => void,
  ) {}

  /** Renders the previews of classesDirs; requests run one at a time. */
  render(init: InitParams, androidJar: string[], req: RenderParams): Promise<RenderReply> {
    const run = this.queue.then(() => this.doRender(init, androidJar, req));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private javaCp(androidJar: string[]): string {
    return [this.toolchain.layoutlibJar, this.toolchain.rendererJar, ...androidJar, this.daemonJar].join(path.delimiter);
  }

  private async doRender(init: InitParams, androidJar: string[], req: RenderParams): Promise<RenderReply> {
    const cp = this.javaCp(androidJar);
    if (this.spare) {
      const spare = await this.spare;
      this.spare = undefined;
      if (spare && !spare.dead && spare.javaCp === cp) {
        this.current?.shutdown();
        this.current = spare;
        this.log(`${spare.name}: took over`);
      } else spare?.shutdown();
    }
    if (!this.current || this.current.dead || this.current.javaCp !== cp) {
      this.current?.shutdown();
      this.current = this.newDaemon(cp);
    }
    const d = this.current;
    await d.init(init);
    let reply: RenderReply;
    try {
      reply = await d.call<RenderReply>("render", req);
    } catch (e) {
      if (d.dead) this.current = undefined;
      throw e;
    }
    const crashed = reply.results.some((r) => /Rendering disabled following a crash/.test(r.error?.message ?? ""));
    if (crashed) {
      this.log(`${d.name}: layoutlib crashed natively; restarting`);
      d.shutdown();
      this.current = undefined;
    } else if (reply.stats.bootstraps >= MAX_BOOTSTRAPS || (reply.stats.metaspaceMb ?? 0) >= MAX_METASPACE_MB) {
      this.log(`${d.name}: ${reply.stats.bootstraps} bootstraps, Metaspace ${reply.stats.metaspaceMb} MB; warming a replacement`);
      this.spare = this.warmSpare(cp, init, req);
    }
    return reply;
  }

  private newDaemon(cp: string): Daemon {
    const name = `renderer#${++this.names}`;
    this.log(`${name}: starting`);
    return new Daemon(cp, this.java, this.log, name);
  }

  private async warmSpare(cp: string, init: InitParams, req: RenderParams): Promise<Daemon | undefined> {
    const d = this.newDaemon(cp);
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "compose-preview-warm-"));
    try {
      await d.init(init);
      await d.call<RenderReply>("render", { ...req, outDir: out });
      return d;
    } catch (e) {
      this.log(`${d.name}: warm-up failed: ${(e as Error).message}`);
      d.shutdown();
      return undefined;
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  }

  restart() {
    this.current?.shutdown();
    this.current = undefined;
    void this.spare?.then((s) => s?.shutdown());
    this.spare = undefined;
  }

  dispose() {
    this.restart();
  }
}
