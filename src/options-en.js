const ids = [
  "autoSaveNew", "autoSaveSent", "groupByAccount", "groupBySender",
  "filenameFormat", "customDateFormat", "destinationSubdir", "destinationMode", "customArchiveFolder",
  "saveAttachments", "attachmentsSubdir", "attachmentPlacement"
];
const els = Object.fromEntries(ids.map(id => [id, document.getElementById(id)]));
const status = document.getElementById("status");
const saveAll = document.getElementById("saveAll");
const clearState = document.getElementById("clearState");

const CHECKBOXES = new Set(["autoSaveNew", "autoSaveSent", "groupByAccount", "groupBySender", "saveAttachments"]);

function setStatus(text) { status.textContent = text; }

function collectSettings() {
  const settings = {};
  for (const id of ids) {
    if (id === "destinationMode" || id === "customArchiveFolder") continue;
    settings[id] = CHECKBOXES.has(id) ? els[id].checked : els[id].value;
  }
  return settings;
}

async function load() {
  document.getElementById("addonVersion").textContent = messenger.runtime.getManifest().version;
  const response = await messenger.runtime.sendMessage({ type: "get-settings" });
  const s = response?.settings || {};
  for (const id of ids) {
    if (CHECKBOXES.has(id)) els[id].checked = Boolean(s[id]);
    else els[id].value = s[id] ?? "";
  }
  if (!s.attachmentsSubdir) els.attachmentsSubdir.value = "Attachments";
  if (!s.attachmentPlacement) els.attachmentPlacement.value = "near";
  if (!s.destinationMode) els.destinationMode.value = "standard";
  updateFolderPanel();
  updatePreview();
  loadPolicy(s);
  document.getElementById("language").value = s.language || "auto";
  await refreshStandardFolder();
  try { const last = await messenger.runtime.sendMessage({type:"delete-status"}); if(last) showDeleteResult(last,false); } catch (_) {}
  try { showReceiptRecovery(await messenger.runtime.sendMessage({type:"receipt-recovery-status"})); } catch (_) {}
}

async function saveSettings(showStatus = true) {
  const response = await messenger.runtime.sendMessage({ type: "save-settings", settings: collectSettings() });
  const s = response?.settings || {};
  if (showStatus) setStatus("Settings saved.");
}

for (const id of ids) {
  const event = CHECKBOXES.has(id) || (id === "attachmentPlacement" || id === "destinationMode") ? "change" : "blur";
  if (id === "customArchiveFolder" || id === "destinationMode") continue;
  els[id].addEventListener(event, () => saveSettings().catch(error => setStatus(`Unable to save settings: ${error}`)));
}

let standardFolder = "";
const folderStatus = document.getElementById("folderStatus");
function updateFolderPanel() {
  document.getElementById("customFolderPanel").hidden = els.destinationMode.value !== "custom";
}
async function refreshStandardFolder() {
  try { standardFolder = await messenger.archiveFiles.getDownloadFolder(); document.getElementById("standardFolderPath").textContent = standardFolder; }
  catch (e) { document.getElementById("standardFolderPath").textContent = "Unable to determine folder: " + e; }
  updatePreview();
}
async function applyDestination(mode, path) {
  const settings = {destinationMode: mode};
  if (path !== undefined) settings.customArchiveFolder = path;
  const r = await messenger.runtime.sendMessage({type:"save-settings", settings});
  if (!r?.settings) throw new Error("Unable to save settings.");
  els.destinationMode.value = r.settings.destinationMode;
  els.customArchiveFolder.value = r.settings.customArchiveFolder;
  updateFolderPanel(); updatePreview();
}
els.destinationMode.addEventListener("change", async () => {
  try {
    if (els.destinationMode.value === "custom" && !els.customArchiveFolder.value) {
      const path = await messenger.archiveFiles.chooseFolder(standardFolder,false, document.documentElement.lang);
      if (!path) { els.destinationMode.value="standard"; updateFolderPanel(); return; }
      await applyDestination("custom",path);
    } else await applyDestination(els.destinationMode.value);
    folderStatus.textContent = "Destination saved.";
  } catch(e) { folderStatus.textContent = "Error: " + e; await load(); }
});
for (const [id,standard] of [["chooseArchiveFolder",false],["chooseStandardFolder",true]]) {
  const button = document.getElementById(id);
  button.addEventListener("click",async () => {
    button.disabled=true;
    try {
      const path=await messenger.archiveFiles.chooseFolder(standard ? standardFolder : els.customArchiveFolder.value || standardFolder,standard, document.documentElement.lang);
      if (!path) return;
      if (standard) await refreshStandardFolder(); else await applyDestination("custom",path);
      folderStatus.textContent="Folder changed: " + path;
    } catch(e) { folderStatus.textContent="Error: " + e; }
    finally {button.disabled=false;}
  });
}
const exampleDate = document.getElementById("exampleDate");
const exampleDateCustom = document.getElementById("exampleDateCustom");
const liveFilenameFormat = document.getElementById("liveFilenameFormat");
const liveFilenameResult = document.getElementById("liveFilenameResult");
const liveAttachmentPath = document.getElementById("liveAttachmentPath");

const SAMPLE_DATE = new Date(2026, 9, 4, 7, 15, 23);

function previewDate(format) {
  const d = SAMPLE_DATE;
  const pad2 = n => String(n).padStart(2, "0");
  const pad3 = n => String(n).padStart(3, "0");
  const monthNames = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  const monthNamesShort = monthNames.map(x => x.slice(0, 3));
  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const dayNamesShort = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const isoWeek = (() => {
    const tmp = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const day = tmp.getUTCDay() || 7;
    tmp.setUTCDate(tmp.getUTCDate() + 4 - day);
    const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
    return Math.ceil((((tmp - yearStart) / 86400000) + 1) / 7);
  })();
  const weekNumber = (weekStartsMonday) => {
    const first = new Date(d.getFullYear(), 0, 1);
    const firstDay = first.getDay();
    const dayOfYear = Math.floor((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - first) / 86400000) + 1;
    const offset = weekStartsMonday ? ((firstDay + 6) % 7) : firstDay;
    return Math.floor((dayOfYear + offset - 1) / 7);
  };
  const values = {
    Y: String(d.getFullYear()).padStart(4, "0"),
    y: pad2(d.getFullYear() % 100),
    m: pad2(d.getMonth() + 1),
    B: monthNames[d.getMonth()], b: monthNamesShort[d.getMonth()],
    d: pad2(d.getDate()), e: String(d.getDate()).padStart(2, " "),
    j: String(Math.floor((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(d.getFullYear(), 0, 1)) / 86400000) + 1).padStart(3, "0"),
    H: pad2(d.getHours()), I: pad2(((d.getHours() + 11) % 12) + 1),
    M: pad2(d.getMinutes()), S: pad2(d.getSeconds()),
    f: String(d.getMilliseconds()).padStart(3, "0") + "000",
    p: d.getHours() < 12 ? "AM" : "PM",
    a: dayNamesShort[d.getDay()], A: dayNames[d.getDay()],
    w: String(d.getDay()), u: String(d.getDay() || 7),
    U: pad2(weekNumber(false)), W: pad2(weekNumber(true)), V: pad2(isoWeek),
    n: String(d.getMonth() + 1),
    z: (() => { const offset = -d.getTimezoneOffset(); const sign = offset >= 0 ? "+" : "-"; const abs = Math.abs(offset); return `${sign}${pad2(Math.floor(abs / 60))}${pad2(abs % 60)}`; })(),
    Z: Intl.DateTimeFormat().resolvedOptions().timeZone || ""
  };
  return String(format || "%Y-%m-%d_%H-%M-%S").replace(/%%|%([A-Za-z])/g, (token, key) => {
    if (token === "%%") return "%";
    return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : token;
  });
}


function sanitizePreview(value) {
  let text = String(value ?? "").trim();
  if (!text) text = "message";
  text = text.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");
  return text.replace(/\s+/g, " ").replace(/[ .]+$/g, "") || "message";
}

function updatePreview() {
  const dateText = previewDate(els.customDateFormat.value);
  const vars = {
    date: dateText,
    date_custom: dateText,
    sender: "Alex Example",
    sender_email: "ivan@example.com",
    recipient: "me@example.com",
    recipient_email: "me@example.com",
    subject: "Order #123",
    account: "me@example.com",
    folder: "Inbox",
    message_id: "abc123@example.com"
  };
  const format = els.filenameFormat.value || "${date_custom}__${subject}";
  const result = sanitizePreview(format.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, key) => vars[key] ?? "")) + ".eml";
  if (exampleDate) exampleDate.querySelector("code").textContent = dateText;
  if (exampleDateCustom) exampleDateCustom.querySelector("code").textContent = dateText;
  if (liveFilenameFormat) liveFilenameFormat.textContent = format;
  if (liveFilenameResult) liveFilenameResult.textContent = result;

  if (liveAttachmentPath) {
    const base = els.destinationMode.value === "custom" ? (els.customArchiveFolder.value || "[Choose a folder]") : (standardFolder || "[Download folder]");
    const route = [];
    const cleanPart = value => String(value || "").replace(/\\/g, "/").split("/").filter(part => part && part !== "." && part !== "..").join("\\");
    if (els.groupByAccount.checked) route.push("me@example.com");
    if (els.groupBySender.checked) route.push("sender@example.com");
    const attachmentFolder = cleanPart(els.attachmentsSubdir.value) || "Attachments";
    const root = cleanPart(els.destinationSubdir.value);
    const folderParts = els.attachmentPlacement.value === "separate"
      ? [base, root, attachmentFolder, ...route, "document.pdf"]
      : [base, root, ...route, attachmentFolder, "document.pdf"];
    liveAttachmentPath.textContent = folderParts.filter(Boolean).join("\\");
  }
}

updatePreview();
els.customDateFormat.addEventListener("input", updatePreview);
els.filenameFormat.addEventListener("input", updatePreview);
els.attachmentsSubdir.addEventListener("input", updatePreview);
els.attachmentPlacement.addEventListener("change", updatePreview);
els.destinationSubdir.addEventListener("input", updatePreview);
els.groupByAccount.addEventListener("change", updatePreview);
els.groupBySender.addEventListener("change", updatePreview);

saveAll.addEventListener("click", async () => {
  saveAll.disabled = true;
  setStatus("Exporting all current messages…");
  try {
    const response = await messenger.runtime.sendMessage({ type: "save-all-current" });
    if (!response?.ok) setStatus(response?.error || "Unable to start operation.");
  } catch (error) {
    setStatus(`Unable to start: ${error}`);
  } finally {
    saveAll.disabled = false;
  }
});

clearState.addEventListener("click", async () => {
  if (!window.confirm("Clear export history and deletion receipts? Messages and EML files will not be removed, but may be exported again.")) return;
  await messenger.runtime.sendMessage({ type: "clear-state" });
  setStatus("Export history cleared.");
});

messenger.runtime.onMessage.addListener(message => {
  if (!message) return;
  if (message.type === "bulk-start") {
    setStatus(`Export started. Folders: ${message.folders}`);
  } else if (message.type === "folder") {
    setStatus(`Folder: ${message.folder}`);
  } else if (message.type === "progress") {
    setStatus(`${message.operation === "prepare" ? "Preparing messages" : "Bulk export"}\nProcessed: ${message.total}\nMessages saved: ${message.saved}\nDuplicates: ${message.skipped}\nMessage errors: ${message.errors}\nAttachments saved: ${message.attachmentsSaved}\nAttachment errors: ${message.attachmentErrors}${message.path ? `\nLast file: ${message.path}` : ""}`);
  } else if (message.type === "bulk-done") {
    setStatus(`Done. Messages processed: ${message.total}, saved ${message.saved}, duplicates ${message.skipped}, errors ${message.errors}. Attachments: ${message.attachmentsSaved}, errors ${message.attachmentErrors}.`);
  } else if (message.type === "receipt-recovery-done") {
    showReceiptRecovery(message.result);
  } else if (message.type === "delete-done") {
    showDeleteResult(message.result, false);
  } else if (message.type === "new-mail") {
    if (message.path) setStatus(`${message.outgoing ? "Sent message" : "New message"} saved:\n${message.path}`);
    else if (message.skipped) setStatus("Message was already saved.");
    else if (message.error) setStatus("Message export failed. See the extension console.");
  }
});

const policyIds = ["deleteEnabled", "deleteReadEnabled", "deleteReadValue", "deleteReadUnit", "deleteUnreadEnabled", "deleteUnreadValue", "deleteUnreadUnit", "deleteAgeBasis", "deleteProtectFlagged", "deleteAllowSent", "deleteAllowRepliedThreads", "deleteCheckMode", "deleteCheckMinutes"];
const policyEls = Object.fromEntries(policyIds.map(id => [id, document.getElementById(id)]));
const deleteStatus = document.getElementById("deleteStatus");
const previewDelete = document.getElementById("previewDelete");
const prepareDelete = document.getElementById("prepareDelete");
let appliedPolicy = {};
let policyLoaded = false;
function loadPolicy(settings) {
  for (const id of policyIds) {
    const el = policyEls[id];
    if (el.type === "checkbox") el.checked = Boolean(settings[id]);
    else el.value = settings[id];
  }
  appliedPolicy = Object.fromEntries(policyIds.map(id => [id, settings[id]]));
  policyLoaded = true;
  updateInterval();
  deleteStatus.textContent = settings.deleteEnabled ? "Automatic deletion enabled." : "Automatic deletion disabled.";
}
function collectPolicy() {
  if (!policyLoaded) throw new Error("Settings have not loaded yet.");
  const data = {};
  for (const id of policyIds) {
    const el = policyEls[id];
    if (el.type === "number" && (!el.value || !el.checkValidity())) throw new Error(id === "deleteCheckMinutes" ? "Interval must be an integer from 1 to 60." : "Enter an integer from 1 to 100000 for each retention period.");
    data[id] = el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) : el.value;
  }
  return data;
}
function showReceiptRecovery(r) {
  if (r) document.getElementById("receiptRecoveryStatus").textContent = `Missed inbox exports: checked ${r.attempted} · saved and verified ${r.verified} · unresolved ${r.unresolved} · errors ${r.errors} · ${new Date(r.time).toLocaleString()}`;
}
function showDeleteResult(r, dryRun) {
  if (!r) return;
  const prefix = dryRun ? "Preview — nothing was deleted." : `Last check: ${new Date(r.time).toLocaleString()}.`;
  deleteStatus.textContent = `${prefix}\nChecked: ${r.checked} · Eligible: ${r.eligible} · Moved: ${r.moved}\nWaiting for age/status: ${r.pending} · Unverified/protected: ${r.blocked} · Errors: ${r.errors}`;
  const reasons = r.reasons ?? {};
  if (reasons.sentProtected || reasons.repliedThreadProtected || reasons.threadCheckUnavailable) {
    deleteStatus.textContent += `\nSent mail protected: ${reasons.sentProtected ?? 0} · In conversations with replies: ${reasons.repliedThreadProtected ?? 0} · Conversation lookup unavailable: ${reasons.threadCheckUnavailable ?? 0}`;
  }
}
function updateInterval() {
  const manual = policyEls.deleteCheckMode.value === "manual";
  document.getElementById("manualInterval").hidden = !manual;
  const units = {minutes:1, hours:60, days:1440, weeks:10080, months:43200, years:525600};
  const values = ["Read", "Unread"].filter(k => policyEls["delete"+k+"Enabled"].checked).map(k => Number(policyEls["delete"+k+"Value"].value) * units[policyEls["delete"+k+"Unit"].value]);
  const n = manual ? Number(policyEls.deleteCheckMinutes.value) : Math.max(1, Math.min(60, ...values));
  document.getElementById("effectiveInterval").textContent = !policyEls.deleteEnabled.checked || !values.length ? "Automatic checks disabled." : `Scheduled interval: ${n} min.`;
}
let policyQueue = Promise.resolve();
for (const [id, el] of Object.entries(policyEls)) el.addEventListener("change", () => {
  if (!policyLoaded) return;
  // Persist the changed field only, avoiding stale writes from rapid edits.
  if (el.type === "number" && (!el.value || !el.checkValidity())) {
    el.value = appliedPolicy[id];
    deleteStatus.textContent = "Invalid number; previous value retained.";
    updateInterval(); return;
  }
  const value = el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) : el.value;
  updateInterval();
  policyQueue = policyQueue.then(async () => {
    const response = await messenger.runtime.sendMessage({type:"save-settings", settings:{[id]:value}});
    if (!response?.settings) throw new Error("Unable to save settings.");
    appliedPolicy = Object.fromEntries(policyIds.map(key => [key, response.settings[key]]));
    deleteStatus.textContent = "Rules saved automatically.";
  }).catch(async error => {
    deleteStatus.textContent = `Error: ${error.message || error}`;
    try { const r = await messenger.runtime.sendMessage({type:"get-settings"}); loadPolicy(r.settings); } catch (_) {}
  });
});
document.getElementById("language").addEventListener("change", async event => {
  const choice = event.target.value;
  try {
    await policyQueue;
    const response = await messenger.runtime.sendMessage({type:"save-settings",settings:{language:choice}});
    if (!response?.settings) throw new Error("Unable to save settings.");
    const lang = await resolveLanguage(choice);
    if (lang !== document.documentElement.lang) location.replace("options-"+lang+".html");
  } catch(e) {setStatus(`Error: ${e}`);}
});
previewDelete.addEventListener("click", async () => {
  try {
    await policyQueue;
    const data = collectPolicy();
    previewDelete.disabled = true;
    deleteStatus.textContent = "Checking messages against selected rules (no moves)…";
    showDeleteResult(await messenger.runtime.sendMessage({ type: "preview-delete", settings: data }), true);
  } catch (error) { deleteStatus.textContent = `Error: ${error.message || error}`; }
  finally { previewDelete.disabled = false; }
});
prepareDelete.addEventListener("click", async () => {
  if (!policyLoaded) return;
  await policyQueue;
  if (appliedPolicy.deleteEnabled) { deleteStatus.textContent = "Disable automatic deletion first."; return; }
  if (!window.confirm("Re-export messages without a verified EML copy? Additional files may be created. Nothing is deleted.")) return;
  prepareDelete.disabled = true;
  saveAll.disabled = true;
  try {
    deleteStatus.textContent = "Preparation started. See bulk export for progress.";
    const response = await messenger.runtime.sendMessage({ type: "prepare-delete" });
    deleteStatus.textContent = response?.ok ? `Preparation complete. Saved: ${response.result.saved}; skipped: ${response.result.skipped}; errors: ${response.result.errors}. Now run a preview without deleting.` : response?.error || "Preparation failed.";
  } catch (error) { deleteStatus.textContent = `Error: ${error.message || error}`; }
  finally { prepareDelete.disabled = false; saveAll.disabled = false; }
});
load().catch(error => setStatus(`Unable to load settings: ${error}`));
