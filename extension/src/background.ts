import { AuthError, createBroker } from "./auth";
import { isCommand } from "./messages";

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});

let broker: ReturnType<typeof createBroker> | undefined;
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (
    sender.id !== chrome.runtime.id ||
    sender.url !== chrome.runtime.getURL("sidepanel.html") ||
    !isCommand(message)
  )
    return false;
  broker ??= createBroker(__FELIX__.auth, __FELIX__.key);
  broker(message).then(
    (value) => reply({ ok: true, value }),
    (error) =>
      reply({
        ok: false,
        // Only the broker's own messages are shown; SDK and network errors
        // stay generic.
        error:
          error instanceof AuthError
            ? error.message
            : "Felix sign-in is unavailable. Please try again.",
      }),
  );
  return true;
});
