import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { GradleModel, gradleRoot, ModuleModel, substituteClassPath } from "../../src/model";

function module(project: string, dir: string, extra: Partial<ModuleModel> = {}): ModuleModel {
  return {
    project,
    projectDir: dir,
    variant: "debug",
    kind: "android-library",
    compile: {
      task: `${project}:compileDebugKotlin`,
      sources: [path.join(dir, "src/main/kotlin/A.kt")],
      classPath: [],
      friendPaths: [],
      moduleName: project,
      jvmTarget: "11",
      jdkHome: null,
      noJdk: false,
      optIns: [],
      explicitApi: null,
      plugins: ["compose"],
      output: null,
    },
    errors: [],
    ...extra,
  };
}

test("moduleFor maps sources, then the deepest module directory", () => {
  const ui = module(":core:ui", "/p/core/ui");
  const app = module(":app", "/p/app");
  const model = new GradleModel("/p", [ui, app], 0);
  assert.equal(model.moduleFor("/p/core/ui/src/main/kotlin/A.kt"), ui);
  assert.equal(model.moduleFor("/p/core/ui/src/test/kotlin/T.kt"), ui);
  assert.equal(model.moduleFor("/p/app/src/main/kotlin/A.kt"), app);
  assert.equal(model.moduleFor("/p/other/X.kt"), undefined);
});

test("upstream finds the modules whose build outputs are on the class path", () => {
  const model1 = module(":core:model", "/p/core/model");
  const ui = module(":core:ui", "/p/core/ui", {
    render: {
      resourceMode: "unitTest",
      namespace: "ui",
      resourceApk: "/p/core/ui/build/x.ap_",
      rJars: [],
      runtimeClassPath: ["/p/core/model/build/libs/model.jar", "/gradle/lib.jar"],
      androidJar: [],
      fontsPath: "",
    },
  });
  const model = new GradleModel("/p", [model1, ui], 0);
  assert.deepEqual(model.upstream(ui), [model1]);
  assert.deepEqual(model.upstream(model1), []);
});

test("gradleRoot is the topmost directory with a settings file", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "cp-"));
  fs.writeFileSync(path.join(ws, "settings.gradle.kts"), "");
  fs.mkdirSync(path.join(ws, "build-logic", "src"), { recursive: true });
  fs.writeFileSync(path.join(ws, "build-logic", "settings.gradle.kts"), "");
  fs.mkdirSync(path.join(ws, "core", "ui", "src"), { recursive: true });
  assert.equal(gradleRoot(path.join(ws, "core", "ui", "src", "A.kt"), ws), ws);
  assert.equal(gradleRoot(path.join(ws, "build-logic", "src", "B.kt"), ws), ws);
  assert.equal(gradleRoot(path.join(os.tmpdir(), "elsewhere", "C.kt"), ws), undefined);
  fs.rmSync(ws, { recursive: true, force: true });
});

test("substituteClassPath swaps a module's class jars for its classes directory, keeping R jars and resources", () => {
  const cp = [
    "/p/core/ui/build/intermediates/compile_r_class_jar/debug/R.jar",
    "/p/core/designsystem/build/intermediates/compile_library_classes_jar/debug/classes.jar",
    "/gradle/lib.jar",
    "/p/core/model/build/libs/model.jar",
    "/p/core/model/build/resources/main",
    "/p/core/designsystem/build/intermediates/other/classes.jar",
  ];
  const dirs = new Map([
    ["/p/core/designsystem", { dir: "/s/designsystem" }],
    ["/p/core/model", { dir: "/s/model" }],
  ]);
  assert.deepEqual(substituteClassPath(cp, dirs), [
    "/p/core/ui/build/intermediates/compile_r_class_jar/debug/R.jar",
    "/s/designsystem",
    "/gradle/lib.jar",
    "/s/model",
    "/p/core/model/build/resources/main",
  ]);
  assert.equal(substituteClassPath(cp, new Map()), cp);
  assert.deepEqual(substituteClassPath(cp.slice(1, 3), new Map([["/p/core/designsystem", { dir: "/k/ds", shadow: true }]])), [
    "/k/ds",
    "/p/core/designsystem/build/intermediates/compile_library_classes_jar/debug/classes.jar",
    "/gradle/lib.jar",
  ]);
});

test("chain lists edited upstream modules and those between them and the target, upstream first", () => {
  const rt = (...cp: string[]) => ({ resourceMode: "unitTest", namespace: "n", resourceApk: "a", rJars: [], runtimeClassPath: cp, androidJar: [], fontsPath: "" });
  const model1 = module(":core:model", "/p/core/model");
  const ds = module(":core:designsystem", "/p/core/designsystem", { render: rt("/p/core/model/build/libs/model.jar") });
  const analytics = module(":core:analytics", "/p/core/analytics");
  const ui = module(":core:ui", "/p/core/ui", {
    render: rt("/p/core/designsystem/build/x/classes.jar", "/p/core/model/build/libs/model.jar", "/p/core/analytics/build/x/classes.jar"),
  });
  const model = new GradleModel("/p", [ui, ds, analytics, model1], 0);
  assert.deepEqual(model.chain(ui, new Set([":core:model"])), [model1, ds]);
  assert.deepEqual(model.chain(ui, new Set([":core:designsystem"])), [ds]);
  assert.deepEqual(model.chain(ui, new Set([":core:ui"])), []);
  assert.deepEqual(model.chain(ds, new Set([":core:analytics"])), []);
});
