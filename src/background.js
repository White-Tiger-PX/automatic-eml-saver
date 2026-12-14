/* Automatic EML Saver — сохранение EML и безопасное перемещение в корзину. */

const DEFAULT_SETTINGS = {
  autoSaveNew: true,
  autoSaveSent: true,
  groupByAccount: true,
  groupBySender: false,
  filenameFormat: "${date_custom}__${subject}",
  customDateFormat: "%Y-%m-%d_%H-%M-%S",
  destinationSubdir: "",
  destinationMode: "standard",
  customArchiveFolder: "",
  saveAttachments: false,
  attachmentsSubdir: "Attachments",
  attachmentPlacement: "near",
  language: "auto",
  deleteCheckMode: "adaptive",
  deleteCheckMinutes: 5,
  deleteEnabled: false,
  deleteReadEnabled: true,
  deleteReadValue: 30,
  deleteReadUnit: "days",
  deleteUnreadEnabled: false,
  deleteUnreadValue: 30,
  deleteUnreadUnit: "days",
  deleteAgeBasis: "saved",
  deleteProtectFlagged: true,
  deleteAllowSent: false,
  deleteAllowRepliedThreads: false
};

const SETTINGS_KEY = "settings";
const STATE_KEY = "processedMessageHashes";
const MAX_REMEMBERED = 100000;
const MAX_SUBJECT_LENGTH = 120;
const MAX_PATH_PART = 200;
const MAX_ATTACHMENT_NAME = 220;

let operationQueue = Promise.resolve();
let bulkRunning = false;
let conversationRevision = 0;
const accountCache = new Map();

function safeFilename(value, fallback, maxLength = MAX_PATH_PART) {
  let text = String(value ?? "").trim();
  if (!text) text = fallback;
  text = text.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");
  text = text.replace(/\s+/g, " ").trim().replace(/[ .]+$/g, "");
  if (!text) text = fallback;
  const reserved = new Set([
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
  ]);
  if (reserved.has(text.split(".")[0].toUpperCase())) text = "_" + text;
  return text.slice(0, maxLength).replace(/[ .]+$/g, "") || fallback;
}

function normalizeRelativePath(value) {
  let text = String(value ?? "").trim().replace(/\\/g, "/");
  text = text.replace(/^\/+|\/+$/g, "");
  if (!text) return "";
  return text.split("/")
    .filter(Boolean)
    .filter(part => part !== "." && part !== "..")
    .map(part => safeFilename(part, "_", 100))
    .join("/");
}

function normalizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  return {
    autoSaveNew: Boolean(s.autoSaveNew),
    autoSaveSent: Boolean(s.autoSaveSent),
    groupByAccount: Boolean(s.groupByAccount),
    groupBySender: Boolean(s.groupBySender),
    filenameFormat: String(s.filenameFormat || DEFAULT_SETTINGS.filenameFormat).trim() || DEFAULT_SETTINGS.filenameFormat,
    customDateFormat: String(s.customDateFormat || DEFAULT_SETTINGS.customDateFormat).trim() || DEFAULT_SETTINGS.customDateFormat,
    destinationSubdir: normalizeRelativePath(s.destinationSubdir),
    destinationMode: s.destinationMode === "custom" ? "custom" : "standard",
    customArchiveFolder: String(s.customArchiveFolder || "").trim(),
    saveAttachments: Boolean(s.saveAttachments),
    attachmentsSubdir: normalizeRelativePath(s.attachmentsSubdir) || "Attachments",
    attachmentPlacement: s.attachmentPlacement === "separate" ? "separate" : "near",
    language: ["en", "ru"].includes(s.language) ? s.language : "auto",
    deleteCheckMode: s.deleteCheckMode === "manual" ? "manual" : "adaptive",
    deleteCheckMinutes: Number.isInteger(Number(s.deleteCheckMinutes)) && Number(s.deleteCheckMinutes) >= 1 && Number(s.deleteCheckMinutes) <= 60 ? Number(s.deleteCheckMinutes) : 5,
    deleteEnabled: s.deleteEnabled === true,
    deleteReadEnabled: s.deleteReadEnabled === true,
    deleteReadValue: validDelay(s.deleteReadValue, 30),
    deleteReadUnit: validUnit(s.deleteReadUnit),
    deleteUnreadEnabled: s.deleteUnreadEnabled === true,
    deleteUnreadValue: validDelay(s.deleteUnreadValue, 30),
    deleteUnreadUnit: validUnit(s.deleteUnreadUnit),
    deleteAgeBasis: s.deleteAgeBasis === "message" ? "message" : "saved",
    deleteProtectFlagged: s.deleteProtectFlagged !== false,
    deleteAllowSent: s.deleteAllowSent === true,
    deleteAllowRepliedThreads: s.deleteAllowRepliedThreads === true
  };
}

async function getSettings() {
  const stored = await messenger.storage.local.get({ [SETTINGS_KEY]: DEFAULT_SETTINGS });
  return normalizeSettings(stored[SETTINGS_KEY]);
}

let settingsQueue = Promise.resolve();
function saveSettings(settings) {
  const run = settingsQueue.then(async () => {
    const normalized = normalizeSettings({ ...(await getSettings()), ...settings });
    await messenger.storage.local.set({ [SETTINGS_KEY]: normalized });
    return normalized;
  });
  settingsQueue = run.catch(console.error);
  return run;
}

async function loadState() {
  const stored = await messenger.storage.local.get({ [STATE_KEY]: [] });
  return new Set(Array.isArray(stored[STATE_KEY]) ? stored[STATE_KEY] : []);
}

async function saveState(state) {
  let values = Array.from(state);
  if (values.length > MAX_REMEMBERED) values = values.slice(values.length - MAX_REMEMBERED);
  await messenger.storage.local.set({ [STATE_KEY]: values });
}

async function sha256Hex(file) {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

async function* iterateMessageList(messageListPromise) {
  let page = await messageListPromise;
  while (page) {
    for (const message of page.messages ?? []) yield message;
    if (!page.id) break;
    page = await messenger.messages.continueList(page.id);
  }
}

function flattenFolders(folder, out = []) {
  if (!folder) return out;
  if (!folder.isVirtual && !folder.isUnified && !folder.isTag) out.push(folder);
  for (const child of folder.subFolders ?? []) flattenFolders(child, out);
  return out;
}

async function getAllFolders() {
  const accounts = await messenger.accounts.list(true);
  accountCache.clear();
  const folders = [];
  for (const account of accounts) {
    accountCache.set(account.id, account);
    if (account.rootFolder) flattenFolders(account.rootFolder, folders);
  }
  return folders;
}

async function refreshAccount(accountId) {
  if (!accountId) return null;
  try {
    const account = await messenger.accounts.get(accountId, true);
    if (account) accountCache.set(accountId, account);
    return account;
  } catch (_) {
    return accountCache.get(accountId) || null;
  }
}

function emailFromHeader(value) {
  const text = String(value ?? "").trim();
  const angle = text.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/);
  if (angle) return angle[1].toLowerCase();
  const bare = text.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return bare ? bare[0].toLowerCase() : "";
}

function displayPart(value) {
  const text = String(value ?? "").trim();
  const match = text.match(/^(.*?)\s*<[^<>]+>$/);
  return match ? match[1].trim() : text;
}

function getFirstRecipient(message) {
  return Array.isArray(message?.recipients) && message.recipients.length ? String(message.recipients[0]) : "";
}

function getAccountForFolder(folder) {
  if (!folder?.accountId) return null;
  return accountCache.get(folder.accountId) || null;
}

function getAccountEmail(folder, fallback = "unknown-account") {
  const account = getAccountForFolder(folder);
  const email = String(account?.identities?.[0]?.email || "").trim().toLowerCase();
  if (email) return email;
  if (account?.name) return String(account.name);
  return fallback;
}

function formatDateCustom(date, format) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return "unknown-date";

  const pad2 = n => String(n).padStart(2, "0");
  const pad3 = n => String(n).padStart(3, "0");
  const monthNames = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  const monthNamesShort = monthNames.map(x => x.slice(0, 3));
  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const dayNamesShort = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  // ISO week number (01..53).
  const isoWeek = (() => {
    const tmp = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const day = tmp.getUTCDay() || 7;
    tmp.setUTCDate(tmp.getUTCDate() + 4 - day);
    const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
    return Math.ceil((((tmp - yearStart) / 86400000) + 1) / 7);
  })();

  // %U = week number, Sunday first; %W = week number, Monday first.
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
    B: monthNames[d.getMonth()],
    b: monthNamesShort[d.getMonth()],
    d: pad2(d.getDate()),
    e: String(d.getDate()).padStart(2, " "),
    j: String(Math.floor((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(d.getFullYear(), 0, 1)) / 86400000) + 1).padStart(3, "0"),
    H: pad2(d.getHours()),
    I: pad2(((d.getHours() + 11) % 12) + 1),
    M: pad2(d.getMinutes()),
    S: pad2(d.getSeconds()),
    f: String(d.getMilliseconds()).padStart(3, "0") + "000",
    p: d.getHours() < 12 ? "AM" : "PM",
    a: dayNamesShort[d.getDay()],
    A: dayNames[d.getDay()],
    w: String(d.getDay()),
    u: String(d.getDay() || 7),
    U: pad2(weekNumber(false)),
    W: pad2(weekNumber(true)),
    V: pad2(isoWeek),
    n: String(d.getMonth() + 1),
    z: (() => {
      const offset = -d.getTimezoneOffset();
      const sign = offset >= 0 ? "+" : "-";
      const abs = Math.abs(offset);
      return `${sign}${pad2(Math.floor(abs / 60))}${pad2(abs % 60)}`;
    })(),
    Z: Intl.DateTimeFormat().resolvedOptions().timeZone || ""
  };

  return String(format || "%Y-%m-%d_%H-%M-%S").replace(/%%|%([A-Za-z])/g, (token, key) => {
    if (token === "%%") return "%";
    return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : token;
  });
}

function sanitizeRelativeFilename(text, fallback = "message") {
  let value = safeFilename(text, fallback, 220);
  value = value.replace(/\.eml$/i, "");
  return value || fallback;
}

function substituteTemplate(template, vars) {
  const source = String(template || DEFAULT_SETTINGS.filenameFormat);
  return source.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, key) => vars[key] ?? "");
}

function messageFolderName(folder) {
  return safeFilename(folder?.name || "root", "root", 150);
}

function buildRouting(settings, folder, message) {
  const parts = [];
  if (settings.groupByAccount) parts.push(safeFilename(getAccountEmail(folder), "unknown-account"));
  if (settings.groupBySender) parts.push(safeFilename(emailFromHeader(message?.author) || "unknown-sender", "unknown-sender"));
  return parts;
}

async function chooseMessageDate(message, eventDate = null) {
  if (eventDate) return new Date(eventDate);
  return message?.date ? new Date(message.date) : new Date();
}

async function waitForDownload(downloadId, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const items = await messenger.downloads.search({ id: downloadId });
    const item = items?.[0];
    if (!item) throw new Error(`Download ${downloadId} not found`);
    if (item.state === "complete") return item;
    if (item.state === "interrupted") throw new Error(item.error || `Download ${downloadId} interrupted`);
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`Download ${downloadId} timed out`);
}

function fileDownloadRelativePath(settings, folder, message, date) {
  const sender = String(message?.author || "").trim();
  const senderEmail = emailFromHeader(sender) || "unknown-sender";
  const senderName = displayPart(sender) || senderEmail;
  const recipient = getFirstRecipient(message);
  const accountEmail = getAccountEmail(folder);
  const subject = sanitizeRelativeFilename(message?.subject || "no_subject", "no_subject");
  const messageId = safeFilename(String(message?.headerMessageId || "").replace(/[<>]/g, ""), "no-message-id", 200);
  const vars = {
    date: formatDateCustom(date, settings.customDateFormat),
    date_custom: formatDateCustom(date, settings.customDateFormat),
    sender: senderName || senderEmail,
    sender_email: senderEmail,
    recipient: displayPart(recipient) || emailFromHeader(recipient) || "",
    recipient_email: emailFromHeader(recipient),
    subject,
    account: accountEmail,
    folder: messageFolderName(folder),
    message_id: messageId
  };
  const baseName = sanitizeRelativeFilename(substituteTemplate(settings.filenameFormat, vars), "message");
  const filename = `${baseName}.eml`;
  const root = normalizeRelativePath(settings.destinationSubdir);
  const routing = buildRouting(settings, folder, message);
  return [root, ...routing, filename].filter(Boolean).join("/");
}

async function downloadFile(file, relativePath, settings) {
  if (settings.destinationMode === "custom") {
    if (!settings.customArchiveFolder) throw new Error("Select an EML archive folder in settings.");
    const filename = await messenger.archiveFiles.writeFile(settings.customArchiveFolder, relativePath, await fileBase64(file));
    return { state: "complete", exists: true, fileSize: file.size, filename, id: null };
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const downloadId = await messenger.downloads.download({
      url: objectUrl,
      filename: relativePath,
      saveAs: false,
      conflictAction: "uniquify"
    });
    return await waitForDownload(downloadId);
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  }
}

async function fileBase64(file) {
  return new Uint8Array(await file.arrayBuffer()).toBase64();
}

async function saveAttachments(message, folder, settings, date) {
  if (!settings.saveAttachments) return { saved: 0, errors: 0 };
  let attachments;
  try {
    attachments = await messenger.messages.listAttachments(message.id);
  } catch (error) {
    console.error("[EML Saver] listAttachments failed:", error);
    return { saved: 0, errors: 1 };
  }
  let saved = 0;
  let errors = 0;
  const routing = buildRouting(settings, folder, message);
  const root = normalizeRelativePath(settings.destinationSubdir);
  const attachmentRoot = normalizeRelativePath(settings.attachmentsSubdir) || "Attachments";

  let attachmentIndex = 0;
  for (const attachment of attachments || []) {
    attachmentIndex++;
    try {
      const file = await messenger.messages.getAttachmentFile(message.id, attachment.partName);
      if (!file || file.size < 0) throw new Error("Empty or unavailable attachment");

      const originalName = String(attachment.name ?? "").trim() || String(file.name ?? "").trim();

      // Сохраняем ТОЛЬКО вложения, у которых есть расширение.
      // Файлы без расширения (LICENSE, README, Makefile, document и т.п.) намеренно пропускаются.
      const extensionMatch = originalName.match(/\.([^.\s/\\]+)$/);
      if (!extensionMatch) {
        console.log(`[EML Saver] Skipped attachment without extension: ${originalName || `(part ${attachment?.partName || "?"})`}`);
        continue;
      }

      const safeName = safeFilename(originalName, `attachment-${String(attachmentIndex).padStart(3, "0")}.${extensionMatch[1]}`, MAX_ATTACHMENT_NAME);
      // near:     Email/ACCOUNT/SENDER/Вложения/файл.ext
      // separate: Email/Вложения/ACCOUNT/SENDER/файл.ext
      // Параметры группировки по аккаунту/отправителю в обоих случаях одинаковы.
      const relativePath = settings.attachmentPlacement === "separate"
        ? [root, attachmentRoot, ...routing, safeName].filter(Boolean).join("/")
        : [root, ...routing, attachmentRoot, safeName].filter(Boolean).join("/");
      await downloadFile(file, relativePath, settings);
      saved++;
    } catch (error) {
      errors++;
      console.error("[EML Saver] Attachment failed:", attachment?.name || `(part ${attachment?.partName || "?"})`, error);
    }
  }
  return { saved, errors };
}

async function saveRawMessage(message, folder, state, settings, counters, eventDate = null, preparedReceipts = null, recovered = false) {
  const recoveryReadRevision = recovered ? readRevision : null;
  if (message?.headersOnly || message?.external) { counters.errors++; return { error: true }; }
  let raw;
  try {
    raw = await messenger.messages.getRaw(message.id, { data_format: "File", decrypt: false });
  } catch (error) {
    console.error("[EML Saver] getRaw failed:", message?.id, error);
    counters.errors++;
    return { error: true };
  }
  if (!raw || raw.size <= 0) {
    counters.errors++;
    console.error("[EML Saver] Empty raw message:", message?.id);
    return { error: true };
  }

  let hash;
  try {
    hash = await sha256Hex(raw);
  } catch (error) {
    counters.errors++;
    console.error("[EML Saver] SHA-256 failed:", error);
    return { error: true };
  }

  const effectiveFolder = message?.folder || folder || null;
  const key = receiptKey(effectiveFolder, message, hash);
  if (preparedReceipts) {
    if (!key) { counters.skipped++; return { skipped: true }; }
    const candidates = preparedReceipts.get(receiptLocation(effectiveFolder.accountId, effectiveFolder.path, message.headerMessageId)) ?? [];
    for (const receipt of candidates) {
      const verified = receipt.hash === hash && receipt.size === raw.size
        ? await verifiedDownload(receipt)
        : await matchesWithLocalHeaders(raw, receipt);
      if (verified) {
        counters.skipped++;
        counters.verifiedExisting++;
        return { skipped: true };
      }
    }
  } else if (state.has(hash)) {
    counters.skipped++;
    return { skipped: true };
  }
  if (effectiveFolder?.accountId && !accountCache.has(effectiveFolder.accountId)) await refreshAccount(effectiveFolder.accountId);
  const messageDate = await chooseMessageDate(message, eventDate);
  const relativePath = fileDownloadRelativePath(settings, effectiveFolder, message, messageDate);

  let item;
  try {
    item = await downloadFile(raw, relativePath, settings);
  } catch (error) {
    counters.errors++;
    console.error("[EML Saver] EML download failed:", relativePath, error);
    return { error: true };
  }

  const savedAt = Date.now();
  const attachmentResult = await saveAttachments(message, effectiveFolder, settings, messageDate);
  if (key && attachmentResult.errors === 0 && item?.state === "complete" && item.exists === true && item.fileSize === raw.size && item.filename) {
    const receipt = { hash, folderId: effectiveFolder.id, folderPath: effectiveFolder.path,
      accountId: effectiveFolder.accountId, headerMessageId: message.headerMessageId,
      savedAt, messageAt: message.date ? new Date(message.date).getTime() : null,
      downloadId: item.id, path: item.filename, size: raw.size };
    try {
      if (!preparedReceipts || await verifiedDownload(receipt)) {
        if (recovered) { receipt.recovered = true; receipt.savedAt = Date.now(); }
        if (recovered && canTrackReads && readRevision === recoveryReadRevision && message.read === true) {
          receipt.readObservedAt = Date.now();
        }
        await messenger.storage.local.set({ [key]: receipt });
        if (preparedReceipts) {
          counters.verifiedNew++;
          indexReceipt(preparedReceipts, receipt);
        }
      } else {
        counters.errors++;
      }
    }
    catch (error) { console.error("[EML Saver] Could not store export receipt", error); }
  }

  state.add(hash);
  counters.saved++;
  counters.attachmentsSaved += attachmentResult.saved;
  counters.attachmentErrors += attachmentResult.errors;

  return {
    saved: true,
    path: item.filename,
    timestamp: messageDate.toISOString(),
    attachmentsSaved: attachmentResult.saved,
    attachmentErrors: attachmentResult.errors
  };
}

async function reportStatus(type, payload = {}) {
  try { await messenger.runtime.sendMessage({ type, ...payload }); } catch (_) {}
}

async function saveMessages(messageListPromise, folder, settings, counters, operationLabel, preparedReceipts) {
  const state = await loadState();
  for await (const message of iterateMessageList(messageListPromise)) {
    counters.total++;
    const result = await saveRawMessage(message, folder, state, settings, counters, null, preparedReceipts);
    if (result.saved || result.error) await saveState(state);
    if (counters.total % 10 === 0 || result.saved || result.error) {
      await reportStatus("progress", {
        operation: operationLabel,
        total: counters.total,
        saved: counters.saved,
        skipped: counters.skipped,
        errors: counters.errors,
        attachmentsSaved: counters.attachmentsSaved,
        attachmentErrors: counters.attachmentErrors,
        path: result.path || null
      });
    }
  }
  await saveState(state);
}

async function saveAllCurrentMessages(prepare = false) {
  const settings = await getSettings();
  const folders = await getAllFolders();
  const counters = { total: 0, saved: 0, skipped: 0, errors: 0, attachmentsSaved: 0, attachmentErrors: 0 };
  const preparedReceipts = prepare ? new Map() : null;
  if (preparedReceipts) {
    counters.verifiedExisting = 0;
    counters.verifiedNew = 0;
    for (const [key, receipt] of Object.entries(await messenger.storage.local.get(null))) {
      if (key.startsWith(RECEIPT_PREFIX) && receipt) indexReceipt(preparedReceipts, receipt);
    }
  }
  await reportStatus("bulk-start", { folders: folders.length });
  for (const folder of folders) {
    if (prepare && !eligibleFolder(folder, folders)) continue;
    await reportStatus("folder", { folder: folder.path || folder.name || "(unnamed)" });
    try {
      await saveMessages(messenger.messages.list(folder.id), folder, settings, counters, prepare ? "prepare" : "export", preparedReceipts);
    } catch (error) {
      counters.errors++;
      console.error("[EML Saver] Folder processing failed:", folder, error);
    }
  }
  await reportStatus("bulk-done", counters);
  return counters;
}

function enqueueOperation(operation) {
  const run = operationQueue.then(operation, operation);
  operationQueue = run.catch(error => console.error("[EML Saver] Queue operation failed:", error));
  return run;
}

const RECEIPT_PREFIX = "exportReceipt:";
const DELETE_STATUS = "lastDeleteStatus";
const DELETE_ALARM = "eml-saver-retention";
const UNIT_MS = { minutes: 60000, hours: 3600000, days: 86400000, weeks: 604800000, months: 2592000000, years: 31536000000 };
const PROTECTED_FOLDER_TYPES = new Set(["trash", "drafts", "templates", "outbox", "queue"]);
let sweepQueued = false;
let readRevision = 0;
let readObservationFailed = false;
const readWatcher = messenger.messages.onUpdated;
const canTrackReads = typeof readWatcher?.addListener === "function";

function validDelay(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 100000 ? number : fallback;
}
function validUnit(value) { return Object.hasOwn(UNIT_MS, value) ? value : "days"; }
function receiptKey(folder, message, hash) {
  if (!folder?.id || !folder.accountId || !folder.path || !message?.headerMessageId || message.external || message.headersOnly) return null;
  if (!Array.isArray(folder.specialUse) || folder.specialUse.some(x => PROTECTED_FOLDER_TYPES.has(x))) return null;
  return RECEIPT_PREFIX + JSON.stringify([folder.accountId, folder.path, hash]);
}
function receiptLocation(accountId, folderPath, headerMessageId) {
  return JSON.stringify([accountId, folderPath, headerMessageId]);
}
function indexReceipt(index, receipt) {
  const location = receiptLocation(receipt.accountId, receipt.folderPath, receipt.headerMessageId);
  if (!index.has(location)) index.set(location, []);
  index.get(location).push(receipt);
}
function eligibleFolder(folder, folders) {
  if (!folder?.accountId || !folder.path || folder.path === "/" || folder.isRoot || folder.isVirtual || folder.isUnified || folder.isTag || !Array.isArray(folder.specialUse)) return false;
  // Защищаем также все подпапки Корзины/Черновиков/Исходящих.
  return !folders.some(f => f.accountId === folder.accountId &&
    (f.path === folder.path || folder.path.startsWith(f.path + "/")) &&
    f.specialUse?.some(x => PROTECTED_FOLDER_TYPES.has(x)));
}
async function verifiedDownload(receipt) {
  try {
    // Проверяем реальные байты, а не только метаданные истории загрузок.
    return !!receipt.path && Number.isSafeInteger(receipt.size) && receipt.size > 0 &&
      /^[0-9a-f]{64}$/.test(receipt.hash) &&
      await messenger.archiveFiles.verifyFile(receipt.path, receipt.size, receipt.hash) === true;
  } catch (_) { return false; }
}
async function matchesWithLocalHeaders(raw, receipt) {
  const max = 64 * 1024 * 1024;
  if (!receipt.path || !Number.isSafeInteger(receipt.size) || receipt.size <= 0 ||
      receipt.size > max || raw.size > max) return false;
  return await messenger.archiveFiles.matchesArchivedMessage(receipt.path, receipt.size, receipt.hash, await fileBase64(raw));
}
function readTime(receipt, now) {
  const value = receipt.readObservedAt;
  return Number.isSafeInteger(value) && value > 0 && value <= now ? value : null;
}
function ageStart(receipt, settings, now, read) {
  if (read) return canTrackReads && !readObservationFailed ? readTime(receipt, now) : null;
  return settings.deleteAgeBasis === "message" && !receipt.recovered ? receipt.messageAt : receipt.savedAt;
}
function updateReadObservation(receipt, read, now, event = false) {
  const prior = readTime(receipt, now);
  const next = read ? (event ? now : (prior ?? now)) : null;
  if (receipt.readObservedAt === next || (!read && receipt.readObservedAt === undefined)) return receipt;
  return {...receipt, readObservedAt: next};
}
function delayFor(settings, read) {
  const prefix = read ? "deleteRead" : "deleteUnread";
  return settings[prefix + "Enabled"] ? settings[prefix + "Value"] * UNIT_MS[settings[prefix + "Unit"]] : Infinity;
}
function due(receipt, settings, now, read) {
  if (!Number.isFinite(receipt.savedAt) || receipt.savedAt <= 0 || now < receipt.savedAt) return false;
  if (read === undefined) {
    // An unobserved, archived letter must be queried before the read clock can start.
    return (canTrackReads && settings.deleteReadEnabled && readTime(receipt, now) === null) ||
      due(receipt, settings, now, true) || due(receipt, settings, now, false);
  }
  const start = ageStart(receipt, settings, now, read);
  return Number.isFinite(start) && start > 0 && now - start >= delayFor(settings, read);
}
if (canTrackReads) {
  readWatcher.addListener((message, changed) => {
    if (typeof changed?.read !== "boolean" || !message?.folder?.accountId ||
        !message.folder.path || !message.headerMessageId) return;
    // Invalidate any in-flight sweep synchronously, including a read/unread/read burst.
    readRevision++;
    const observed = Date.now();
    const location = receiptLocation(message.folder.accountId, message.folder.path, message.headerMessageId);
    return enqueueOperation(async () => {
      const storage = await messenger.storage.local.get(null);
      const updates = {};
      for (const [key, r] of Object.entries(storage)) {
        if (!key.startsWith(RECEIPT_PREFIX) || !r ||
            receiptLocation(r.accountId, r.folderPath, r.headerMessageId) !== location) continue;
        const next = updateReadObservation(r, changed.read, observed, true);
        if (next !== r) updates[key] = next;
      }
      if (Object.keys(updates).length) await messenger.storage.local.set(updates);
    }).catch(error => {
      // If the reset could not be persisted, do not trust any old clock in this session.
      readObservationFailed = true;
      console.error("[EML Saver] Read timestamp could not be recorded:", error);
    }).finally(() => planSweep(true).catch(console.error));
  });
}
function messageBlockReason(message, folder, receipt, settings) {
  if (!message || message.external || message.headersOnly || typeof message.read !== "boolean") return "incompleteMessage";
  if (!message.folder?.id) return "missingSourceFolder";
  if (message.folder.id !== folder.id) return "changedSourceFolder";
  if (message.headerMessageId !== receipt.headerMessageId) return "changedMessageId";
  if (settings.deleteProtectFlagged && message.flagged !== false) return "starredOrUnknownFlag";
  return null;
}

function folderHasUse(folder, ancestors, types) {
  return ancestors.some(parent => parent.accountId === folder.accountId &&
    (parent.id === folder.id || (parent.path && folder.path?.startsWith(parent.path + "/"))) &&
    parent.specialUse?.some(type => types.has(type)));
}

function outgoingClassifier(folders) {
  const sent = new Set(["sent"]);
  const sentFolders = folders.filter(folder => folder.specialUse?.includes("sent"));
  const identities = new Set();
  for (const account of accountCache.values()) {
    for (const identity of account.identities ?? []) {
      const email = identity.email?.trim().toLowerCase();
      if (email) identities.add(email);
    }
  }
  return (message, folder) => folderHasUse(folder, sentFolders, sent) ||
    identities.has(emailFromHeader(message.author));
}

function conversationId(value) {
  return String(value ?? "").trim().replace(/^<(.+)>$/, "$1");
}

function reachableIds(start, neighbours) {
  const visited = new Set(start);
  const queue = [...visited];
  for (let i = 0; i < queue.length; i++) {
    for (const id of neighbours(queue[i])) {
      if (visited.has(id)) continue;
      visited.add(id);
      queue.push(id);
    }
  }
  return visited;
}

async function findRepliedThreads(folders, isOutgoing) {
  const nodes = new Map();
  const ignored = new Set(["drafts", "templates", "outbox", "queue"]);
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, {sent: false, present: false, parents: new Set(), children: new Set()});
    return nodes.get(id);
  }
  async function addPage(batch, folder) {
    if (!batch.length) return;
    const referencesByMessage = await messenger.archiveFiles.getConversationReferences(batch.map(message => message.id));
    if (referencesByMessage.length !== batch.length) throw new Error("Missing message references");
    for (const [index, message] of batch.entries()) {
      const references = referencesByMessage[index];
      if (!Array.isArray(references)) throw new Error("Unavailable message references");
      const id = conversationId(message.headerMessageId);
      const entry = node(id);
      entry.present = true;
      entry.sent ||= isOutgoing(message, folder);
      for (const value of references) {
        const parent = conversationId(value);
        if (!parent || parent === id) continue;
        entry.parents.add(parent);
        node(parent).children.add(id);
      }
    }
  }
  for (const folder of folders) {
    if (!folder.accountId || !folder.path || folder.isRoot || folder.path === "/" ||
        folderHasUse(folder, folders, ignored)) continue;
    let batch = [];
    for await (const message of iterateMessageList(messenger.messages.list(folder.id))) {
      if (message.external || !conversationId(message.headerMessageId)) continue;
      batch.push(message);
      if (batch.length < 200) continue;
      await addPage(batch, folder);
      batch = [];
    }
    await addPage(batch, folder);
  }
  // Message IDs, not subjects, define a conversation. Walk both directions so an
  // incoming original (and branches joined by an unavailable ancestor) survives
  // even when our sent reply is the newest message in the thread.
  const visited = new Set();
  const protectedIds = new Set();
  for (const [sentId, sent] of nodes) {
    if (!sent.sent || visited.has(sentId)) continue;
    const component = reachableIds([sentId], id => {
      const {parents, children} = nodes.get(id);
      return [...parents, ...children];
    });
    let hasIncoming = false;
    for (const id of component) {
      visited.add(id);
      const entry = nodes.get(id);
      if (entry.present && !entry.sent) hasIncoming = true;
    }
    if (hasIncoming) for (const id of component) protectedIds.add(id);
  }
  return protectedIds;
}

function conversationBlockReason(message, folder, settings, isOutgoing, repliedThreads, revision) {
  if (!settings.deleteAllowSent && isOutgoing(message, folder)) return "sentProtected";
  if (settings.deleteAllowRepliedThreads) return null;
  if (!repliedThreads || revision !== conversationRevision) return "threadCheckUnavailable";
  return repliedThreads.has(conversationId(message.headerMessageId)) ? "repliedThreadProtected" : null;
}

function trackConversationChanges(listener) {
  return (...args) => {
    conversationRevision++;
    return listener(...args);
  };
}

async function sweepDeletion(dryRun = false, settingsOverride = null) {
  const sweepReadRevision = readRevision;
  const settings = settingsOverride || await getSettings();
  const result = { checked: 0, eligible: 0, moved: 0, blocked: 0, errors: 0, pending: 0, matchedWithoutLocalHeaders: 0, time: Date.now(), reasons: {} };
  const record = (counter, reason, count = 1) => {
    result[counter] += count;
    result.reasons[reason] = (result.reasons[reason] ?? 0) + count;
  };
  if (!dryRun && !settings.deleteEnabled) return result;
  if (!settings.deleteReadEnabled && !settings.deleteUnreadEnabled) return result;
  const all = await messenger.storage.local.get(null);
  const receiptsByKey = Object.entries(all).filter(([key, r]) => key.startsWith(RECEIPT_PREFIX) && r);
  if (!receiptsByKey.some(([,r]) => due(r, settings, Date.now()))) {
    if (receiptsByKey.length) record("pending", "waitingForAge", receiptsByKey.length);
    return dryRun ? result : await finishDelete(result);
  }
  const folders = await getAllFolders();
  const groups = new Map();
  for (const [key, r] of receiptsByKey) {
    if (!due(r, settings, Date.now())) { record("pending", "waitingForAge"); continue; }
    const folder = folders.find(f => f.accountId === r.accountId && f.path === r.folderPath);
    if (!folder || !eligibleFolder(folder, folders)) { record("blocked", "unavailableOrProtectedFolder"); continue; }
    if (!groups.has(folder.id)) groups.set(folder.id, { folder, receipts: [] });
    groups.get(folder.id).receipts.push([key, r]);
  }
  const isOutgoing = outgoingClassifier(folders);
  const revision = conversationRevision;
  let repliedThreads = null;
  if (groups.size && !settings.deleteAllowRepliedThreads) {
    try { repliedThreads = await findRepliedThreads(folders, isOutgoing); }
    catch (error) { console.error("[EML Saver] Conversation lookup failed:", error); }
  }
  for (const {folder, receipts} of groups.values()) {
    // Только настоящая корзина того же аккаунта, не delete(), которое может
    // удалять без корзины в зависимости от настроек IMAP.
    const trash = folders.filter(f => f.accountId === folder.accountId && f.specialUse?.includes("trash") && !f.isVirtual && !f.isUnified && !f.isTag);
    if (trash.length !== 1 || trash[0].id === folder.id) { record("blocked", "noUniqueTrash", receipts.length); continue; }
    // Avoid Thunderbird's copy-only fallback when the source cannot delete.
    try {
      const sourceCaps = await messenger.folders.getFolderCapabilities(folder.id);
      const trashCaps = await messenger.folders.getFolderCapabilities(trash[0].id);
      if (sourceCaps.canDeleteMessages !== true || trashCaps.canAddMessages !== true) {
        record("blocked", "folderCapabilitiesPreventMove", receipts.length); continue;
      }
    } catch (error) { record("errors", "folderCapabilitiesError", receipts.length); continue; }
    const byHeader = new Map();
    const headers = new Set(receipts.map(([,r]) => r.headerMessageId));
    try {
      for await (const msg of iterateMessageList(messenger.messages.list(folder.id))) {
        if (!headers.has(msg.headerMessageId)) continue;
        if (!byHeader.has(msg.headerMessageId)) byHeader.set(msg.headerMessageId, []);
        byHeader.get(msg.headerMessageId).push(msg);
      }
    } catch (error) { record("errors", "listMessagesError", receipts.length); continue; }
    for (const [key, originalReceipt] of receipts) {
      let r = originalReceipt;
      result.checked++;
      let errorStage = "readMessageError";
      try {
        const candidates = byHeader.get(r.headerMessageId) || [];
        // При неоднозначном совпадении или перемещении письма — не трогаем.
        if (candidates.length !== 1) {
          record("blocked", candidates.length ? "duplicateMessageId" : "messageNotFoundInFolder");
          continue;
        }
        const msg = await messenger.messages.get(candidates[0].id);
        const reason = messageBlockReason(msg, folder, r, settings) ||
          conversationBlockReason(msg, folder, settings, isOutgoing, repliedThreads, revision);
        if (reason) { record("blocked", reason); continue; }
        if (canTrackReads && !dryRun && readRevision === sweepReadRevision) {
          const next = updateReadObservation(r, msg.read, Date.now());
          if (next !== r) {
            await messenger.storage.local.set({[key]: next});
            r = next;
          }
        }
        if (msg.read && readTime(r, Date.now()) === null) { record("pending", "readTimeNotObserved"); continue; }
        if (!due(r, settings, Date.now(), msg.read)) { record("pending", "waitingForReadStatusOrAge"); continue; }
        if (!await verifiedDownload(r)) { record("blocked", "archiveFileMissingOrChanged"); continue; }
        errorStage = "readOrHashRawError";
        const raw = await messenger.messages.getRaw(msg.id, { data_format: "File", decrypt: false });
        if (!raw) { record("blocked", "sourceRawUnavailable"); continue; }
        const sameSize = raw.size === r.size;
        if (!sameSize || await sha256Hex(raw) !== r.hash) {
          if (!await matchesWithLocalHeaders(raw, r)) {
            record("blocked", sameSize ? "sourceRawHashChanged" : "sourceRawSizeChanged");
            continue;
          }
          result.matchedWithoutLocalHeaders++;
        }
        if (dryRun) { result.eligible++; continue; }
        // Повторная проверка непосредственно перед перемещением, включая
        // изменения настроек/прочитанности во время выполнения проверки.
        errorStage = "recheckError";
        const latest = await getSettings();
        if (!latest.deleteEnabled) return await finishDelete(result);
        const current = await messenger.messages.get(msg.id);
        if (messageBlockReason(current, folder, r, latest) || !due(r, latest, Date.now(), current.read) || !await verifiedDownload(r)) {
          record("blocked", "failedFinalRecheck"); continue;
        }
        const finalProtection = conversationBlockReason(current, folder, latest, isOutgoing, repliedThreads, revision);
        if (finalProtection) { record("blocked", finalProtection); continue; }
        if (readRevision !== sweepReadRevision || (current.read && readObservationFailed)) {
          record("pending", "readStatusChangedDuringCheck"); continue;
        }
        result.eligible++;
        errorStage = "moveOrVerifyError";
        await messenger.messages.move([current.id], trash[0].id, { isUserAction: true });
        let remains = false;
        for await (const source of iterateMessageList(messenger.messages.query({ folderId: folder.id, headerMessageId: r.headerMessageId }))) {
          if (source.headerMessageId === r.headerMessageId) remains = true;
        }
        // A resolved move() can be a copy. Keep the receipt on failure or
        // an inconclusive query; retire it only after confirming source removal.
        if (remains) { record("errors", "messageStillInSource"); continue; }
        await messenger.storage.local.remove(key);
        result.moved++;
      } catch (error) { record("errors", errorStage); console.error("[EML Saver] Cleanup check:", error); }
    }
  }
  return dryRun ? result : await finishDelete(result);
}
async function finishDelete(result) {
  await messenger.storage.local.set({ [DELETE_STATUS]: result });
  await reportStatus("delete-done", { result });
  return result;
}
// A single alarm; arrival bursts are coalesced, never more than one automatic sweep per minute.
const MIN_SWEEP_MS = 60000;
let lastSweepStart = 0;
let schedulerQueue = Promise.resolve();
function checkIntervalMinutes(settings) {
  if (settings.deleteCheckMode === "manual") return settings.deleteCheckMinutes;
  const delay = Math.min(delayFor(settings, true), delayFor(settings, false));
  return Number.isFinite(delay) ? Math.min(60, Math.max(1, delay / MIN_SWEEP_MS)) : 5;
}
const startupDiagnostic = (async () => {
  const token = await messenger.archiveFiles.getDiagnosticRequest();
  if (!token) return;
  let report;
  try {
    const preparation = token.endsWith("-prepare") ? await enqueueOperation(() => saveAllCurrentMessages(true)) : null;
    report = await buildDiagnosticReport(messenger);
    if (preparation) report.preparation = preparation;
    try {
      report.deletionPreview = await sweepDeletion(true);
    } catch (error) {
      report.deletionPreview = { diagnosticFailed: true };
      console.error("[EML Saver] Не удалось проверить кандидатов на перемещение", error);
    }
  } catch (error) {
    console.error("[EML Saver] Диагностика завершилась ошибкой", error);
    report = {diagnosticFailed: true, addon: messenger.runtime.getManifest().version};
  }
  await messenger.archiveFiles.writeDiagnosticReport(token, JSON.stringify(report, null, 2));
})().catch(error => console.error("[EML Saver] Не удалось записать отчёт", error));

function planSweep(urgent = false) {
  const task = schedulerQueue.then(async () => {
    await startupDiagnostic;
    const settings = await getSettings();
    const old = await messenger.alarms.get(DELETE_ALARM);
    if (!settings.deleteEnabled || (!settings.deleteReadEnabled && !settings.deleteUnreadEnabled)) {
      if (old) await messenger.alarms.clear(DELETE_ALARM);
      return;
    }
    if (sweepQueued) return;
    const now = Date.now();
    const interval = checkIntervalMinutes(settings) * MIN_SWEEP_MS;
    const target = Math.max(now + 100, lastSweepStart + (urgent ? MIN_SWEEP_MS : interval));
    // Do not push an already scheduled earlier check into the future on every new message.
    if (old && !old.periodInMinutes && old.scheduledTime <= target + 250) return;
    if (old) await messenger.alarms.clear(DELETE_ALARM);
    await messenger.alarms.create(DELETE_ALARM, {when: target});
  });
  schedulerQueue = task.catch(console.error);
  return task;
}
// Recover missed read mail without rescanning old archives or moving anything.
const RECEIPT_RECOVERY_STATUS = "lastReceiptRecoveryStatus";
const RECEIPT_RECOVERY_ALARM = "eml-saver-export-recovery";
let recoveryQueued = false;
let recoveryPlan = Promise.resolve();
const RECOVERY_RETRY_MS = 6 * UNIT_MS.hours;
const recoveryFailedUntil = new Map();

async function recoverMissingInboxReceipts(settings, now = Date.now()) {
  if (!settings.autoSaveNew) return null;
  const counters = { total: 0, saved: 0, skipped: 0, errors: 0, attachmentsSaved: 0, attachmentErrors: 0,
    verifiedExisting: 0, verifiedNew: 0 };
  const folders = await getAllFolders();
  const inboxes = folders.filter(f => f.specialUse?.includes("inbox") && eligibleFolder(f, folders));
  if (!inboxes.length) return null;
  const receipts = new Map();
  for (const [k,r] of Object.entries(await messenger.storage.local.get(null))) {
    if (k.startsWith(RECEIPT_PREFIX) && r) indexReceipt(receipts,r);
  }
  for (const [key, until] of recoveryFailedUntil) {
    if (until <= now) recoveryFailedUntil.delete(key);
  }
  const state = await loadState();
  let page;
  try {
    page = await messenger.messages.query({folderId: inboxes.map(f => f.id)});
    const byId = new Map(inboxes.map(f => [f.id,f]));
    pages: while (page) {
      for (const message of page.messages ?? []) {
        if (counters.total >= 16) break pages;
        const folder = byId.get(message.folder?.id);
        if (!folder || message.external || message.headersOnly || !message.headerMessageId) continue;
        const location = receiptLocation(folder.accountId, folder.path, message.headerMessageId);
        if (receipts.has(location) || recoveryFailedUntil.has(location)) continue;
        const latest = await getSettings();
        if (!latest.autoSaveNew) break pages;
        counters.total++;
        const before = counters.verifiedNew;
        try {
          // Bypass a hash-only hit. It does not show where a verified file lives.
          await saveRawMessage({...message, folder}, folder, state, latest, counters, null, receipts, true);
          if (counters.verifiedNew === before) recoveryFailedUntil.set(location, now + RECOVERY_RETRY_MS);
        } catch (error) {
          counters.errors++;
          recoveryFailedUntil.set(location, now + RECOVERY_RETRY_MS);
          console.error("[EML Saver] Inbox export retry failed:", error);
        }
      }
      if (!page.id) { page = null; break; }
      page = await messenger.messages.continueList(page.id);
    }
  } catch (error) {
    counters.errors++;
    console.error("[EML Saver] Inbox export retry scan failed:", error);
  } finally {
    if (page?.id && messenger.messages.abortList) {
      try { await messenger.messages.abortList(page.id); } catch (_) {}
    }
  }
  if (counters.total) await saveState(state);
  const result = { time:Date.now(), attempted:counters.total, verified:counters.verifiedNew,
    unresolved:counters.total-counters.verifiedNew, errors:counters.errors+counters.attachmentErrors };
  if (result.attempted || result.errors) {
    await messenger.storage.local.set({[RECEIPT_RECOVERY_STATUS]:result});
    await reportStatus("receipt-recovery-done",{result});
  }
  return result;
}

function planReceiptRecovery() {
  const task = recoveryPlan.then(async () => {
    const settings = await getSettings();
    const old = await messenger.alarms.get(RECEIPT_RECOVERY_ALARM);
    if (!settings.autoSaveNew) {
      if (old) await messenger.alarms.clear(RECEIPT_RECOVERY_ALARM);
    } else if (!old) {
      await messenger.alarms.create(RECEIPT_RECOVERY_ALARM, {delayInMinutes: 1, periodInMinutes: 60});
    }
  });
  recoveryPlan = task.catch(error => console.error("[EML Saver] Inbox recovery scheduler:", error));
  return task;
}

function scheduleReceiptRecovery() {
  if (recoveryQueued) return;
  recoveryQueued = true;
  return startupDiagnostic.then(() => enqueueOperation(async () => recoverMissingInboxReceipts(await getSettings())))
    .catch(error => console.error("[EML Saver] Inbox recovery:", error))
    .finally(() => { recoveryQueued = false; });
}

function scheduleSweep() {
  if (sweepQueued) return;
  sweepQueued = true;
  return startupDiagnostic.then(() => enqueueOperation(async () => {
    if (Date.now() - lastSweepStart < MIN_SWEEP_MS) return;
    const settings = await getSettings();
    if (!settings.deleteEnabled || (!settings.deleteReadEnabled && !settings.deleteUnreadEnabled)) return;
    lastSweepStart = Date.now();
    return sweepDeletion(false);
  })).catch(error => console.error("[EML Saver] Automatic cleanup:", error)).finally(() => {
    sweepQueued = false;
    return planSweep();
  });
}
messenger.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === DELETE_ALARM) return scheduleSweep();
  if (alarm.name === RECEIPT_RECOVERY_ALARM) return scheduleReceiptRecovery();
});
messenger.runtime.onStartup.addListener(() => Promise.all([planSweep(true),planReceiptRecovery()]));
planSweep(true).catch(console.error);
planReceiptRecovery().catch(console.error);

messenger.messages.onNewMailReceived.addListener(trackConversationChanges((folder, messages) => enqueueOperation(async () => {
  const settings = await getSettings();
  if (!settings.autoSaveNew) return;
  const state = await loadState();
  const counters = { total: 0, saved: 0, skipped: 0, errors: 0, attachmentsSaved: 0, attachmentErrors: 0 };
  const eventDate = new Date();
  for await (const message of iterateMessageList(messages)) {
    counters.total++;
    const result = await saveRawMessage(message, folder, state, settings, counters, eventDate);
    if (result.saved || result.error) await saveState(state);
    await reportStatus("new-mail", {
      path: result.path || null,
      skipped: Boolean(result.skipped),
      error: Boolean(result.error),
      attachmentsSaved: result.attachmentsSaved || 0,
      attachmentErrors: result.attachmentErrors || 0
    });
  }
  await saveState(state);
}).finally(() => planSweep(true).catch(console.error))), true);

if (messenger.compose?.onAfterSend) {
  messenger.compose.onAfterSend.addListener(trackConversationChanges((tab, sendInfo) => enqueueOperation(async () => {
    const settings = await getSettings();
    if (!settings.autoSaveSent || sendInfo?.mode !== "sendNow" || sendInfo?.error) return;
    const state = await loadState();
    const counters = { total: 0, saved: 0, skipped: 0, errors: 0, attachmentsSaved: 0, attachmentErrors: 0 };
    const eventDate = new Date();
    for (const message of sendInfo?.messages || []) {
      const folder = message?.folder || null;
      counters.total++;
      const result = await saveRawMessage(message, folder, state, settings, counters, eventDate);
      if (result.saved || result.error) await saveState(state);
      await reportStatus("new-mail", {
        path: result.path || null,
        skipped: Boolean(result.skipped),
        error: Boolean(result.error),
        outgoing: true
      });
    }
    await saveState(state);
  }).finally(() => planSweep(true).catch(console.error))));
}

messenger.runtime.onMessage.addListener(async request => {
  if (!request?.type) return undefined;
  if (request.type === "get-settings") return { settings: await getSettings() };
  if (request.type === "save-settings") {
    const settings = await saveSettings(request.settings);
    if (Object.keys(request.settings || {}).some(key => key.startsWith("delete"))) await planSweep(true);
    if (Object.hasOwn(request.settings || {}, "autoSaveNew")) await planReceiptRecovery();
    return { settings };
  }
  if (request.type === "preview-delete") {
    const settings = normalizeSettings({ ...(await getSettings()), ...request.settings });
    return await enqueueOperation(() => sweepDeletion(true, settings));
  }
  if (request.type === "receipt-recovery-status") return (await messenger.storage.local.get({[RECEIPT_RECOVERY_STATUS]:null}))[RECEIPT_RECOVERY_STATUS];
  if (request.type === "delete-status") return (await messenger.storage.local.get({ [DELETE_STATUS]: null }))[DELETE_STATUS];
  if (request.type === "save-all-current" || request.type === "prepare-delete") {
    if (bulkRunning) return { ok: false, error: "Operation already running." };
    if (request.type === "prepare-delete" && (await getSettings()).deleteEnabled) return { ok: false, error: "Disable automatic deletion first." };
    bulkRunning = true;
    try {
      const result = await enqueueOperation(() => saveAllCurrentMessages(request.type === "prepare-delete"));
      return { ok: true, result };
    } finally {
      bulkRunning = false;
      await planSweep(true).catch(console.error);
    }
  }
  if (request.type === "clear-state") {
    await enqueueOperation(async () => {
      const all = await messenger.storage.local.get(null);
      await messenger.storage.local.remove(Object.keys(all).filter(k => k.startsWith(RECEIPT_PREFIX)));
      await messenger.storage.local.set({ [STATE_KEY]: [] });
    });
    return { ok: true };
  }
  return undefined;
});

messenger.action.onClicked.addListener(() => messenger.runtime.openOptionsPage());

(async () => {
  try {
    await getAllFolders();
    console.log(`[EML Saver] ${messenger.runtime.getManifest().version} loaded.`);
  } catch (error) {
    console.error("[EML Saver] Initial scan failed:", error);
  }
})();
