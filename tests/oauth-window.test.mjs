import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

// Exercise the script injected into the server webview, not a separate copy.
const rust = readFileSync(
  new URL("../src-tauri/src/lib.rs", import.meta.url),
  "utf8",
);
const script = rust.match(
  /const EXTERNAL_LINK_JS: &str = r#"([\s\S]*?)"#;/,
)?.[1];
assert.ok(script);

const popupRedirect = "https://origin.example/servers/callback?mode=popup";

function harness({
  storageUnavailable = false,
  native = false,
  url = "https://origin.example/chat/remote/room",
  invokeImpl = async () => false,
} = {}) {
  const records = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  const navigations = [];
  const opened = [];
  const invocations = [];
  let timerId = 0;
  let now = 1_000_000;
  const currentUrl = new URL(url);
  const location = {
    get href() {
      return currentUrl.href;
    },
    set href(url) {
      navigations.push(url);
    },
    get origin() {
      return currentUrl.origin;
    },
    get hostname() {
      return currentUrl.hostname;
    },
    replace: (url) => navigations.push(url),
  };
  const window = {
    location,
    open: (...args) => {
      opened.push(args);
      return null;
    },
    setInterval: (callback) => {
      intervals.set(++timerId, callback);
      return timerId;
    },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: (callback) => {
      timeouts.set(++timerId, callback);
      return timerId;
    },
    clearTimeout: (id) => timeouts.delete(id),
    localStorage: {
      getItem: (key) => {
        if (storageUnavailable) throw new Error("Storage unavailable");
        return records.get(key) ?? null;
      },
      removeItem: (key) => records.delete(key),
    },
  };
  if (native) {
    window.__TAURI_INTERNALS__ = {
      invoke: async (command, args) => {
        invocations.push({ command, args });
        return invokeImpl(command, args);
      },
    };
  }
  runInNewContext(script, {
    window,
    document: { addEventListener() {} },
    URL,
    Date: { now: () => now },
  });
  return {
    window,
    records,
    intervals,
    timeouts,
    navigations,
    opened,
    invocations,
    poll: () => [...intervals.values()].forEach((callback) => callback()),
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
  };
}

const launch = "https://origin.example/servers/authorize#launch-id";
const launchKey = "chatto:oauth-launch:launch-id";

function authorizationUrl() {
  const url = new URL("https://remote.example/oauth/authorize");
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: "https://origin.example/oauth/frontend-client-metadata.json",
    redirect_uri: "https://origin.example/servers/callback?mode=popup",
    state: "csrf-state",
    code_challenge: "pkce-challenge",
    code_challenge_method: "S256",
  }).toString();
  return url.href;
}

test("launch-page sign-in returns a window and follows its storage record in the main webview", () => {
  const h = harness();
  const popup = h.window.open(launch, "chatto-oauth-state", "popup,width=560");
  assert.ok(popup, "sign-in must not fail as a blocked popup");
  popup.opener = null;
  h.poll();
  assert.deepEqual(h.navigations, []);
  assert.deepEqual(h.opened, []);

  h.records.set(
    launchKey,
    JSON.stringify({ url: authorizationUrl(), createdAt: h.now() }),
  );
  h.poll();
  assert.equal(h.navigations.length, 1);
  const target = new URL(h.navigations[0]);
  assert.equal(target.origin, "https://remote.example");
  assert.equal(target.searchParams.get("redirect_uri"), popupRedirect);
  assert.equal(target.searchParams.get("state"), "csrf-state");
  assert.equal(target.searchParams.get("code_challenge"), "pkce-challenge");
  assert.equal(
    target.searchParams.get("client_id"),
    "https://origin.example/oauth/frontend-client-metadata.json",
  );
  assert.equal(h.records.has(launchKey), false);
  assert.equal(h.intervals.size, 0);
});

test("storage fallback supports location.replace without changing unrelated query values", () => {
  const h = harness({ storageUnavailable: true });
  const popup = h.window.open(launch, "chatto-oauth-state", "popup");
  assert.ok(popup);
  const target = new URL(authorizationUrl());
  target.searchParams.set("other", "literal?mode=popup");
  popup.location.replace(target.href);
  const navigated = new URL(h.navigations[0]);
  assert.equal(navigated.searchParams.get("other"), "literal?mode=popup");
  assert.equal(navigated.searchParams.get("redirect_uri"), popupRedirect);
  assert.equal(h.intervals.size, 0);
});

test("about:blank flows support assignment to location.href", () => {
  const h = harness();
  const popup = h.window.open("about:blank", "chatto-oauth-state", "popup");
  assert.ok(popup);
  popup.location.href = authorizationUrl();
  assert.equal(
    new URL(h.navigations[0]).searchParams.get("redirect_uri"),
    popupRedirect,
  );
});

test("close cancels a pending launch and removes its record", () => {
  const h = harness();
  const popup = h.window.open(launch, "chatto-oauth-state", "popup");
  assert.ok(popup);
  h.records.set(
    launchKey,
    JSON.stringify({ url: authorizationUrl(), createdAt: h.now() }),
  );
  popup.close();
  h.poll();
  assert.equal(popup.closed, true);
  assert.equal(h.intervals.size, 0);
  assert.equal(h.records.has(launchKey), false);
  assert.deepEqual(h.navigations, []);
});

for (const [label, record] of [
  ["expired", { url: authorizationUrl(), createdAt: 0 }],
  ["non-HTTP", { url: "javascript:alert(1)", createdAt: 1_000_000 }],
  ["invalid", { createdAt: 1_000_000 }],
]) {
  test(`rejects ${label} launch records`, () => {
    const h = harness();
    const popup = h.window.open(launch, "chatto-oauth-state", "popup");
    assert.ok(popup);
    h.records.set(launchKey, JSON.stringify(record));
    h.poll();
    assert.equal(popup.closed, true);
    assert.equal(h.records.has(launchKey), false);
    assert.equal(h.intervals.size, 0);
    assert.deepEqual(h.navigations, []);
  });
}

test("a launch with no record times out", () => {
  const h = harness();
  const popup = h.window.open(launch, "chatto-oauth-state", "popup");
  assert.ok(popup);
  h.advance(5 * 60 * 1000 + 1);
  h.poll();
  assert.equal(popup.closed, true);
  assert.equal(h.intervals.size, 0);
});

test("native initialization keeps authorization internal and ordinary external windows in the browser", async () => {
  const h = harness({ native: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.invocations[0].command, "check_instance_flow");
  assert.ok(h.window.open(launch, "chatto-oauth-state", "popup"));
  assert.equal(h.invocations.length, 1);
  assert.equal(h.window.open("https://other.example/article", "_blank"), null);
  assert.equal(h.invocations[1].command, "plugin:opener|open_url");
  assert.equal(h.invocations[1].args.url, "https://other.example/article");
});

test("only same-origin launch-page popups use the main-window fallback", () => {
  const h = harness();
  for (const url of [
    "https://origin.example/unrelated#launch-id",
    "https://origin.example/servers/authorize",
    "https://origin.example/servers/authorize?unexpected=1#launch-id",
  ]) {
    assert.equal(h.window.open(url, "_blank", "popup"), null);
  }
  assert.equal(h.window.open(launch, "_blank", ""), null);
  assert.equal(
    h.window.open(
      "https://foreign.example/servers/authorize#launch-id",
      "_blank",
      "popup",
    ),
    null,
  );
  assert.equal(h.opened.length, 4);
  assert.equal(h.intervals.size, 0);
});

function browserAuthorizationUrl(state = "csrf-state") {
  const url = new URL("https://remote.example/oauth/authorize");
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: "chatto://desktop",
    redirect_uri: "chatto://desktop/servers/callback?mode=popup",
    state,
    code_challenge: "pkce-challenge",
    code_challenge_method: "S256",
  }).toString();
  return url.href;
}

const desktopCallback = (state) =>
  `chatto://desktop/servers/callback?mode=popup&code=issued-code&state=${state}&iss=https%3A%2F%2Fremote.example`;

test("the browser authorization bridge exists only in the native webview", () => {
  assert.equal(harness().window.chattoDesktop, undefined);
  const h = harness({ native: true });
  assert.equal(typeof h.window.chattoDesktop.browserAuthorization.start, "function");
  assert.equal(typeof h.window.chattoDesktop.browserAuthorization.cancel, "function");
});

test("browser authorization resolves with the callback for its own state", async () => {
  const h = harness({ native: true });
  const bridge = h.window.chattoDesktop.browserAuthorization;
  const response = bridge.start("https://remote.example", browserAuthorizationUrl());
  const start = h.invocations.find((i) => i.command === "browser_authorization_start");
  assert.equal(start.args.origin, "https://remote.example");
  assert.equal(start.args.url, browserAuthorizationUrl());
  h.window.__chattoBrowserAuthorizationCallback(desktopCallback("other-state"));
  h.window.__chattoBrowserAuthorizationCallback(desktopCallback("csrf-state"));
  assert.equal(await response, desktopCallback("csrf-state"));
  assert.equal(h.timeouts.size, 0);
});

test("browser authorization rejects when the host refuses to start it", async () => {
  const h = harness({
    native: true,
    invokeImpl: async (command) => {
      if (command === "browser_authorization_start") throw new Error("refused");
      return false;
    },
  });
  await assert.rejects(
    h.window.chattoDesktop.browserAuthorization.start(
      "https://remote.example",
      browserAuthorizationUrl(),
    ),
    /could not start/,
  );
  // The state is free again after the failure.
  const retry = h.window.chattoDesktop.browserAuthorization.start(
    "https://remote.example",
    browserAuthorizationUrl(),
  );
  h.window.__chattoBrowserAuthorizationCallback(desktopCallback("csrf-state"));
  assert.equal(await retry, desktopCallback("csrf-state"));
});

test("cancel and timeout end a waiting browser authorization", async () => {
  const h = harness({ native: true });
  const bridge = h.window.chattoDesktop.browserAuthorization;
  const cancelled = bridge.start("https://remote.example", browserAuthorizationUrl("a"));
  bridge.cancel("a");
  await assert.rejects(cancelled, /ended/);
  assert.ok(
    h.invocations.some(
      (i) => i.command === "browser_authorization_cancel" && i.args.state === "a",
    ),
  );
  h.window.__chattoBrowserAuthorizationCallback(desktopCallback("a"));

  const expired = bridge.start("https://remote.example", browserAuthorizationUrl("b"));
  for (const expire of h.timeouts.values()) expire();
  await assert.rejects(expired, /ended/);
});
