// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

// Retained streaming chat columns intentionally remain mounted while hidden.
// They must not become a second strict target for chat-owned UI selectors.
// Centralizing this visibility adaptation keeps every module exercising the
// same user-visible controls instead of papering over one selector at a time.
const chatOwnedSelectorRe = new RegExp(
  [
    String.raw`^\.(?:approval|attention-group|attach(?:-|\b)|banner\b|branch-btn|chat-head|chat-row|chat-top-controls|ckpt|cmd-chip|composer(?:-|\b)|cook(?:-|\b)|ctx-|dir-badge|dl-menu|edit-banner|effort-|followup|group-name|head-action|helper-|hi-btn|history-pill|hr-card|hydra-|imode-toggle|info-pop|jump-|limit-wait|link-pop|md-|minimap|model-picker-btn|model-select|more-controls|msg(?:-|\b)|notice-row|plan-block|qchoice|qother|queue-btn|quote-chip|reasoning-block|suggest-|tc-file-row|thread-changes|timebar|timeline\b|todo-|tool-row|tool-state|turn-steps|unread-count|work-)`,
    String.raw`^textarea\b`,
    String.raw`^button\.primary\b`,
  ].join("|"),
  "i",
);

export function visibleChatSelector(selector) {
  if (typeof selector !== "string" || selector.includes(":visible")) return selector;
  if (selector.includes(",")) {
    return selector
      .split(",")
      .map((part) => visibleChatSelector(part.trim()))
      .join(", ");
  }
  return chatOwnedSelectorRe.test(selector.trim()) ? `${selector}:visible` : selector;
}

function wrapChatLocator(locator) {
  return new Proxy(locator, {
    get(target, prop, receiver) {
      if (prop === "locator") {
        return (selector, options) =>
          wrapChatLocator(target.locator(visibleChatSelector(selector), options));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function wrapChatPage(page) {
  return new Proxy(page, {
    get(target, prop, receiver) {
      if (prop === "locator") {
        return (selector, options) =>
          wrapChatLocator(target.locator(visibleChatSelector(selector), options));
      }
      if (prop === "waitForSelector") {
        return (selector, options) => {
          // Playwright's default wait state is visible; only there is the
          // visibility adaptation semantics-preserving. Attached/detached/
          // hidden waits must keep their exact state instead of becoming a
          // visible wait by accident.
          const adapted =
            options?.state === undefined || options?.state === "visible"
              ? visibleChatSelector(selector)
              : selector;
          return target.waitForSelector(adapted, options);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function wrapChatElectronApp(app) {
  return new Proxy(app, {
    get(target, prop, receiver) {
      if (prop === "firstWindow") {
        return async () => wrapChatPage(await target.firstWindow());
      }
      if (prop === "windows") {
        return () => target.windows().map((page) => wrapChatPage(page));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
