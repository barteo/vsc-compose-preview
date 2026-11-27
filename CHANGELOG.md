# Changelog

## 0.1.0

First release.

- Shows the `@Preview` functions of the open Kotlin file in a panel and renders them again on save.
  kc compiles the module, and layoutlib draws the previews in a long-running Java process.
- Supports multipreview annotations, `@PreviewParameter`, devices, `uiMode`, font scale and locale.
- Shows a lens above each preview function, with its image count and failures.
- When a file is saved in a module, the modules that depend on it pick up the change. Pin a file to
  keep its previews in view while editing another module.
- Re-imports the Gradle project when build files or `res/` change. The Gradle init script works with
  the configuration cache and isolated projects, and never edits the project.
- When kc can't compile a module, offers to compile it with Gradle (kotlinc) instead.
