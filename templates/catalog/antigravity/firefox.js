// Firefox dans un conteneur StackDroid (proot, sans root) : pas de bac à sable, un seul processus de
// contenu, rendu logiciel. Sans ces réglages, les onglets plantent (« Gah. Your tab just crashed »),
// par exemple sur la page de connexion Google.
pref("security.sandbox.content.level", 0);
pref("security.sandbox.socket.process.level", 0);
pref("media.cubeb.sandbox", false);
pref("network.process.enabled", false);
pref("fission.autostart", false);
pref("dom.ipc.processCount", 1);
pref("dom.ipc.processCount.webIsolated", 1);
pref("dom.ipc.processPrelaunch.enabled", false);
pref("layers.acceleration.disabled", true);
pref("gfx.webrender.software", true);
pref("media.hardware-video-decoding.enabled", false);
pref("browser.tabs.crashReporting.sendReport", false);
pref("browser.shell.checkDefaultBrowser", false);
pref("browser.aboutwelcome.enabled", false);
pref("datareporting.policy.dataSubmissionEnabled", false);
pref("toolkit.telemetry.reportingpolicy.firstRun", false);
