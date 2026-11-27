import assert from "node:assert/strict";
import { test } from "node:test";
import { CompileSettings, facadeClass, fileClasses, functionLine, kcArgs, mentionsPreview, previewFunctions, previewLabel } from "../../src/kotlin";

const SOURCE = `/*
 * package not.this
 */
package com.example.ui

import androidx.compose.ui.tooling.preview.Preview

// class NotAClass
private val s = "class AlsoNot"

@Preview(name = "Dark", uiMode = 0x21)
@Composable
private fun CardPreview() {}

internal data class Item(val id: Int)
@Immutable
sealed interface State
object Defaults {
    @Preview
    @Composable
    fun Nested() {}
}
fun <T> List<T>.extensionPreview() {}
`;

test("facadeClass uses FileNameKt, or @file:JvmName", () => {
  assert.equal(facadeClass(SOURCE, "/x/Card.kt"), "com.example.ui.CardKt");
  assert.equal(facadeClass(SOURCE, "/x/card.kt"), "com.example.ui.CardKt");
  assert.equal(facadeClass('@file:JvmName("Cards")\npackage a.b\n', "/x/Card.kt"), "a.b.Cards");
  assert.equal(facadeClass("fun f() {}", "/x/Top.kt"), "TopKt");
});

test("fileClasses lists the facade and top-level classes, skipping comments and strings", () => {
  assert.deepEqual(fileClasses(SOURCE, "/x/Card.kt").sort(), [
    "com.example.ui.CardKt",
    "com.example.ui.Defaults",
    "com.example.ui.Item",
    "com.example.ui.State",
  ]);
});

test("functionLine finds a function's declaration line", () => {
  assert.equal(functionLine(SOURCE, "CardPreview"), 12);
  assert.equal(functionLine(SOURCE, "Nested"), 20);
  assert.equal(functionLine(SOURCE, "extensionPreview"), 22);
  assert.equal(functionLine(SOURCE, "Missing"), -1);
});

test("mentionsPreview sees preview annotations, not comments", () => {
  assert.ok(mentionsPreview(SOURCE));
  assert.ok(mentionsPreview("@DevicePreviews fun A() {}"));
  assert.ok(!mentionsPreview("// @Preview\nfun A() {}"));
});

test("previewLabel summarizes annotation parameters", () => {
  assert.equal(previewLabel({}), "");
  assert.equal(previewLabel({ name: "Dark", uiMode: "33" }), "Dark · dark");
  assert.equal(previewLabel({ device: "spec:width=1280dp,height=800dp,dpi=240" }), "1280dp×800dp");
  assert.equal(previewLabel({ name: "phone", device: "spec:id=reference_phone,shape=Normal,width=411,height=891,unit=dp,dpi=420" }), "phone · 411×891");
  assert.equal(previewLabel({ device: "id:pixel_5", fontScale: "1.5" }), "pixel_5 · font ×1.5");
  assert.equal(previewLabel({ widthDp: "891", heightDp: "411" }), "891×411 dp");
});

test("kcArgs builds kc's arguments and drops missing class path entries", () => {
  const c: CompileSettings = {
    task: ":m:compileDebugKotlin",
    sources: ["/m/A.kt", "/m/B.java"],
    classPath: ["/cp/a.jar", "/cp/missing", "/cp/b.jar"],
    friendPaths: [],
    moduleName: "m",
    jvmTarget: "11",
    jdkHome: "/jdk",
    noJdk: false,
    optIns: ["kotlin.RequiresOptIn"],
    explicitApi: null,
    plugins: ["compose", "com.example:other"],
    output: null,
  };
  const { args, unknownPlugins } = kcArgs(c, "/out", (p) => p !== "/cp/missing");
  assert.deepEqual(args, [
    "-d", "/out", "-nowarn", "-module-name", "m", "-cp", "/cp/a.jar:/cp/b.jar", "-jvm-target", "11", "-jdk-home", "/jdk",
    "-compose", "-opt-in", "kotlin.RequiresOptIn", "/m/A.kt", "/m/B.java",
  ]);
  assert.deepEqual(unknownPlugins, ["com.example:other"]);
});

test("previewFunctions finds functions with preview annotations, including multipreviews", () => {
  const text = [
    "package p",
    "@Preview(name = \"A (b)\", widthDp = 100)",
    "@Composable",
    "private fun APreview() {}",
    "",
    "@ThemePreviews",
    "@Composable",
    "fun BPreview(@PreviewParameter(Names::class) n: String) {}",
    "",
    "@Composable",
    "fun NotAPreview(@PreviewParameter(Names::class) n: String) {}",
    "// @Preview",
    "fun commented() {}",
    "@androidx.compose.ui.tooling.preview.PreviewLightDark @Composable fun C() {}",
  ].join("\n");
  assert.deepEqual(previewFunctions(text), [
    { name: "APreview", line: 3 },
    { name: "BPreview", line: 7 },
    { name: "C", line: 13 },
  ]);
});
