(async () => {
  try {
    const {settings} = await messenger.runtime.sendMessage({type:"get-settings"});
    let locale = "";
    try { locale = await messenger.archiveFiles.getSystemLocale(); } catch (_) {}
    if (!locale) locale = messenger.i18n.getUILanguage() || navigator.language || "en";
    const lang = ["en","ru"].includes(settings.language) ? settings.language : /^ru(?:[-_]|$)/i.test(locale) ? "ru" : "en";
    location.replace("options-" + lang + ".html");
  } catch (e) { document.body.textContent = "Unable to load settings: " + e; }
})();