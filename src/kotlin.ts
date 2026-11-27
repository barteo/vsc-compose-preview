// Helpers that read Kotlin source text and build kc's arguments. They don't import vscode, so the
// unit tests run them in plain Node.
import * as path from "path";

/** A module's compile settings, as the init script writes them (model JSON "compile"). */
export interface CompileSettings {
  task: string;
  sources: string[];
  classPath: string[];
  friendPaths: string[];
  moduleName: string | null;
  jvmTarget: string | null;
  jdkHome: string | null;
  noJdk: boolean;
  optIns: string[];
  explicitApi: string | null;
  plugins: string[];
  output: string | null;
}

const PLUGIN_FLAGS: Record<string, string> = {
  compose: "-compose",
  serialization: "-serialization",
  parcelize: "-parcelize",
  metro: "-metro",
};

/** Strips comments and string contents well enough to find declarations by regular expression. */
function code(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length))
    .replace(/"""[\s\S]*?"""/g, (m) => '"' + m.slice(1, -1).replace(/[^\n]/g, " ") + '"')
    .replace(/"(?:\\.|[^"\\\n])*"/g, (m) => '"' + " ".repeat(m.length - 2) + '"');
}

export function packageName(text: string): string {
  const m = /^\s*package\s+([\w.`]+)/m.exec(code(text));
  return m ? m[1].replace(/`/g, "") : "";
}

/** The JVM class of a file's top-level functions: @file:JvmName, else FileNameKt. */
export function facadeClass(text: string, fileName: string): string {
  const pkg = packageName(text);
  const jvmName = /@file\s*:\s*JvmName\s*\(\s*"([^"]+)"\s*\)/.exec(text);
  const base = path.basename(fileName).replace(/\.kts?$/, "");
  const simple = jvmName ? jvmName[1] : base.charAt(0).toUpperCase() + base.slice(1) + "Kt";
  return pkg ? `${pkg}.${simple}` : simple;
}

/**
 * The classes a file declares at top level plus its facade: previews in them belong to the file.
 * Nested classes are matched by prefix (Outer$Inner) where they are used.
 */
export function fileClasses(text: string, fileName: string): string[] {
  const pkg = packageName(text);
  const src = code(text);
  const out = new Set<string>([facadeClass(text, fileName)]);
  const re = /^(?:[ \t]*@[\w.]+(?:\([^)]*\))?[ \t]*)*(?:(?:public|internal|private|data|sealed|abstract|open|enum|value|inline|annotation|expect|actual)[ \t]+)*(?:class|object|interface)[ \t]+`?(\w+)/gm;
  for (let m; (m = re.exec(src)); ) out.add(pkg ? `${pkg}.${m[1]}` : m[1]);
  return [...out];
}

/** The 0-based line of `fun name(` in the file, or -1. */
export function functionLine(text: string, name: string): number {
  const src = code(text);
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\bfun\\s+(?:<[^>]*>\\s*)?(?:[\\w.]+(?:<[^>]*>)?\\??\\.)?\`?${esc}\`?\\s*\\(`);
  const m = re.exec(src);
  return m ? src.slice(0, m.index).split("\n").length - 1 : -1;
}

/**
 * Functions annotated with something named like a preview: @Preview, @PreviewLightDark, or a
 * project's own multipreview such as @ThemePreviews. Used for lenses before the first render; the
 * renderer's discovery is the authority after it.
 */
export function previewFunctions(text: string): { name: string; line: number }[] {
  const src = code(text);
  const out: { name: string; line: number }[] = [];
  const re = /((?:@[\w.]+(?:\s*\([^)]*\))?\s*)+)(?:(?:public|internal|private|protected|inline)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.]+(?:<[^>]*>)?\??\.)?`?(\w+)`?\s*\(/g;
  for (let m; (m = re.exec(src)); ) {
    const names = [...m[1].matchAll(/@([\w.]+)/g)].map((a) => a[1].slice(a[1].lastIndexOf(".") + 1));
    if (!names.some((n) => /Preview/.test(n) && n !== "PreviewParameter")) continue;
    out.push({ name: m[2], line: src.slice(0, m.index + m[0].indexOf("fun")).split("\n").length - 1 });
  }
  return out;
}

/** Whether the text has something that looks like a preview (for a quick check before compiling). */
export function mentionsPreview(text: string): boolean {
  return /@\w*Preview\w*\b/.test(code(text));
}

/** A short label for a preview from its annotation parameters. */
export function previewLabel(params: Record<string, string>): string {
  const parts: string[] = [];
  if (params.name) parts.push(params.name);
  if (params.group) parts.push(params.group);
  if (params.device) parts.push(deviceLabel(params.device));
  if (params.widthDp || params.heightDp) parts.push(`${params.widthDp ?? "?"}×${params.heightDp ?? "?"} dp`);
  if (params.uiMode) parts.push((Number(params.uiMode) & 0x30) === 0x20 ? "dark" : `uiMode ${params.uiMode}`);
  if (params.fontScale && params.fontScale !== "1.0") parts.push(`font ×${params.fontScale}`);
  if (params.locale) parts.push(params.locale);
  if (params.apiLevel) parts.push(`API ${params.apiLevel}`);
  return parts.join(" · ");
}

function deviceLabel(device: string): string {
  const id = /^id:(.+)$/.exec(device);
  if (id) return id[1];
  const spec = /^spec:(.*)$/.exec(device);
  if (!spec) return device;
  const kv = Object.fromEntries(spec[1].split(",").map((s) => s.split("=").map((x) => x.trim())));
  if (kv.parent) return kv.parent;
  return kv.width && kv.height ? `${kv.width}×${kv.height}` : device;
}

/**
 * kc's arguments for a module, as kcls's run plan writes them. Class path entries that don't exist
 * are left out: kotlinc ignores them (KSP's empty classes output, for one) and kc doesn't.
 */
export function kcArgs(c: CompileSettings, outDir: string, exists: (p: string) => boolean): { args: string[]; unknownPlugins: string[] } {
  const cp = c.classPath.filter(exists);
  const args = ["-d", outDir, "-nowarn"];
  if (c.moduleName) args.push("-module-name", c.moduleName);
  if (cp.length) args.push("-cp", cp.join(path.delimiter));
  const friends = c.friendPaths.filter(exists);
  if (friends.length) args.push("-friend-paths", friends.join(path.delimiter));
  if (c.jvmTarget) args.push("-jvm-target", c.jvmTarget);
  if (c.jdkHome) args.push("-jdk-home", c.jdkHome);
  if (c.noJdk) args.push("-no-jdk");
  const unknownPlugins = c.plugins.filter((p) => !(p in PLUGIN_FLAGS));
  for (const p of c.plugins) if (p in PLUGIN_FLAGS) args.push(PLUGIN_FLAGS[p]);
  for (const o of c.optIns) args.push("-opt-in", o);
  if (c.explicitApi) args.push(`-Xexplicit-api=${c.explicitApi}`);
  args.push(...c.sources);
  return { args, unknownPlugins };
}
