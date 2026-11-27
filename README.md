# Compose Preview (kc)

See your Jetpack Compose `@Preview` functions in VS Code, next to the code, and see them change about
a second after you save.

The extension compiles the module with [kc](https://github.com/barteo/kotlin-compiler-go), a fast
Kotlin compiler. It draws the previews with layoutlib, the renderer Android Studio uses, running in
a long-lived Java process. A Gradle init script provides what only Gradle can produce: the class
path, the linked resources and the R classes. Your build files are never changed.

| On nowinandroid | Time |
|---|---|
| Save a file → its 5 previews are drawn again | about 1 s (kc: 20–40 ms) |
| Save in `:core:ui` → previews of a feature module that uses it | about 1.7 s (3 modules compiled) |
| First preview after opening the project | 5–10 s, plus the first Gradle import |

## Requirements

- **VS Code** 1.90 or newer.
- **JDK 17 or newer**, for the renderer and for javac. The extension looks in the
  `composePreview.javaHome` setting, then `JAVA_HOME`, then `/usr/libexec/java_home` on macOS, then
  `java` on `PATH`.
- **kc**: install the [kcls extension](https://github.com/barteo/kotlin-compiler-go/tree/main/editors/vscode),
  which bundles it, or put `kc` on `PATH`, or set `composePreview.kcPath`.
- **An Android Gradle project** whose modules apply the Compose compiler plugin.
  - Tested with AGP 9.3 and Gradle 9.7, with the configuration cache and isolated projects on.
  - The Gradle wrapper (`gradlew`) is used when the project has one.
- **`androidx.compose.ui:ui-tooling`** on the debug runtime class path, which is the usual
  `debugImplementation` setup. It holds the code that renders a preview.

On first use, the extension needs Google's layoutlib renderer, about 100 MB:
`com.android.tools.compose:compose-preview-renderer` and `com.android.tools.layoutlib:layoutlib*`.
It takes them from your Gradle cache when they're there; otherwise it downloads them from Google's
Maven repository and checks their SHA-1. They're stored once per machine, not in the `.vsix`.

## Getting started

1. Open the folder of your Android project.
2. Open a Kotlin file with `@Preview` functions.
3. Click the preview icon in the editor title bar, or the **Preview** lens above a preview function.
   You can also run **Compose Preview: Show Compose Preview**.

The first time, the extension imports the Gradle project (the panel says so). The output of that
import is in **Compose Preview: Show Log**. After that, save a file and the previews update.

## Features

- **The preview panel** follows the active Kotlin file. It shows one card per image, grouped by
  function. Click a card to jump to its function.
- **All kinds of previews:** multipreview annotations (`@PreviewLightDark`, your own
  `@ThemePreviews`), `@PreviewParameter`, devices, `uiMode`, font scale and locale.
- **Lenses** above each preview function. After a render they show the image count, or how many
  images failed. Clicking one shows that function's previews. Turn them off with
  `composePreview.codeLens`.
- **Edits in other modules:** save a file in `:core:ui`, and the previews of a feature module that
  uses it pick up the change. The modules between the two are compiled again too. To watch the
  feature screen while you edit `:core:ui`, click **Pin** in the panel (or run
  **Compose Preview: Pin or Unpin the Previewed File**).
- **Resource and build changes:** changing a file under `res/` or a build file re-imports the Gradle
  project, and the previews follow.
- **Errors** appear on the card that failed: the render problems, broken classes and missing classes,
  as Android Studio reports them. The status bar shows a warning when a preview failed.
- **When kc can't compile a module,** the panel shows kc's error and offers
  **Compile with Gradle (kotlinc)**. That module is then compiled by Gradle for the rest of the
  session.

## Commands

| Command | What it does |
|---|---|
| Compose Preview: Show Compose Preview | Opens the panel for the active Kotlin file. |
| Compose Preview: Pin or Unpin the Previewed File | Keeps the panel on one file while you edit others. |
| Compose Preview: Re-import Gradle Project | Runs the Gradle import again, for example after changing dependencies outside VS Code. |
| Compose Preview: Restart Renderer | Starts a new renderer process. |
| Compose Preview: Show Log | The import, compile and render log, with timings. |

## Settings

| Setting | Default | |
|---|---|---|
| `composePreview.kcPath` | (empty) | The kc binary. Empty: kcls's bundled kc, else `kc` on `PATH`. |
| `composePreview.javaHome` | (empty) | The JDK that runs the renderer. Empty: found as described under Requirements. |
| `composePreview.variant` | (empty) | The debug variant to preview, such as `demoDebug`. Empty: each module's first debug variant by name. |
| `composePreview.gradleArgs` | `[]` | Extra Gradle arguments for the import. |
| `composePreview.codeLens` | `true` | Show the Preview lens above preview functions. |

By default the import takes resources from the unit-test component (`includeAndroidResources`).
`"composePreview.gradleArgs": ["-PcomposePreview.resources=screenshotTest"]` switches to the
screenshot-test component instead.

## How it works

```
save ──► kc -serve (module, plus edited upstream modules) ──► classes
                                                                  │
Gradle init script ──► class path, resource APK, R.jar ───────────┤
                                                                  ▼
                               Java renderer process (layoutlib) ──► PNGs ──► panel
```

- **Import:** the init script registers a `composePreviewModel` task in each Android module and
  writes `build/composePreview/<variant>.json`. It runs again only when build files or resources
  change.
- **Compile:** each module is compiled by a long-running `kc -serve` into the extension's storage.
  Modules with Java sources also go through javac.
- **Render:** the renderer process keeps layoutlib loaded between renders. It reloads the project's
  classes only when they changed. It is replaced with a pre-warmed one after 25 reloads, which keeps
  memory in check.

## Limitations

- Previews are rendered as images: no interactive mode and no animation inspection.
- kc doesn't support every Kotlin feature yet. A module kc can't compile falls back to Gradle
  (kotlinc), which takes seconds instead of milliseconds.
- The renderer artifact is an alpha release. The extension pins the pair it was tested with,
  `compose-preview-renderer` 0.0.1-alpha16 and layoutlib 16.1.0-jdk17.
- Windows hasn't been tested.

## Troubleshooting

- **"Gradle import failed":** the panel shows the end of Gradle's output, and the log has all of it.
  The import runs `./gradlew -I <init script> composePreviewModel`, so the same command in a
  terminal reproduces it.
- **"kc couldn't compile …":** use **Compile with Gradle (kotlinc)**, and consider reporting the
  error to kc.
- **A preview fails with missing classes `ComposeViewAdapter`:** add
  `debugImplementation("androidx.compose.ui:ui-tooling")` to the module.
- **Previews look stale after a dependency change made outside VS Code:** run **Re-import Gradle
  Project**.

## Development

```sh
npm ci
npm run build-daemon        # dist/daemon.jar (needs a JDK 17+)
npm test                    # unit tests
npm run test:integration    # VS Code integration tests on test/fixtures/simple (needs kc, a JDK and the Android SDK)
npm run package             # compose-preview-kc-<version>.vsix
```

- **Debugging:** press F5 in VS Code with this folder open to run the extension in a development
  host.
- **Integration tests:** they open a real VS Code. The `CP_TEST_*` variables point them at another
  project; see `test/integration/run.ts`. `CP_TEST_EXTENSION` runs them against an unpacked `.vsix`
  instead of this folder.

| Path | What |
|---|---|
| `src/` | The extension. |
| `daemon/src/` | The renderer process (Java), built into `dist/daemon.jar`. |
| `gradle/compose-preview.init.gradle` | The Gradle init script. |
| `test/fixtures/simple` | A small Android project used by the integration tests. |

## License

Apache License 2.0; see [LICENSE](LICENSE). The renderer and layoutlib are downloaded from Google's
Maven repository under their own licenses, and aren't part of this extension.
