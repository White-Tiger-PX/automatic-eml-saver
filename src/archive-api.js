/* Local filesystem only. No network access. */
var { Downloads } = ChromeUtils.importESModule("resource://gre/modules/Downloads.sys.mjs");
const LOCAL_MAIL_HEADERS = new Set(["x-mozilla-status", "x-mozilla-status2", "x-mozilla-keys"]);
const MAX_COMPARISON_BYTES = 64 * 1024 * 1024;

function messageParts(bytes) {
  const lines = [];
  let offset = 0;
  let previousHeader = false;
  let skipHeader = false;
  while (offset < Math.min(bytes.length, 1024 * 1024)) {
    const newline = bytes.indexOf(10, offset);
    if (newline < 0 || newline >= 1024 * 1024) return null;
    const line = bytes.subarray(offset, bytes[newline - 1] === 13 ? newline - 1 : newline);
    const firstLine = offset === 0;
    offset = newline + 1;
    if (!line.length) return lines.length ? { lines, body: bytes.subarray(offset) } : null;
    if (firstLine && line.length <= 80 &&
        /^From - (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(String.fromCharCode(...line))) continue;
    if (line[0] === 32 || line[0] === 9) {
      if (!previousHeader) return null;
    } else {
      const colon = line.indexOf(58);
      if (colon < 1 || colon > 128) return null;
      const field = String.fromCharCode(...line.subarray(0, colon));
      if (!/^[!-9;-~]+$/.test(field)) return null;
      previousHeader = true;
      skipHeader = LOCAL_MAIL_HEADERS.has(field.toLowerCase());
    }
    if (!skipHeader) lines.push(line);
  }
  return null;
}

function equalBytes(first, second) {
  return first.length === second.length && first.every((byte, index) => byte === second[index]);
}

function sameMessageContent(archived, current) {
  const oldMessage = messageParts(archived);
  const currentMessage = messageParts(current);
  return !!oldMessage && !!currentMessage && oldMessage.lines.length === currentMessage.lines.length &&
    oldMessage.lines.every((line, index) => equalBytes(line, currentMessage.lines[index])) &&
    equalBytes(oldMessage.body, currentMessage.body);
}

function localFile(path) {
  const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  file.initWithPath(path);
  return file;
}
function directory(path) {
  const file = localFile(path);
  if (!file.exists() || !file.isDirectory()) throw new Error("Archive folder unavailable: " + path);
  return file;
}
function digestFile(file) {
  const stream = Cc["@mozilla.org/network/file-input-stream;1"].createInstance(Ci.nsIFileInputStream);
  stream.init(file, 0x01, 0, 0);
  try {
    const hash = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
    hash.init(Ci.nsICryptoHash.SHA256);
    hash.updateFromStream(stream, 0xffffffff);
    return Array.from(hash.finish(false), c => c.charCodeAt(0).toString(16).padStart(2,"0")).join("");
  } finally { stream.close(); }
}
function diagnosticFile(name) {
  const file = Services.dirsvc.get("ProfD", Ci.nsIFile).clone();
  file.append(name);
  return file;
}
async function diagnosticRequest() {
  const file = diagnosticFile("automatic-eml-saver-diagnostic-request");
  if (!file.exists() || !file.isFile() || ![32, 40].includes(file.fileSize)) return "";
  const token = await IOUtils.readUTF8(file.path);
  return /^[0-9a-f]{32}(?:-prepare)?$/.test(token) ? token : "";
}
var archiveFiles = class extends ExtensionCommon.ExtensionAPI {
  getAPI(context) {
    return { archiveFiles: {
      async getConversationReferences(messageIds) {
        return messageIds.map(messageId => {
          try {
            const header = context.extension.messageManager.get(messageId);
            const count = header?.numReferences;
            if (!Number.isInteger(count) || count < 0) return null;
            return Array.from({ length: count }, (_, index) => header.getStringReference(index));
          } catch (_) {
            return null;
          }
        });
      },
      async getSystemLocale() {
        try { return Cc["@mozilla.org/intl/ospreferences;1"].getService(Ci.mozIOSPreferences).systemLocale; }
        catch (_) { return Services.locale.appLocaleAsBCP47; }
      },
      async getDownloadFolder() { return await Downloads.getPreferredDownloadsDirectory(); },
      async chooseFolder(initial, standard, language = "en") {
        const win = Services.wm.getMostRecentWindow("mail:3pane");
        if (!win) throw new Error("Open the main Thunderbird window.");
        const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
        picker.init(win.browsingContext, language === "ru" ? (standard ? "Стандартная папка загрузок Thunderbird" : "Папка архива EML") : (standard ? "Thunderbird download folder" : "EML archive folder"), Ci.nsIFilePicker.modeGetFolder);
        try { picker.displayDirectory = directory(initial || await Downloads.getPreferredDownloadsDirectory()); } catch (_) {}
        const result = await new Promise(resolve => picker.open(resolve));
        if (result !== Ci.nsIFilePicker.returnOK || !picker.file) return "";
        const selected = directory(picker.file.path);
        if (standard) {
          for (const pref of ["browser.download.dir", "browser.download.folderList"]) {
            if (Services.prefs.prefIsLocked(pref)) throw new Error("Download preferences are locked by Thunderbird policy.");
          }
          Services.prefs.setComplexValue("browser.download.dir", Ci.nsIFile, selected);
          Services.prefs.setIntPref("browser.download.folderList", 2);
        }
        return selected.path;
      },
      async writeFile(root, relative, base64) {
        const dir = directory(root);
        const parts = relative.split("/");
        if (!parts.length || parts.some(x => !x || x === "." || x === ".." || /[<>:"\\|?*\x00-\x1f]/.test(x) || /[ .]$/.test(x))) throw new Error("Invalid relative path.");
        const leaf = parts.pop();
        for (const part of parts) {
          dir.append(part);
          if (!dir.exists()) await IOUtils.makeDirectory(dir.path, {ignoreExisting:true});
          if (!dir.isDirectory()) throw new Error("Path is not a directory: " + dir.path);
        }
        const tmp = dir.clone(); tmp.append(".eml-saver-part"); tmp.createUnique(Ci.nsIFile.NORMAL_FILE_TYPE, 0o600);
        try {
          const bytes = Uint8Array.fromBase64(base64);
          await IOUtils.write(tmp.path, bytes, {flush:true});
          const dot = leaf.lastIndexOf(".");
          const stem = dot > 0 ? leaf.slice(0,dot) : leaf;
          const ext = dot > 0 ? leaf.slice(dot) : "";
          for (let i=0;i<100000;i++) {
            const dest = dir.clone(); dest.append(i ? `${stem} (${i})${ext}` : leaf);
            if (dest.exists()) continue;
            try { await IOUtils.move(tmp.path,dest.path,{noOverwrite:true}); }
            catch (e) { if (dest.exists() && tmp.exists()) continue; throw e; }
            if (dest.fileSize !== bytes.length) throw new Error("Saved file size mismatch.");
            return dest.path;
          }
          throw new Error("Too many files with the same name.");
        } finally { if (tmp.exists()) await IOUtils.remove(tmp.path).catch(()=>{}); }
      },
      async getDiagnosticRequest() {
        const token = await diagnosticRequest();
        return token && !diagnosticFile(`automatic-eml-saver-diagnostic-${token}.json`).exists() ? token : "";
      },
      async writeDiagnosticReport(token, json) {
        if (!/^[0-9a-f]{32}(?:-prepare)?$/.test(token) || token !== await diagnosticRequest()) {
          throw new Error("Diagnostic request no longer matches.");
        }
        const path = diagnosticFile(`automatic-eml-saver-diagnostic-${token}.json`).path;
        await IOUtils.writeUTF8(path, json, { tmpPath: path + ".tmp", flush: true });
      },
      async verifyFile(path,size,hash) {
        try { const file=localFile(path); return file.exists() && file.isFile() && file.fileSize===size && digestFile(file)===hash; }
        catch (_) { return false; }
      },
      async matchesArchivedMessage(path, size, expectedHash, base64) {
        try {
          if (size <= 0 || size > MAX_COMPARISON_BYTES || !/^[0-9a-f]{64}$/.test(expectedHash)) return false;
          const current = Uint8Array.fromBase64(base64);
          if (current.length > MAX_COMPARISON_BYTES) return false;
          const file = localFile(path);
          if (!file.exists() || !file.isFile() || file.fileSize !== size) return false;
          const archived = await IOUtils.read(path, { maxBytes: size + 1 });
          if (archived.length !== size) return false;
          const hash = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
          hash.init(Ci.nsICryptoHash.SHA256);
          hash.update(archived, archived.length);
          const actual = Array.from(hash.finish(false), c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
          return actual === expectedHash && sameMessageContent(archived, current);
        } catch (_) { return false; }
      }
    }};
  }
};
