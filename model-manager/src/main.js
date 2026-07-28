const elements = {
  addButton: document.querySelector("#addButton"),
  activityLog: document.querySelector("#activityLog"),
  categoryFilter: document.querySelector("#categoryFilter"),
  checkedOutCount: document.querySelector("#checkedOutCount"),
  checkoutButton: document.querySelector("#checkoutButton"),
  clearLogButton: document.querySelector("#clearLogButton"),
  libraryCount: document.querySelector("#libraryCount"),
  libraryPath: document.querySelector("#libraryPath"),
  localPath: document.querySelector("#localPath"),
  modelList: document.querySelector("#modelList"),
  operationBytes: document.querySelector("#operationBytes"),
  operationDetail: document.querySelector("#operationDetail"),
  operationElapsed: document.querySelector("#operationElapsed"),
  operationPanel: document.querySelector("#operationPanel"),
  operationPercent: document.querySelector("#operationPercent"),
  operationProgressBar: document.querySelector("#operationProgressBar"),
  operationTitle: document.querySelector("#operationTitle"),
  refreshButton: document.querySelector("#refreshButton"),
  removeAfterAdd: document.querySelector("#removeAfterAdd"),
  returnButton: document.querySelector("#returnButton"),
  searchInput: document.querySelector("#searchInput"),
  selectedCount: document.querySelector("#selectedCount"),
  settingsButton: document.querySelector("#settingsButton"),
  settingsCancelButton: document.querySelector("#settingsCancelButton"),
  settingsCloseButton: document.querySelector("#settingsCloseButton"),
  settingsDialog: document.querySelector("#settingsDialog"),
  settingsError: document.querySelector("#settingsError"),
  settingsForm: document.querySelector("#settingsForm"),
  settingsLibraryPath: document.querySelector("#settingsLibraryPath"),
  settingsLibraryStatus: document.querySelector("#settingsLibraryStatus"),
  settingsLocalPath: document.querySelector("#settingsLocalPath"),
  settingsLocalStatus: document.querySelector("#settingsLocalStatus"),
  settingsSaveButton: document.querySelector("#settingsSaveButton"),
  ssdStatus: document.querySelector("#ssdStatus"),
  stateFilter: document.querySelector("#stateFilter"),
};

const selected = {
  add: new Set(),
  checkout: new Set(),
  remove: new Set(),
};

const expandedModels = new Set();

let activeOperation = null;
let elapsedTimer = null;
let pollTimer = null;

let inventory = {
  config: {},
  categories: [],
  configured: false,
  models: [],
  ssdConnected: false,
  validation: {},
};

const formatter = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 1,
  minimumFractionDigits: 0,
});

const formatBytes = (bytes = 0) => {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${formatter.format(bytes / 1024 ** exponent)} ${units[exponent]}`;
};

const formatElapsed = (startedAt) => {
  if (!startedAt) return "0s";
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
};

const escapeHtml = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");

const addLog = (message, tone = "info") => {
  const item = document.createElement("li");
  item.className = `log-item log-item--${tone}`;
  item.textContent = `${new Date().toLocaleTimeString()} - ${message}`;
  elements.activityLog.prepend(item);
};

const api = async (path, options = {}) => {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || "Request failed");
    error.validation = payload.validation;
    throw error;
  }
  return payload;
};

const getCategory = (model) => model.category || "root";

const getModelLabel = (model) => model.name || model.relativePath;

const getModelSize = (model) => model.localSize || model.librarySize || 0;

const getFilteredModels = () => {
  const searchTerm = elements.searchInput.value.trim().toLowerCase();
  const category = elements.categoryFilter.value;
  const state = elements.stateFilter.value;

  return inventory.models.filter((model) => {
    const matchesSearch =
      !searchTerm ||
      model.relativePath.toLowerCase().includes(searchTerm) ||
      getModelLabel(model).toLowerCase().includes(searchTerm);
    const matchesCategory = category === "all" || getCategory(model) === category;
    const matchesState =
      state === "all" ||
      (state === "library" && model.inLibrary) ||
      (state === "checked-out" && model.checkedOut) ||
      (state === "local-only" && model.localOnly);

    return matchesSearch && matchesCategory && matchesState;
  });
};

const pruneSelections = () => {
  const modelPaths = new Set(inventory.models.map((model) => model.relativePath));
  for (const bucket of Object.values(selected)) {
    for (const path of bucket) {
      if (!modelPaths.has(path)) bucket.delete(path);
    }
  }
};

const updateActionState = () => {
  const selectedTotal = selected.add.size + selected.checkout.size + selected.remove.size;
  const isBusy = Boolean(activeOperation && activeOperation.status === "running");
  const isConfigured = Boolean(inventory.configured);
  elements.selectedCount.textContent = `${selectedTotal} action${selectedTotal === 1 ? "" : "s"}`;
  elements.checkoutButton.disabled =
    !isConfigured || isBusy || selected.checkout.size === 0 || !inventory.ssdConnected;
  elements.returnButton.disabled = !isConfigured || isBusy || selected.remove.size === 0;
  elements.addButton.disabled = !isConfigured || isBusy || selected.add.size === 0 || !inventory.ssdConnected;
  elements.refreshButton.disabled = isBusy;
  elements.removeAfterAdd.disabled = isBusy;
  elements.checkoutButton.textContent =
    isBusy && activeOperation.operation === "checkout"
      ? "Checking Out..."
      : `Check Out (${selected.checkout.size})`;
  elements.returnButton.textContent =
    isBusy && activeOperation.operation === "return" ? "Returning..." : `Return (${selected.remove.size})`;
  elements.addButton.textContent =
    isBusy && activeOperation.operation === "add" ? "Adding..." : `Add To SSD (${selected.add.size})`;
};

const getSelectedBucket = (relativePath) => {
  if (selected.checkout.has(relativePath)) return "checkout";
  if (selected.remove.has(relativePath)) return "remove";
  if (selected.add.has(relativePath)) return "add";
  return "";
};

const getDefaultBucket = (model) => {
  if (model.inLibrary && !model.checkedOut) return "checkout";
  if (model.localOnly) return "add";
  if (model.checkedOut) return "remove";
  return "";
};

const getActionLabel = (bucket) =>
  ({
    add: "Add to SSD",
    checkout: "Check out",
    remove: "Return",
  })[bucket] || "No action";

const getBadgeClass = (badge) =>
  ({
    "Checked out": "model-row__badge--checked-out",
    "Local only": "model-row__badge--local-only",
    SSD: "model-row__badge--ssd",
  })[badge] || "";

const getActions = (model) =>
  [
    {
      bucket: "checkout",
      disabled:
        Boolean(activeOperation && activeOperation.status === "running") ||
        !model.inLibrary ||
        model.checkedOut ||
        !inventory.ssdConnected,
      label: "Check out",
    },
    {
      bucket: "remove",
      disabled:
        Boolean(activeOperation && activeOperation.status === "running") ||
        (!model.checkedOut && !model.localOnly),
      label: model.localOnly ? "Remove local" : "Return",
    },
    {
      bucket: "add",
      disabled:
        Boolean(activeOperation && activeOperation.status === "running") ||
        !model.localOnly ||
        !inventory.ssdConnected,
      label: "Add to SSD",
    },
  ].filter((action) => !action.disabled);

const setSelection = (relativePath, bucket) => {
  for (const value of Object.values(selected)) {
    value.delete(relativePath);
  }
  if (bucket) selected[bucket].add(relativePath);
};

const renderCategoryOptions = () => {
  const current = elements.categoryFilter.value || "all";
  const options = [
    `<option value="all">All folders</option>`,
    ...inventory.categories.map(
      (category) =>
        `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`,
    ),
  ];
  elements.categoryFilter.innerHTML = options.join("");
  elements.categoryFilter.value = inventory.categories.includes(current) ? current : "all";
};

const setSettingsError = (message = "") => {
  elements.settingsError.textContent = message;
  elements.settingsError.hidden = !message;
};

const setSettingsValidation = (validation = inventory.validation || {}) => {
  const local = validation.local;
  const library = validation.library;
  elements.settingsLocalStatus.textContent = local?.reason || (local?.ok ? "Folder found." : "");
  elements.settingsLocalStatus.className = `settings-status ${local?.ok ? "is-good" : local?.reason ? "is-bad" : ""}`;
  elements.settingsLibraryStatus.textContent = library?.reason || (library?.ok ? "Folder found." : "");
  elements.settingsLibraryStatus.className = `settings-status ${library?.ok ? "is-good" : library?.reason ? "is-bad" : ""}`;
};

const openSettings = ({ firstRun = false } = {}) => {
  elements.settingsLocalPath.value = inventory.config.localModelsPath || "";
  elements.settingsLibraryPath.value = inventory.config.libraryModelsPath || "";
  setSettingsValidation();
  setSettingsError(firstRun ? "Choose your model folders before using the manager." : "");
  elements.settingsDialog.showModal();
};

const closeSettings = () => {
  setSettingsError();
  elements.settingsDialog.close();
};

const renderModelRow = (model) => {
  const selectedBucket = getSelectedBucket(model.relativePath);
  const defaultBucket = getDefaultBucket(model);
  const isSelected = Boolean(selectedBucket);
  const isExpanded = expandedModels.has(model.relativePath);
  const actions = getActions(model);
  const badges = [
    model.inLibrary ? "SSD" : "",
    model.checkedOut ? "Checked out" : "",
    model.localOnly ? "Local only" : "",
  ].filter(Boolean);

  return `
    <article class="model-card ${isExpanded ? "model-card--expanded" : ""}" data-path="${escapeHtml(model.relativePath)}">
      <div class="model-row" role="button" tabindex="0" aria-expanded="${isExpanded ? "true" : "false"}">
        <input
          type="checkbox"
          data-default-bucket="${defaultBucket}"
          data-path="${escapeHtml(model.relativePath)}"
          aria-label="Select ${escapeHtml(getModelLabel(model))}"
          ${isSelected ? "checked" : ""}
          ${defaultBucket ? "" : "disabled"}
        />
        <span class="model-row__main">
          <strong>${escapeHtml(getModelLabel(model))}</strong>
          <span class="model-row__badges">
            <em class="model-row__size">${formatBytes(getModelSize(model))}</em>
            ${badges.map((badge) => `<em class="${getBadgeClass(badge)}">${escapeHtml(badge)}</em>`).join("")}
            ${isSelected ? `<em class="model-row__action">${escapeHtml(getActionLabel(selectedBucket))}</em>` : ""}
          </span>
        </span>
        <span class="model-row__chevron" aria-hidden="true">${isExpanded ? "Collapse" : "Details"}</span>
      </div>
      <div class="model-details" ${isExpanded ? "" : "hidden"}>
        <dl class="detail-grid">
          <div>
            <dt>Path</dt>
            <dd>${escapeHtml(model.relativePath)}</dd>
          </div>
          <div>
            <dt>Folder</dt>
            <dd>${escapeHtml(getCategory(model))}</dd>
          </div>
          <div>
            <dt>SSD size</dt>
            <dd>${formatBytes(model.librarySize)}</dd>
          </div>
          <div>
            <dt>Local size</dt>
            <dd>${formatBytes(model.localSize)}</dd>
          </div>
        </dl>
        <div class="entry-actions" aria-label="Actions for ${escapeHtml(getModelLabel(model))}">
          ${
            actions.length
              ? actions
                  .map(
                    (action) => `
                      <button
                        class="${selectedBucket === action.bucket ? "entry-action entry-action--selected" : "entry-action"}"
                        type="button"
                        data-action-bucket="${action.bucket}"
                        data-path="${escapeHtml(model.relativePath)}"
                      >
                        ${escapeHtml(action.label)}
                      </button>
                    `,
                  )
                  .join("")
              : `<span class="entry-actions__empty">No actions available for this model.</span>`
          }
        </div>
      </div>
    </article>
  `;
};

const renderList = (element, models, emptyText) => {
  if (models.length === 0) {
    element.innerHTML = `<div class="empty-state">${emptyText}</div>`;
    return;
  }
  element.innerHTML = models.map((model) => renderModelRow(model)).join("");
};

const render = () => {
  pruneSelections();
  renderCategoryOptions();

  const models = getFilteredModels();
  const libraryCount = inventory.models.filter((model) => model.inLibrary).length;
  const checkedOutCount = inventory.models.filter((model) => model.checkedOut).length;

  elements.ssdStatus.textContent = inventory.ssdConnected ? "Connected" : "Not connected";
  elements.ssdStatus.className = inventory.ssdConnected ? "is-good" : "is-bad";
  elements.libraryCount.textContent = `${libraryCount} model${libraryCount === 1 ? "" : "s"}`;
  elements.checkedOutCount.textContent = `${checkedOutCount} model${checkedOutCount === 1 ? "" : "s"}`;
  elements.localPath.textContent = `Local: ${inventory.config.localModelsPath || "Not configured"}`;
  elements.libraryPath.textContent = `SSD: ${inventory.config.libraryModelsPath || "Not configured"}`;

  renderList(
    elements.modelList,
    models,
    inventory.configured ? "No models match the current filters." : "Choose model folders in settings to get started.",
  );
  updateActionState();
};

const renderOperation = (operation = activeOperation) => {
  activeOperation = operation;
  const isVisible = Boolean(operation);
  elements.operationPanel.hidden = !isVisible;
  if (!isVisible) return;

  const totalBytes = operation.totalBytes || 0;
  const copiedBytes = Math.min(operation.copiedBytes || 0, totalBytes || operation.copiedBytes || 0);
  const percent = totalBytes ? Math.min(100, Math.round((copiedBytes / totalBytes) * 100)) : 0;
  const current = operation.currentPath ? `Current: ${operation.currentPath}` : "Preparing file list...";
  const count = `${operation.paths?.length || 0} model${operation.paths?.length === 1 ? "" : "s"}`;

  elements.operationTitle.textContent =
    operation.status === "running" ? `${operation.name} (${count})` : operation.message || operation.name;
  elements.operationDetail.textContent =
    operation.status === "error" ? operation.error : operation.status === "success" ? "Operation complete." : current;
  elements.operationElapsed.textContent = formatElapsed(operation.startedAt);
  elements.operationBytes.textContent = totalBytes
    ? `${formatBytes(copiedBytes)} / ${formatBytes(totalBytes)}`
    : `${formatBytes(copiedBytes)} copied`;
  elements.operationPercent.textContent = totalBytes ? `${percent}%` : "Working";
  elements.operationProgressBar.style.width = `${totalBytes ? percent : 8}%`;
  elements.operationPanel.classList.toggle("operation-panel--error", operation.status === "error");
  elements.operationPanel.classList.toggle("operation-panel--success", operation.status === "success");
};

const stopOperationTimers = () => {
  if (elapsedTimer) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
};

const startElapsedTimer = () => {
  if (elapsedTimer) clearInterval(elapsedTimer);
  elapsedTimer = setInterval(() => renderOperation(), 1000);
};

const pollOperation = async (operationId) => {
  try {
    const operation = await api(`/api/operations/${operationId}`);
    renderOperation(operation);
    updateActionState();

    if (operation.status === "running") {
      pollTimer = setTimeout(() => pollOperation(operationId), 500);
      return;
    }

    stopOperationTimers();
    if (operation.status === "success") {
      addLog(operation.message, "success");
      selected.add.clear();
      selected.checkout.clear();
      selected.remove.clear();
      await loadInventory();
    } else {
      addLog(operation.error || "Operation failed.", "error");
      render();
    }
  } catch (error) {
    stopOperationTimers();
    addLog(error.message, "error");
    activeOperation = null;
    render();
  }
};

const loadInventory = async ({ announce = false } = {}) => {
  elements.refreshButton.disabled = true;
  try {
    inventory = await api("/api/inventory");
    render();
    if (!inventory.configured && !elements.settingsDialog.open) {
      openSettings({ firstRun: true });
    }
    if (announce) addLog("Model lists refreshed.", "success");
  } catch (error) {
    addLog(error.message, "error");
  } finally {
    elements.refreshButton.disabled = false;
  }
};

const saveSettings = async () => {
  elements.settingsSaveButton.disabled = true;
  setSettingsError();
  try {
    await api("/api/config", {
      body: JSON.stringify({
        libraryModelsPath: elements.settingsLibraryPath.value,
        localModelsPath: elements.settingsLocalPath.value,
      }),
      method: "PUT",
    });
    closeSettings();
    selected.add.clear();
    selected.checkout.clear();
    selected.remove.clear();
    await loadInventory({ announce: true });
    addLog("Model folder settings saved.", "success");
  } catch (error) {
    setSettingsError(error.message);
    if (error.validation) setSettingsValidation(error.validation);
  } finally {
    elements.settingsSaveButton.disabled = false;
  }
};

const runOperation = async (operation, paths, extra = {}) => {
  if (paths.length === 0) return;

  try {
    const result = await api(`/api/${operation}`, {
      body: JSON.stringify({ paths, ...extra }),
      method: "POST",
    });
    addLog(`Started ${result.name.toLowerCase()} for ${paths.length} model${paths.length === 1 ? "" : "s"}.`);
    renderOperation(result);
    startElapsedTimer();
    render();
    pollOperation(result.id);
  } catch (error) {
    addLog(error.message, "error");
  }
};

document.addEventListener("change", (event) => {
  const checkbox = event.target.closest("input[type='checkbox'][data-default-bucket]");
  if (!checkbox) return;
  if (activeOperation && activeOperation.status === "running") {
    checkbox.checked = !checkbox.checked;
    return;
  }

  const path = checkbox.dataset.path;
  setSelection(path, checkbox.checked ? checkbox.dataset.defaultBucket : "");
  render();
});

elements.addButton.addEventListener("click", () => {
  if (
    elements.removeAfterAdd.checked &&
    !window.confirm(
      `Copy ${selected.add.size} selected model(s) to the SSD library, then delete the local copy?`,
    )
  ) {
    return;
  }
  runOperation("add", [...selected.add], { removeLocal: elements.removeAfterAdd.checked });
});

elements.categoryFilter.addEventListener("change", render);
elements.checkoutButton.addEventListener("click", () => runOperation("checkout", [...selected.checkout]));
elements.clearLogButton.addEventListener("click", () => {
  elements.activityLog.innerHTML = "";
});
elements.refreshButton.addEventListener("click", () => loadInventory({ announce: true }));
elements.returnButton.addEventListener("click", () => {
  if (
    !window.confirm(
      `Return ${selected.remove.size} selected model(s) by deleting the local copy? The SSD library copy is not changed.`,
    )
  ) {
    return;
  }
  runOperation("return", [...selected.remove]);
});
elements.searchInput.addEventListener("input", render);
elements.settingsButton.addEventListener("click", () => openSettings());
elements.settingsCancelButton.addEventListener("click", closeSettings);
elements.settingsCloseButton.addEventListener("click", closeSettings);
elements.settingsForm.addEventListener("submit", (event) => {
  event.preventDefault();
  saveSettings();
});
document.addEventListener("click", async (event) => {
  const browseButton = event.target.closest("[data-path-target]");
  if (!browseButton) return;
  if (!window.modelManager?.selectDirectory) {
    setSettingsError("Folder browsing is available in the macOS app. Paste a folder path here instead.");
    return;
  }

  const folderPath = await window.modelManager.selectDirectory();
  if (folderPath) {
    elements[browseButton.dataset.pathTarget].value = folderPath;
    setSettingsError();
  }
});
elements.stateFilter.addEventListener("change", render);

document.addEventListener("click", (event) => {
  const action = event.target.closest("[data-action-bucket]");
  if (action) {
    if (activeOperation && activeOperation.status === "running") return;
    const path = action.dataset.path;
    const bucket = getSelectedBucket(path) === action.dataset.actionBucket ? "" : action.dataset.actionBucket;
    setSelection(path, bucket);
    render();
    return;
  }

  if (event.target.closest("input, button")) return;

  const card = event.target.closest(".model-card");
  if (!card) return;
  const path = card.dataset.path;
  if (expandedModels.has(path)) {
    expandedModels.delete(path);
  } else {
    expandedModels.add(path);
  }
  render();
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const row = event.target.closest(".model-row");
  if (!row || event.target.closest("input, button")) return;
  event.preventDefault();
  const card = row.closest(".model-card");
  const path = card.dataset.path;
  if (expandedModels.has(path)) {
    expandedModels.delete(path);
  } else {
    expandedModels.add(path);
  }
  render();
});

await loadInventory();
addLog("Ready. Connect the SSD, then refresh if it was plugged in after launch.");
