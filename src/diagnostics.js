async function buildDiagnosticReport(api) {
  const manifest = api.runtime.getManifest();
  const {version: thunderbird} = await api.runtime.getBrowserInfo();
  const report = {thunderbird, addon: manifest.version};
  const storage = await api.storage.local.get(null);
  const policy = {
    autoSaveNew: true,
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
  for (const key of Object.keys(policy)) {
    if (typeof storage.settings?.[key] === typeof policy[key]) policy[key] = storage.settings[key];
  }
  report.policy = policy;
  report.archiveMode = storage.settings?.destinationMode === "custom" ? "custom" : "standard";
  report.saveSeparateAttachments = storage.settings?.saveAttachments === true;
  report.savedHashes = Array.isArray(storage.processedMessageHashes) ? storage.processedMessageHashes.length : 0;
  const last = storage.lastDeleteStatus;
  report.lastAutomaticCheck = last && Object.fromEntries(
    ["time", "checked", "eligible", "moved", "pending", "blocked", "errors"]
      .filter(key => Number.isFinite(last[key])).map(key => [key, last[key]])
  ) || null;
  const receipts = Object.entries(storage)
    .filter(([key, receipt]) => key.startsWith("exportReceipt:") && receipt)
    .map(([, receipt]) => receipt);
  report.receipts = receipts.length;

  const units = {minutes: 60000, hours: 3600000, days: 86400000, weeks: 604800000,
    months: 2592000000, years: 31536000000};
  const protectedTypes = new Set(["trash", "drafts", "templates", "outbox", "queue"]);
  const now = Date.now();
  let remainingFileChecks = 150;
  const accountList = await api.accounts.list(true);
  const folderEntries = [];
  const collect = (folder, account, protectedParent = false) => {
    const specialUse = folder.specialUse ?? [];
    const protectedFolder = protectedParent || specialUse.some(type => protectedTypes.has(type));
    if (!folder.isRoot && folder.path && folder.path !== "/" && !folder.isVirtual && !folder.isUnified && !folder.isTag) {
      folderEntries.push({folder, account, protectedFolder, specialUse, number: folderEntries.length + 1});
    }
    for (const child of folder.subFolders ?? []) collect(child, account, protectedFolder);
  };
  accountList.forEach(({rootFolder}, index) => {
    if (rootFolder) collect(rootFolder, index + 1);
  });
  report.folders = [];
  const folderKey = (account, path) => JSON.stringify([account, path]);
  const folderKeys = new Set(folderEntries.map(({folder}) => folderKey(folder.accountId, folder.path)));
  const receiptsByFolder = new Map();
  for (const receipt of receipts) {
    const key = folderKey(receipt.accountId, receipt.folderPath);
    if (!receiptsByFolder.has(key)) receiptsByFolder.set(key, []);
    receiptsByFolder.get(key).push(receipt);
  }
  report.receiptsForMissingFolders = receipts.filter(r => !folderKeys.has(folderKey(r.accountId, r.folderPath))).length;
  const visibleInboxes = folderEntries.filter(entry => entry.specialUse.includes("inbox"));
  const otherFolders = folderEntries.filter(entry => !entry.specialUse.includes("inbox"));

  for (const {folder, account, protectedFolder, specialUse, number} of [...visibleInboxes, ...otherFolders]) {
    const folderReceipts = receiptsByFolder.get(folderKey(folder.accountId, folder.path)) ?? [];
    const receiptsByHeader = new Map();
    for (const receipt of folderReceipts) {
      if (!receiptsByHeader.has(receipt.headerMessageId)) receiptsByHeader.set(receipt.headerMessageId, []);
      receiptsByHeader.get(receipt.headerMessageId).push(receipt);
    }
    const item = {account, folder: number, specialUse, protectedFolder, receipts: folderReceipts.length,
      messages: 0, read: 0, unread: 0, readOutcomes: {}};
    const readOutcomes = item.readOutcomes;
    const increment = reason => { readOutcomes[reason] = (readOutcomes[reason] ?? 0) + 1; };
    try {
      let page = await api.messages.list(folder.id);
      while (page) {
        for (const msg of page.messages ?? []) {
          item.messages++;
          if (msg.read === false) item.unread++;
          if (msg.read !== true) continue;
          item.read++;
          const matching = receiptsByHeader.get(msg.headerMessageId) ?? [];
          if (protectedFolder) increment("protectedFolder");
          else if (!Array.isArray(folder.specialUse)) increment("missingFolderType");
          else if (!msg.headerMessageId || msg.headersOnly || msg.external) increment("messageNotExportable");
          else if (!matching.length) increment("noReceiptInThisFolder");
          else if (!policy.deleteReadEnabled) increment("readRuleDisabled");
          else if (policy.deleteProtectFlagged && msg.flagged !== false) increment("starredOrUnknownFlag");
          else if (matching.length !== 1) increment("multipleReceiptsForMessageId");
          else {
            const [receipt] = matching;
            const start = msg.read ? receipt.readObservedAt : (policy.deleteAgeBasis === "message" ? receipt.messageAt : receipt.savedAt);
            if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(receipt.savedAt) || now < receipt.savedAt) {
              increment("invalidDate");
            } else if (now - start < policy.deleteReadValue * (units[policy.deleteReadUnit] ?? units.days)) {
              increment("waiting");
            } else if (remainingFileChecks <= 0) {
              increment("fileCheckLimitReached");
            } else {
              remainingFileChecks--;
              try {
                const ok = receipt.path && Number.isSafeInteger(receipt.size) && receipt.size > 0 &&
                  /^[0-9a-f]{64}$/.test(receipt.hash) && await api.archiveFiles.verifyFile(receipt.path, receipt.size, receipt.hash);
                increment(ok === true ? "receiptFileVerified" : "receiptFileMissingOrChanged");
              } catch (_) {
                increment("fileCheckError");
              }
            }
          }
        }
        page = page.id ? await api.messages.continueList(page.id) : null;
      }
    } catch (_) {
      item.listError = true;
    }
    if (item.messages || item.receipts || item.listError || specialUse.includes("inbox")) {
      if (folderReceipts.length && !protectedFolder) {
        const trash = folderEntries.filter(entry => entry.account === account && entry.specialUse.includes("trash"));
        item.trashFolders = trash.length;
        if (trash.length === 1) {
          try {
            const source = await api.folders.getFolderCapabilities(folder.id);
            const target = await api.folders.getFolderCapabilities(trash[0].folder.id);
            item.sourceAllowsRemoval = source.canDeleteMessages === true;
            item.trashAllowsAdding = target.canAddMessages === true;
          } catch (_) {
            item.capabilitiesError = true;
          }
        }
      }
      report.folders.push(item);
    }
  }
  return report;
}
