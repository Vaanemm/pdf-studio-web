/**
 * Minimalist keyboard-first shell overlay for standalone PDF Studio.
 * Handles the Workspace Switcher (Alt+R / Ctrl+R), Quick File Switcher (Cmd+P),
 * distraction-free toolbar toggle (Cmd+L), pages sidebar toggle (Cmd+B), empty state, and toast notifications.
 * Uses only `window.pdfStudio` so the same UI can run inside iPadOS WKWebView later.
 */

const bridge = window.pdfStudio;

let activePalette = null;
let toastTimer = 0;

// --- Drag strip (visible when toolbar is hidden) ---
const dragStrip = document.createElement("div");
dragStrip.className = "ps-drag-strip";
document.body.appendChild(dragStrip);

// --- Toast HUD ---
const toastEl = document.createElement("div");
toastEl.className = "ps-toast";
toastEl.setAttribute("role", "status");
toastEl.setAttribute("aria-live", "polite");
document.body.appendChild(toastEl);

function showToast(message, kind = "info") {
  clearTimeout(toastTimer);
  toastEl.textContent = message;
  toastEl.className = `ps-toast visible${kind === "error" ? " error" : ""}`;
  toastTimer = setTimeout(() => {
    toastEl.classList.remove("visible");
  }, kind === "error" ? 3800 : 1900);
}

// --- Empty Welcome Screen ---
let emptyEl = null;

function setEmptyState(show, workspace) {
  if (!show) {
    emptyEl?.remove();
    emptyEl = null;
    return;
  }
  if (!emptyEl) {
    emptyEl = document.createElement("div");
    emptyEl.className = "ps-empty-screen";
    document.body.appendChild(emptyEl);
  }
  const subtitle = workspace
    ? `Workspace: ${workspace.name} — no PDF open`
    : "Minimalist PDF Viewer & Editor";

  emptyEl.innerHTML = "";

  const title = document.createElement("h1");
  title.textContent = "PDF Studio";

  const sub = document.createElement("p");
  sub.className = "ps-empty-subtitle";
  sub.textContent = subtitle;

  const actions = document.createElement("div");
  actions.className = "ps-empty-actions";

  const openWsBtn = document.createElement("button");
  openWsBtn.className = "ps-empty-btn";
  openWsBtn.textContent = workspace ? "Switch Workspace (Alt+R)" : "Open Course Folder… (Cmd+Shift+O)";
  openWsBtn.onclick = () => {
    if (workspace) openWorkspacePicker();
    else bridge.invoke("shell:open-workspace-dialog");
  };
  actions.appendChild(openWsBtn);

  const openFileBtn = document.createElement("button");
  openFileBtn.className = "ps-empty-btn";
  openFileBtn.textContent = workspace ? "Open PDF (Option+P)" : "Open PDF… (Cmd+O)";
  openFileBtn.onclick = () => {
    if (workspace) openFilePicker();
    else bridge.invoke("shell:open-file-dialog");
  };
  actions.appendChild(openFileBtn);

  const grid = document.createElement("div");
  grid.className = "ps-shortcuts-grid";
  const shortcuts = [
    ["Cmd+O", "Open PDF (Finder)"],
    ["Cmd+Shift+O", "Open course folder"],
    ["Alt+R / Ctrl+R", "Switch course workspace"],
    ["Option+P", "Quick open / switch PDF"],
    ["Ctrl+Tab", "Hold to switch open PDFs"],
    ["Option+Tab", "Hold to switch workspaces"],
    ["Cmd+B", "Toggle pages sidebar"],
    ["Cmd+L", "Toggle toolbar"],
    ["M / P / O / E", "Highlight / Pen / Smart shapes / Eraser"],
    ["A / Shift+A", "Arrow / Arched arrow"],
    ["T / I / Shift+I", "Text box / Image (clipboard) / Pick image"],
    ["Cmd+V", "Paste image from clipboard"],
    ["S / H", "Select / Hand (pan)"],
    ["Cmd+S", "Save directly to PDF"],
  ];
  for (const [k, label] of shortcuts) {
    const kEl = document.createElement("span");
    const kbd = document.createElement("span");
    kbd.className = "ps-kbd";
    kbd.textContent = k;
    kEl.appendChild(kbd);
    const lEl = document.createElement("span");
    lEl.textContent = label;
    grid.append(kEl, lEl);
  }

  emptyEl.append(title, sub, actions, grid);
}

// --- Fuzzy matching ---
function fuzzyScore(text, query) {
  if (!query) return 1;
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  if (t.includes(q)) return 100 - t.indexOf(q);
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      streak++;
      score += 2 + streak;
      qi++;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : -1;
}

// --- Command Palette ---
function closePalette() {
  if (!activePalette) return;
  activePalette.backdrop.remove();
  activePalette = null;
}

function showPalette({ placeholder, loadItems, footerHints }) {
  closePalette();

  const backdrop = document.createElement("div");
  backdrop.className = "ps-palette-backdrop";

  const panel = document.createElement("div");
  panel.className = "ps-palette";
  panel.setAttribute("role", "dialog");

  const header = document.createElement("div");
  header.className = "ps-palette-header";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "ps-input";
  input.placeholder = placeholder;
  input.autocomplete = "off";
  input.spellcheck = false;
  header.appendChild(input);

  const list = document.createElement("div");
  list.className = "ps-list";

  const footer = document.createElement("div");
  footer.className = "ps-palette-footer";
  for (const [key, desc] of footerHints) {
    const span = document.createElement("span");
    const kbd = document.createElement("span");
    kbd.className = "ps-kbd";
    kbd.textContent = key;
    span.append(kbd, ` ${desc}`);
    footer.appendChild(span);
  }

  panel.append(header, list, footer);
  backdrop.appendChild(panel);
  document.body.appendChild(backdrop);

  let allItems = [];
  let visibleItems = [];
  let selectedIdx = 0;

  function render() {
    const query = input.value.trim();
    list.innerHTML = "";

    const scored = [];
    for (const item of allItems) {
      const target = `${item.title} ${item.sub || ""}`;
      const score = item.alwaysShow && !query ? 1000 : fuzzyScore(target, query);
      if (score >= 0) {
        scored.push({ item, score });
      }
    }

    if (query) {
      scored.sort((a, b) => b.score - a.score);
    }

    visibleItems = scored.map((s) => s.item);
    if (visibleItems.length === 0) {
      const empty = document.createElement("div");
      empty.className = "ps-empty-list";
      empty.textContent = "No matching items";
      list.appendChild(empty);
      return;
    }

    selectedIdx = Math.min(Math.max(0, selectedIdx), visibleItems.length - 1);

    let lastSection = null;
    visibleItems.forEach((item, idx) => {
      if (!query && item.section && item.section !== lastSection) {
        lastSection = item.section;
        const sec = document.createElement("div");
        sec.className = "ps-section-label";
        sec.textContent = item.section;
        list.appendChild(sec);
      }

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `ps-item${idx === selectedIdx ? " active" : ""}`;

      const main = document.createElement("div");
      main.className = "ps-item-main";

      const title = document.createElement("span");
      title.className = "ps-item-title";
      if (item.dirty) {
        const dot = document.createElement("span");
        dot.className = "ps-dirty-dot";
        title.appendChild(dot);
      }
      title.append(item.title);
      main.appendChild(title);

      if (item.sub) {
        const sub = document.createElement("span");
        sub.className = "ps-item-sub";
        sub.textContent = item.sub;
        main.appendChild(sub);
      }

      btn.appendChild(main);

      if (item.meta) {
        const meta = document.createElement("span");
        meta.className = "ps-item-meta";
        meta.textContent = item.meta;
        btn.appendChild(meta);
      }

      btn.addEventListener("mouseenter", () => {
        selectedIdx = idx;
        updateActiveHighlight();
      });
      btn.addEventListener("click", () => {
        const chosen = visibleItems[idx];
        closePalette();
        chosen?.onSelect();
      });

      list.appendChild(btn);
    });

    list.querySelector(".ps-item.active")?.scrollIntoView({ block: "nearest" });
  }

  function updateActiveHighlight() {
    const buttons = list.querySelectorAll(".ps-item");
    buttons.forEach((b, i) => b.classList.toggle("active", i === selectedIdx));
  }

  input.addEventListener("input", () => {
    selectedIdx = 0;
    render();
  });

  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePalette();
    } else if (event.key === "ArrowDown" || (event.ctrlKey && event.key.toLowerCase() === "n")) {
      event.preventDefault();
      if (visibleItems.length > 0) {
        selectedIdx = (selectedIdx + 1) % visibleItems.length;
        updateActiveHighlight();
        list.querySelector(".ps-item.active")?.scrollIntoView({ block: "nearest" });
      }
    } else if (event.key === "ArrowUp" || (event.ctrlKey && event.key.toLowerCase() === "p")) {
      event.preventDefault();
      if (visibleItems.length > 0) {
        selectedIdx = (selectedIdx - 1 + visibleItems.length) % visibleItems.length;
        updateActiveHighlight();
        list.querySelector(".ps-item.active")?.scrollIntoView({ block: "nearest" });
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      const chosen = visibleItems[selectedIdx];
      closePalette();
      chosen?.onSelect();
    }
  });

  backdrop.addEventListener("mousedown", (event) => {
    if (event.target === backdrop) {
      closePalette();
    }
  });

  activePalette = { backdrop };
  input.focus();

  const loadingEl = document.createElement("div");
  loadingEl.className = "ps-empty-list";
  loadingEl.textContent = "Loading…";
  list.appendChild(loadingEl);

  Promise.resolve(loadItems())
    .then((items) => {
      if (activePalette?.backdrop !== backdrop) return;
      allItems = items;
      render();
    })
    .catch((err) => {
      if (activePalette?.backdrop !== backdrop) return;
      list.innerHTML = "";
      const errEl = document.createElement("div");
      errEl.className = "ps-empty-list";
      errEl.textContent = err?.message || "Failed to load items";
      list.appendChild(errEl);
    });
}

async function openWorkspacePicker() {
  showPalette({
    placeholder: "Switch course workspace…",
    footerHints: [
      ["↑↓", "navigate"],
      ["Enter", "switch"],
      ["Esc", "close"],
    ],
    loadItems: async () => {
      const state = await bridge.invoke("shell:get-state");
      const items = state.workspaces.map((ws) => ({
        section: "Course Workspaces",
        title: ws.name,
        sub: ws.path,
        meta: ws.path === state.activeWorkspace?.path ? "Active" : `${ws.openCount} open`,
        onSelect: () => bridge.invoke("shell:switch-workspace", ws.path),
      }));
      items.push({
        section: "Actions",
        alwaysShow: true,
        title: "+ Open Course Folder…",
        sub: "Add a folder as a workspace",
        onSelect: () => bridge.invoke("shell:open-workspace-dialog"),
      });
      return items;
    },
  });
}

async function openFilePicker() {
  const initialState = await bridge.invoke("shell:get-state");
  const placeholder = initialState.activeWorkspace
    ? `${initialState.activeWorkspace.name} — Quick open PDF…`
    : "Quick open PDF…";

  showPalette({
    placeholder,
    footerHints: [
      ["↑↓", "navigate"],
      ["Enter", "open"],
      ["Cmd+O", "Finder"],
      ["Esc", "close"],
    ],
    loadItems: async () => {
      const state = initialState;
      if (!state.activeWorkspace) {
        return [
          {
            alwaysShow: true,
            title: "Open PDF with Finder…",
            sub: "Browse files natively",
            meta: "Cmd+O",
            onSelect: () => bridge.invoke("shell:open-file-dialog"),
          },
          {
            alwaysShow: true,
            title: "+ Open Course Folder…",
            sub: "Select a folder as a workspace",
            meta: "Cmd+Shift+O",
            onSelect: () => bridge.invoke("shell:open-workspace-dialog"),
          },
        ];
      }

      const items = [
        {
          section: "Actions",
          alwaysShow: true,
          title: "Open with Finder…",
          sub: `Browse ${state.activeWorkspace.name} in macOS Finder`,
          meta: "Cmd+O",
          onSelect: () => bridge.invoke("shell:open-file-dialog"),
        },
      ];

      const openSet = new Set(state.openFiles.map((f) => f.path));
      for (const f of state.openFiles) {
        items.push({
          section: "Open in Workspace",
          title: f.name,
          sub: f.relPath !== f.name ? f.relPath : undefined,
          dirty: f.dirty,
          meta: `${f.path === state.activeFile ? "Active · " : ""}p.${f.page}`,
          onSelect: () => bridge.invoke("shell:open-file", f.path),
        });
      }

      const allPdfs = await bridge.invoke("shell:list-pdfs");
      const rootLabel = `${state.activeWorkspace.name} (root)`;
      const grouped = new Map();
      for (const f of allPdfs) {
        if (openSet.has(f.path)) continue;
        const slashIdx = f.relPath.lastIndexOf("/");
        const dirKey = slashIdx === -1 ? "" : f.relPath.slice(0, slashIdx);
        if (!grouped.has(dirKey)) grouped.set(dirKey, []);
        grouped.get(dirKey).push(f);
      }

      const sortedDirs = [...grouped.keys()].sort((a, b) => {
        if (a === "" && b !== "") return -1;
        if (b === "" && a !== "") return 1;
        return a.localeCompare(b);
      });

      for (const dirKey of sortedDirs) {
        const section = dirKey === "" ? rootLabel : dirKey;
        for (const f of grouped.get(dirKey)) {
          items.push({
            section,
            title: f.name,
            onSelect: () => bridge.invoke("shell:open-file", f.path),
          });
        }
      }
      return items;
    },
  });
}

// --- Listen to main process shell events ---
bridge?.on("shell-action", ({ action, payload }) => {
  switch (action) {
    case "open-workspace-picker":
      openWorkspacePicker();
      break;
    case "open-file-picker":
      openFilePicker();
      break;
    case "toast":
      if (payload?.message) showToast(payload.message, payload.kind);
      break;
    case "toolbar-hidden":
      document.body.classList.toggle("pdf-studio-minimal", Boolean(payload?.hidden));
      window.dispatchEvent(new CustomEvent("ps:layout-changed"));
      break;
    case "empty-state":
      setEmptyState(Boolean(payload?.show), payload?.workspace);
      break;
  }
});

window.addEventListener("ps:open-file-picker", () => openFilePicker());
window.addEventListener("ps:open-workspace-picker", () => openWorkspacePicker());
window.addEventListener("ps:toast", (event) => {
  if (event.detail?.message) showToast(event.detail.message, event.detail.kind);
});

// --- VS Code-style Ctrl+Tab / Option+Tab hold-to-preview switchers ---
let tabSwitcher = null;
let ctrlHeld = false;
let altHeld = false;
let tabSwitcherLoading = false;

function closeTabSwitcher() {
  if (!tabSwitcher) return;
  tabSwitcher.el.remove();
  tabSwitcher = null;
}

function renderTabSwitcher() {
  if (!tabSwitcher) return;
  const { mode, el, items, index, activePath } = tabSwitcher;
  el.innerHTML = "";
  items.forEach((item, idx) => {
    const row = document.createElement("div");
    row.className = `ps-tab-row${idx === index ? " active" : ""}`;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", idx === index ? "true" : "false");

    const icon = document.createElement("span");
    icon.className = "ps-tab-icon";
    icon.textContent = mode === "workspaces" ? "WS" : "PDF";

    const name = document.createElement("span");
    name.className = "ps-tab-name";
    if (mode === "files" && item.dirty) {
      const dot = document.createElement("span");
      dot.className = "ps-dirty-dot";
      name.appendChild(dot);
    }
    name.append(item.name);

    const meta = document.createElement("span");
    meta.className = "ps-tab-page";
    meta.textContent =
      mode === "workspaces"
        ? item.path === activePath
          ? "Active"
          : `${item.openCount} open`
        : `p.${item.page}`;

    row.append(icon, name, meta);

    if (mode === "files") {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "ps-tab-close";
      closeBtn.title = "Close PDF";
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", async (event) => {
        event.stopPropagation();
        const closed = await bridge.invoke("shell:close-specific-file", item.path);
        if (!closed || !tabSwitcher) return;
        tabSwitcher.items.splice(idx, 1);
        if (tabSwitcher.items.length === 0) {
          closeTabSwitcher();
        } else {
          tabSwitcher.index = Math.min(tabSwitcher.index, tabSwitcher.items.length - 1);
          renderTabSwitcher();
        }
      });
      row.appendChild(closeBtn);
    } else if (item.path !== activePath) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "ps-tab-close";
      closeBtn.title = "Remove Workspace";
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", async (event) => {
        event.stopPropagation();
        await bridge.invoke("shell:remove-workspace", item.path);
        if (!tabSwitcher) return;
        tabSwitcher.items.splice(idx, 1);
        if (tabSwitcher.items.length === 0) {
          closeTabSwitcher();
        } else {
          tabSwitcher.index = Math.min(tabSwitcher.index, tabSwitcher.items.length - 1);
          renderTabSwitcher();
        }
      });
      row.appendChild(closeBtn);
    }

    row.addEventListener("mouseenter", () => {
      if (!tabSwitcher) return;
      tabSwitcher.index = idx;
      const rows = el.querySelectorAll(".ps-tab-row");
      rows.forEach((r, i) => r.classList.toggle("active", i === idx));
    });
    row.addEventListener("click", () => {
      const action = mode === "workspaces" ? "shell:switch-workspace" : "shell:open-file";
      closeTabSwitcher();
      bridge.invoke(action, item.path);
    });

    el.appendChild(row);
  });
  el.querySelector(".ps-tab-row.active")?.scrollIntoView({ block: "nearest" });
}

function commitTabSwitcher() {
  if (!tabSwitcher) return;
  const { mode, items, index } = tabSwitcher;
  const chosen = items[index];
  closeTabSwitcher();
  if (chosen) {
    bridge.invoke(mode === "workspaces" ? "shell:switch-workspace" : "shell:open-file", chosen.path);
  }
}

async function stepSwitcher(mode, delta) {
  if (tabSwitcher && tabSwitcher.mode !== mode) {
    closeTabSwitcher();
  }
  if (tabSwitcher) {
    const len = tabSwitcher.items.length;
    if (len > 0) {
      tabSwitcher.index = (tabSwitcher.index + delta + len) % len;
      const rows = tabSwitcher.el.querySelectorAll(".ps-tab-row");
      rows.forEach((r, i) => {
        r.classList.toggle("active", i === tabSwitcher.index);
        r.setAttribute("aria-selected", i === tabSwitcher.index ? "true" : "false");
      });
      tabSwitcher.el.querySelector(".ps-tab-row.active")?.scrollIntoView({ block: "nearest" });
    }
    return;
  }
  if (tabSwitcherLoading) return;
  tabSwitcherLoading = true;
  try {
    const state = await bridge.invoke("shell:get-state");
    const items = mode === "workspaces" ? state.workspaces || [] : state.openFiles || [];
    if (items.length === 0) return;
    const held = mode === "workspaces" ? altHeld : ctrlHeld;
    const activePath = mode === "workspaces" ? (state.activeWorkspace?.path ?? null) : state.activeFile;
    const startIdx = items.length > 1 ? (delta > 0 ? 1 : items.length - 1) : 0;
    if (!held) {
      // User tapped and released modifier before state loaded: switch immediately.
      bridge.invoke(mode === "workspaces" ? "shell:switch-workspace" : "shell:open-file", items[startIdx].path);
      return;
    }
    closePalette();
    const el = document.createElement("div");
    el.className = "ps-tab-switcher";
    el.setAttribute("role", "listbox");
    document.body.appendChild(el);
    tabSwitcher = { mode, el, items, index: startIdx, activePath };
    renderTabSwitcher();
  } finally {
    tabSwitcherLoading = false;
  }
}

window.addEventListener(
  "keyup",
  (event) => {
    if (event.key === "Control") {
      ctrlHeld = false;
      if (tabSwitcher?.mode === "files") {
        commitTabSwitcher();
      }
    } else if (event.key === "Alt") {
      altHeld = false;
      if (tabSwitcher?.mode === "workspaces") {
        commitTabSwitcher();
      }
    }
  },
  true
);

window.addEventListener("blur", () => {
  ctrlHeld = false;
  altHeld = false;
  closeTabSwitcher();
});

// --- Fallback keyboard shortcuts (in case menu accelerator doesn't catch focus) ---
window.addEventListener(
  "keydown",
  (event) => {
    if (event.key === "Control" || event.ctrlKey) {
      ctrlHeld = true;
    }
    if (event.key === "Alt" || event.altKey) {
      altHeld = true;
    }

    const isTab = event.key === "Tab" || event.code === "Tab";

    if (tabSwitcher) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeTabSwitcher();
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && isTab) {
        event.preventDefault();
        event.stopImmediatePropagation();
        void stepSwitcher("files", event.shiftKey ? -1 : 1);
        return;
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && isTab) {
        event.preventDefault();
        event.stopImmediatePropagation();
        void stepSwitcher("workspaces", event.shiftKey ? -1 : 1);
        return;
      }
    }

    if (activePalette) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        closePalette();
      }
      return;
    }

    // Ctrl+Tab / Ctrl+Shift+Tab -> VS Code-style hold-to-preview open PDF switcher
    if (event.ctrlKey && !event.metaKey && !event.altKey && isTab) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void stepSwitcher("files", event.shiftKey ? -1 : 1);
      return;
    }

    // Option+Tab / Option+Shift+Tab -> hold-to-preview workspace switcher
    if (event.altKey && !event.metaKey && !event.ctrlKey && isTab) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void stepSwitcher("workspaces", event.shiftKey ? -1 : 1);
      return;
    }

    // Option+P (Alt+P) -> Quick open PDF (use event.code because macOS Option+P produces "π")
    if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.code === "KeyP") {
      event.preventDefault();
      event.stopImmediatePropagation();
      openFilePicker();
      return;
    }
    // Option+R (Alt+R) or Ctrl+R -> Workspace switcher (use event.code because macOS Option+R produces "®")
    if (
      ((event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) ||
        (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey)) &&
      event.code === "KeyR"
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      openWorkspacePicker();
      return;
    }
    // Cmd+B -> Toggle pages sidebar
    if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.code === "KeyB") {
      event.preventDefault();
      event.stopImmediatePropagation();
      window.dispatchEvent(new CustomEvent("ps:toggle-sidebar"));
      return;
    }
    // Cmd+L -> Toggle toolbar
    if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.code === "KeyL") {
      event.preventDefault();
      event.stopImmediatePropagation();
      bridge?.invoke("shell:toggle-toolbar");
      return;
    }
  },
  true
);
