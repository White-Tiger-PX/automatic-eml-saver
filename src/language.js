// System locale first, then Thunderbird UI locale, then English.
async function resolveLanguage(choice) {
  if (choice === "en" || choice === "ru") return choice;
  let locale = "";
  try { locale = await messenger.archiveFiles.getSystemLocale(); } catch (_) {}
  if (!locale) locale = messenger.i18n.getUILanguage() || navigator.language || "en";
  return /^ru(?:[-_]|$)/i.test(locale) ? "ru" : "en";
}
