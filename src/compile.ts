// Compiles modules with a long-lived `kc -serve` (one JSON array of arguments per line, answered by
// {code, out, exit}); it keeps the JDK's index and the libraries it read between compiles. Java
// sources then go to javac, as in kcls's run plan.
import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { CompileSettings, kcArgs } from "./kotlin";
import { ModuleModel } from "./model";

export interface CompileResult {
  ok: boolean;
  classesDir: string;
  ms: number;
  /** kc's or javac's diagnostics. */
  output: string;
  unknownPlugins: string[];
}

interface Answer {
  code: number;
  out: string;
  exit?: boolean;
}

export class Compiler {
  private proc?: ChildProcessWithoutNullStreams;
  private lines?: readline.Interface;
  private waiting: ((a: Answer) => void)[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly kc: string,
    private readonly javac: string,
    private readonly log: (line: string) => void,
  ) {}

  /**
   * Compiles a module into classesDir, replacing what was there. `settings` defaults to the module's
   * own; the chain passes them with upstream jars swapped for kc's directories. Compiles run one at a time.
   */
  compile(m: ModuleModel, classesDir: string, settings: CompileSettings = m.compile): Promise<CompileResult> {
    const run = this.queue.then(() => this.doCompile(m, classesDir, settings));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async doCompile(m: ModuleModel, classesDir: string, settings: CompileSettings): Promise<CompileResult> {
    const started = Date.now();
    fs.rmSync(classesDir, { recursive: true, force: true });
    fs.mkdirSync(classesDir, { recursive: true });
    const { args, unknownPlugins } = kcArgs(settings, classesDir, fs.existsSync);
    const answer = await this.call(args);
    const result: CompileResult = { ok: answer.code === 0, classesDir, ms: 0, output: answer.out, unknownPlugins };
    const java = settings.sources.filter((s) => s.endsWith(".java"));
    if (result.ok && java.length) {
      const cp = [classesDir, ...settings.classPath.filter(fs.existsSync)].join(path.delimiter);
      const j = await exec(this.javac, ["-nowarn", "-proc:none", "-d", classesDir, "-cp", cp, ...java]);
      result.ok = j.code === 0;
      result.output += j.output;
    }
    result.ms = Date.now() - started;
    this.log(`${m.project}: compiled in ${result.ms} ms${result.ok ? "" : " (failed)"}`);
    return result;
  }

  private call(args: string[]): Promise<Answer> {
    if (!this.proc) this.start();
    const p = this.proc!;
    return new Promise<Answer>((resolve) => {
      this.waiting.push(resolve);
      p.stdin.write(JSON.stringify(args) + "\n");
    }).then((a) => {
      // kc answers exit: true after a failure that isn't a diagnostic, and quits; the next compile
      // starts a new server.
      if (a.exit) this.stop();
      return a;
    });
  }

  private start() {
    this.log(`$ ${this.kc} -serve`);
    const p = spawn(this.kc, ["-serve"], { stdio: "pipe" });
    this.proc = p;
    this.lines = readline.createInterface({ input: p.stdout });
    this.lines.on("line", (line) => {
      const w = this.waiting.shift();
      if (!w) return;
      try {
        w(JSON.parse(line) as Answer);
      } catch {
        w({ code: 1, out: `kc -serve: unexpected output: ${line}\n`, exit: true });
      }
    });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => this.fail(`kc -serve could not start: ${e.message}`));
    p.on("exit", (code) => {
      if (this.proc === p) {
        this.proc = undefined;
        this.fail(`kc -serve exited (${code})${err ? ": " + err.trim() : ""}`);
      }
    });
  }

  private fail(message: string) {
    for (const w of this.waiting.splice(0)) w({ code: 1, out: message + "\n", exit: true });
  }

  private stop() {
    const p = this.proc;
    this.proc = undefined;
    this.lines?.close();
    p?.stdin.end();
    p?.kill();
  }

  dispose() {
    this.stop();
  }
}

function exec(cmd: string, args: string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args);
    let output = "";
    p.stdout.on("data", (d) => (output += d));
    p.stderr.on("data", (d) => (output += d));
    p.on("error", (e) => resolve({ code: -1, output: `${cmd}: ${e.message}\n` }));
    p.on("close", (code) => resolve({ code: code ?? -1, output }));
  });
}
