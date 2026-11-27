// @ts-check
(function () {
  // eslint-disable-next-line no-undef
  const vscode = acquireVsCodeApi();
  const status = /** @type {HTMLElement} */ (document.getElementById("status"));
  const summary = /** @type {HTMLElement} */ (document.getElementById("summary"));
  const cards = /** @type {HTMLElement} */ (document.getElementById("cards"));
  const problem = /** @type {HTMLElement} */ (document.getElementById("problem"));
  const problemTitle = /** @type {HTMLElement} */ (document.getElementById("problem-title"));
  const problemDetail = /** @type {HTMLElement} */ (document.getElementById("problem-detail"));
  const problemActions = /** @type {HTMLElement} */ (document.getElementById("problem-actions"));
  const pin = /** @type {HTMLButtonElement} */ (document.getElementById("pin"));
  /** The file whose previews are shown, and a function to scroll to when they are. */
  let shownFile = "";
  /** @type {{file: string, method: string} | undefined} */
  let focus;
  pin.addEventListener("click", () => vscode.postMessage({ type: "pin" }));

  function applyFocus() {
    if (!focus || focus.file !== shownFile) return;
    const target = Array.from(cards.querySelectorAll("h3.method")).find((h) => h.textContent === focus?.method);
    focus = undefined;
    if (!target) return;
    target.scrollIntoView({ block: "start", behavior: "smooth" });
    let n = target.nextElementSibling;
    while (n && n.classList.contains("card")) {
      const c = n;
      c.classList.remove("flash");
      void c.clientWidth;
      c.classList.add("flash");
      n = n.nextElementSibling;
    }
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function showPreviews(msg) {
    problem.hidden = true;
    summary.textContent = msg.summary;
    cards.replaceChildren();
    shownFile = msg.file;
    if (msg.cards.length === 0) {
      cards.append(el("p", "empty", "No @Preview functions in this file."));
      focus = undefined;
      return;
    }
    let lastMethod = "";
    for (const c of msg.cards) {
      if (c.method !== lastMethod) {
        lastMethod = c.method;
        const h = el("h3", "method", c.method);
        cards.append(h);
      }
      const card = el("figure", c.error ? "card failed" : "card");
      card.tabIndex = 0;
      card.title = "Go to " + c.method;
      const open = () => vscode.postMessage({ type: "reveal", method: c.method });
      card.addEventListener("click", open);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter") open();
      });
      if (c.image) {
        const img = el("img");
        img.src = c.image;
        img.alt = c.method + (c.label ? " (" + c.label + ")" : "");
        card.append(img);
      }
      if (c.error) {
        const err = el("div", "error");
        err.append(el("strong", "", c.error.status || "Render failed"));
        if (c.error.message) err.append(el("p", "", c.error.message));
        if (c.error.details) {
          const d = el("details");
          d.append(el("summary", "", "Details"));
          d.append(el("pre", "", c.error.details));
          d.addEventListener("click", (e) => e.stopPropagation());
          err.append(d);
        }
        card.append(err);
      }
      card.append(el("figcaption", "", c.label || "default"));
      cards.append(card);
    }
    applyFocus();
  }

  function showProblem(msg) {
    problem.hidden = false;
    problemTitle.textContent = msg.title;
    problemDetail.textContent = msg.detail;
    problemActions.replaceChildren();
    for (const a of msg.actions) {
      const b = el("button", "", a.label);
      b.addEventListener("click", () => vscode.postMessage({ type: "action", id: a.id }));
      problemActions.append(b);
    }
    cards.replaceChildren();
    summary.textContent = "";
    shownFile = "";
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "status") {
      status.textContent = msg.text;
      status.classList.toggle("busy", !!msg.busy);
    } else if (msg.type === "previews") showPreviews(msg);
    else if (msg.type === "problem") showProblem(msg);
    else if (msg.type === "focus") {
      focus = { file: msg.file, method: msg.method };
      applyFocus();
    } else if (msg.type === "pin") {
      pin.setAttribute("aria-pressed", String(msg.pinned));
      pin.textContent = msg.pinned ? "Unpin" : "Pin";
      pin.title = msg.pinned ? "Follow the active editor again" : "Keep showing this file's previews while editing other files";
    }
  });
  vscode.postMessage({ type: "ready" });
})();
