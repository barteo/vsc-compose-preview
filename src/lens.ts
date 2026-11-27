// "Preview" lenses above preview functions. Before a file's first render they come from the source
// text (annotations named like a preview); after it, the functions the renderer discovered are added
// and each lens says how many images the function has and how many failed.
import * as vscode from "vscode";
import { functionLine, previewFunctions } from "./kotlin";

export interface FunctionResult {
  images: number;
  failed: number;
}

export class PreviewLenses implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly results = new Map<string, Map<string, FunctionResult>>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private readonly config = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("composePreview.codeLens")) this.changed.fire();
  });

  /** Records the outcome of a file's render, by function name. */
  update(file: string, byFunction: Map<string, FunctionResult>) {
    this.results.set(file, byFunction);
    this.changed.fire();
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (!vscode.workspace.getConfiguration("composePreview").get("codeLens", true)) return [];
    const text = doc.getText();
    const found = this.results.get(doc.uri.fsPath);
    const lines = new Map<string, number>();
    for (const f of previewFunctions(text)) lines.set(f.name, f.line);
    for (const name of found?.keys() ?? []) {
      if (lines.has(name)) continue;
      const line = functionLine(text, name);
      if (line >= 0) lines.set(name, line);
    }
    const lenses: vscode.CodeLens[] = [];
    for (const [name, line] of [...lines].sort((a, b) => a[1] - b[1])) {
      const r = found?.get(name);
      let title = "$(open-preview) Preview";
      if (r && r.failed) title = `$(warning) Preview · ${r.failed} of ${r.images} failed`;
      else if (r && r.images > 1) title += ` · ${r.images}`;
      // Discovery didn't find it: not a preview after all (or the last compile failed).
      else if (found && !r) title = "$(open-preview) Preview (not rendered)";
      lenses.push(
        new vscode.CodeLens(doc.lineAt(line).range, {
          title,
          tooltip: `Show ${name} in Compose Preview`,
          command: "composePreview.showFunction",
          arguments: [doc.uri.fsPath, name],
        }),
      );
    }
    return lenses;
  }

  dispose() {
    this.config.dispose();
    this.changed.dispose();
  }
}
