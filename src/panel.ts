// The preview panel: a webview beside the editor with a card per preview.
import * as crypto from "crypto";
import * as vscode from "vscode";

export interface Card {
  id: string;
  /** The preview function's name. */
  method: string;
  label: string;
  image?: string;
  error?: { status: string; message: string; details: string };
}

export type ToWebview =
  | { type: "status"; text: string; busy: boolean }
  | { type: "previews"; file: string; cards: Card[]; summary: string }
  | { type: "problem"; title: string; detail: string; actions: { id: string; label: string }[] }
  /** Scrolls to a function's cards once that file's previews are shown. */
  | { type: "focus"; file: string; method: string }
  | { type: "pin"; pinned: boolean; file?: string };

export type FromWebview = { type: "reveal"; method: string } | { type: "action"; id: string } | { type: "pin" } | { type: "ready" };

export class PreviewPanel {
  private panel?: vscode.WebviewPanel;
  private lastStatus?: ToWebview;
  private lastContent?: ToWebview;
  private lastPin?: ToWebview;
  private pendingFocus?: ToWebview;
  private ready = false;
  private readonly onMessageEmitter = new vscode.EventEmitter<FromWebview>();
  readonly onMessage = this.onMessageEmitter.event;
  private readonly onVisibleEmitter = new vscode.EventEmitter<void>();
  /** Fires when the panel is created or becomes visible again. */
  readonly onVisible = this.onVisibleEmitter.event;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly imageRoots: vscode.Uri[],
  ) {}

  get visible(): boolean {
    return !!this.panel?.visible;
  }

  show() {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside, true);
      return;
    }
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    this.panel = vscode.window.createWebviewPanel("composePreview", "Compose Preview", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media, ...this.imageRoots],
    });
    this.panel.iconPath = vscode.Uri.joinPath(media, "icon.svg");
    this.ready = false;
    this.panel.webview.html = this.html(this.panel.webview, media);
    this.panel.webview.onDidReceiveMessage((m: FromWebview) => {
      if (m.type === "ready") {
        this.ready = true;
        for (const msg of [this.lastPin, this.lastStatus, this.lastContent, this.pendingFocus]) if (msg) void this.panel?.webview.postMessage(msg);
        this.pendingFocus = undefined;
      } else this.onMessageEmitter.fire(m);
    });
    this.panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.visible) this.onVisibleEmitter.fire();
    });
    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });
    this.onVisibleEmitter.fire();
  }

  /** Converts a local image path into a URI the webview can load. */
  imageUri(file: string): string {
    return this.panel ? this.panel.webview.asWebviewUri(vscode.Uri.file(file)).toString() : "";
  }

  post(msg: ToWebview) {
    // The latest status, pin state and content (previews or a problem) are replayed to a new
    // webview; a focus request waits for it.
    const deliver = !!this.panel && this.ready;
    if (msg.type === "status") this.lastStatus = msg;
    else if (msg.type === "pin") this.lastPin = msg;
    else if (msg.type === "focus") this.pendingFocus = deliver ? undefined : msg;
    else this.lastContent = msg;
    if (deliver) void this.panel!.webview.postMessage(msg);
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = crypto.randomBytes(16).toString("base64");
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, "panel.css"));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, "panel.js"));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Compose Preview</title>
</head>
<body>
<header><span id="status" role="status"></span><span id="summary"></span><button id="pin" class="icon" title="Keep showing this file's previews while editing other files" aria-pressed="false">Pin</button></header>
<section id="problem" hidden><h2 id="problem-title"></h2><pre id="problem-detail"></pre><div id="problem-actions"></div></section>
<main id="cards"></main>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }

  dispose() {
    this.panel?.dispose();
  }
}
