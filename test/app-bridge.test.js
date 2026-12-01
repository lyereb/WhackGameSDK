import assert from "node:assert/strict";
import test from "node:test";
import { createAppBridge } from "../src/index.js";
import { createAppUserReader } from "../src/app-bridge.js";

function mockAndroid() {
  const channel = new EventTarget();
  const requests = [];
  channel.postMessage = (payload) => requests.push(JSON.parse(payload));
  function reply(payload) {
    channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
  }
  return { host: { whackGameBridge: channel }, requests, reply };
}

test("browser mode reports that no native bridge is available", async () => {
  const bridge = createAppBridge({ host: {} });
  assert.equal(bridge.available, false);
  assert.equal(bridge.platform, null);
  await assert.rejects(bridge.call("closeGame"), { code: "UNAVAILABLE" });
  bridge.destroy();
});

test("Android matches concurrent replies to their requests, including native errors", async () => {
  const { host, requests, reply } = mockAndroid();
  const first = createAppBridge({ host });
  const second = createAppBridge({ host });
  try {
    assert.equal(first.platform, "android");
    const launch = first.call("getLaunchContext");
    const close = second.call("closeGame", { source: "lobby" });
    assert.equal(requests[0].method, "getLaunchContext");
    assert.deepEqual(requests[1].params, { source: "lobby" });
    assert.notEqual(requests[0].id, requests[1].id);
    const rejected = assert.rejects(close, { code: "BUSY", message: "Try again" });
    reply({ id: requests[1].id, ok: false, error: { code: "BUSY", message: "Try again" } });
    reply({ id: requests[0].id, ok: true, result: { playerId: "p1" } });
    assert.deepEqual(await launch, { playerId: "p1" });
    await rejected;
  } finally {
    first.destroy();
    second.destroy();
  }
});

test("Android times out calls and destroy rejects outstanding requests", async () => {
  const { host, requests, reply } = mockAndroid();
  const bridge = createAppBridge({ host, timeoutMs: 20 });
  await assert.rejects(bridge.call("closeGame"), { code: "TIMEOUT" });
  const pending = bridge.call("closeGame");
  const rejected = assert.rejects(pending, { code: "DESTROYED" });
  bridge.destroy();
  reply({ id: requests[1].id, ok: true });
  await rejected;
  assert.equal(bridge.available, false);
  await assert.rejects(bridge.call("closeGame"), { code: "DESTROYED" });
});

test("iOS handles Promise replies and rejects mismatched IDs", async () => {
  const requests = [];
  const bridge = createAppBridge({
    host: {
      webkit: {
        messageHandlers: {
          whackGameBridge: {
            postMessage(payload) {
              const request = JSON.parse(payload);
              requests.push(request);
              return Promise.resolve(JSON.stringify({
                id: request.method === "closeGame" ? request.id : "different-id",
                ok: true,
                result: { accepted: true },
              }));
            },
          },
        },
      },
    },
  });
  assert.equal(bridge.platform, "ios");
  assert.deepEqual(await bridge.call("closeGame"), { accepted: true });
  await assert.rejects(bridge.call("getLaunchContext"), { code: "INVALID_RESPONSE" });
  assert.equal(requests.length, 2);
  bridge.destroy();
});

test("existing App bridge is called once without arguments and only exposes the profile", () => {
  const host = new EventTarget();
  const users = [];
  let calls = 0;
  host.WKWebViewJavascriptBridge = {
    JSQueryInitInfo(...args) {
      assert.equal(this, host.WKWebViewJavascriptBridge);
      assert.deepEqual(args, []);
      calls += 1;
      return JSON.stringify({
        user: {
          user_id: "demo-player",
          nick_name: "Demo",
          nickname: "Fallback",
          head_img: "/avatars/demo.png",
          avatar: "/avatars/fallback.png",
          auth_token: "fixture-only",
        },
      });
    },
  };
  const reader = createAppUserReader({ defaultView: host, readyState: "loading" });
  assert.equal(reader.get(), null);
  reader.start({ onUser: (user) => users.push(user), onError: assert.fail });
  assert.deepEqual(reader.get(), { id: "demo-player", nickname: "Demo", avatarUrl: "/avatars/demo.png" });
  host.dispatchEvent(new Event("load"));
  assert.equal(calls, 1);
  assert.equal(users.length, 1);
  reader.destroy();
  assert.equal(reader.get(), null);
});

test("community room mode reads the HTTP credential from JSQueryInitInfo", () => {
  const host = new EventTarget();
  const captured = [];
  host.WKWebViewJavascriptBridge = {
    JSQueryInitInfo() {
      return JSON.stringify({
        user: {
          user_id: "20001",
          nick_name: "房主",
          auth_token: "http-jwt",
          im_token: "wim-jwt",
        },
      });
    },
  };
  const reader = createAppUserReader({ defaultView: host, readyState: "complete" }, undefined, true);
  reader.start({
    onUser: (...args) => captured.push(args),
    onError: assert.fail,
  });
  assert.deepEqual(captured, [[{ id: "20001", nickname: "房主", avatarUrl: "" }, "http-jwt"]]);
  reader.destroy();
});

test("Android login reads the HTTP credential through window.Android when the legacy method is absent", async () => {
  const host = Object.assign(new EventTarget(), { WKWebViewJavascriptBridge: {} });
  const bridge = host.Android = {
    JSQueryInitInfo(...args) {
      assert.equal(this, bridge);
      assert.deepEqual(args, []);
      return JSON.stringify({ user: { user_id: "20001", auth_token: "http-fixture", im_token: "wim-fixture" } });
    },
  };
  const received = [];
  const reader = createAppUserReader({ defaultView: host, readyState: "complete" }, undefined, true);
  reader.start({ onUser: (...args) => received.push(args), onGuestRequired: assert.fail, onError: assert.fail });
  assert.deepEqual(received, [[{ id: "20001", nickname: "", avatarUrl: "" }, "http-fixture"]]);
  assert.deepEqual(await reader.inspect(), {
    ok: true, bridge: "window.Android", id: "20001", nickname: "",
    hasAvatar: false, hasHttpCredential: true,
  });
  reader.destroy();
});

test("players are read when the bridge is available on page load", () => {
  const host = new EventTarget();
  const users = [];
  const reader = createAppUserReader({ defaultView: host, readyState: "loading" });
  reader.start({ onUser: (user) => users.push(user), onError: assert.fail });
  assert.equal(reader.get(), null);
  host.WKWebViewJavascriptBridge = {
    JSQueryInitInfo: () => JSON.stringify({
      user: { user_id: "late", nick_name: "", nickname: "Player", avatar: "/alt.png" },
    }),
  };
  host.dispatchEvent(new Event("load"));
  assert.deepEqual(users, [{ id: "late", nickname: "Player", avatarUrl: "/alt.png" }]);
  reader.destroy();
});

test("invalid App responses report a sanitized error while browser mode stays quiet", () => {
  const host = new EventTarget();
  const errors = [];
  const browser = createAppUserReader({ defaultView: host, readyState: "complete" });
  browser.start({ onUser: assert.fail, onError: (error) => errors.push(error) });
  assert.equal(browser.get(), null);
  assert.equal(errors.length, 0);
  host.WKWebViewJavascriptBridge = { JSQueryInitInfo: () => "{broken fixture" };
  assert.equal(browser.get(), null);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "Could not read the App user profile");
  assert.equal(errors[0].cause, undefined);
  browser.destroy();
});

test("bridge scan lists non-enumerable and nested objects without invoking methods or getters", () => {
  const neverCall = () => assert.fail("Bridge scan invoked a function");
  const host = {
    webkit: { messageHandlers: { nativeLogin: { postMessage: neverCall } } },
    chrome: { webview: { postMessage: neverCall } },
    unrelated: { user: "private-user" },
    Android: Object.create({ requestLogin: neverCall }),
  };
  Object.defineProperty(host, "WKWebViewJavascriptBridge", {
    value: { JSQueryInitInfo: neverCall, secret: "private-value" },
  });
  Object.defineProperty(host, "LazyBridge", { get: neverCall });
  const report = createAppUserReader({ defaultView: host, URL: "https://game.example/room?secret=private-url" }).scanBridges();
  assert.equal(report.origin, "https://game.example");
  assert.deepEqual(report.bridges, [
    { path: "window.WKWebViewJavascriptBridge", type: "object", methods: ["JSQueryInitInfo"] },
    { path: "window.webkit.messageHandlers.nativeLogin", type: "object", methods: ["postMessage"] },
    { path: "window.chrome.webview", type: "object", methods: ["postMessage"] },
    { path: "window.Android", type: "object", methods: ["requestLogin"] },
    { path: "window.LazyBridge", type: "accessor" },
  ]);
  assert.doesNotMatch(JSON.stringify(report), /unrelated|private-/);
});

test("browser guest entry waits until load and is called only once", () => {
  const host = new EventTarget();
  const reader = createAppUserReader({ defaultView: host, readyState: "loading" });
  let entries = 0;
  reader.start({ onUser: assert.fail, onError: assert.fail, onGuestRequired: () => { entries += 1; } });
  assert.equal(reader.get(), null);
  assert.equal(entries, 0);
  host.dispatchEvent(new Event("load"));
  host.dispatchEvent(new Event("load"));
  assert.equal(entries, 1);
  reader.destroy();
});

test("debug queries the current native bridge and only returns profile and credential availability", async () => {
  const host = new EventTarget();
  const reader = createAppUserReader({ defaultView: host, readyState: "complete" });
  assert.equal((await reader.inspect()).code, "bridge_missing");
  host.WKWebViewJavascriptBridge = {};
  assert.equal((await reader.inspect()).code, "method_missing");
  const bridge = host.WKWebViewJavascriptBridge;
  bridge.JSQueryInitInfo = function () {
    assert.equal(this, bridge);
    return JSON.stringify({ user: {
      user_id: "20001", nickname: "测试玩家", avatar: "/avatar?token=avatar-secret",
      auth_token: "http-secret", im_token: "", phone: "private-phone",
    } });
  };
  assert.deepEqual(await reader.inspect(), {
    ok: true, bridge: "window.WKWebViewJavascriptBridge", id: "20001", nickname: "测试玩家", hasAvatar: true,
    hasHttpCredential: true,
  });
  assert.equal(reader.get(), null);
  bridge.JSQueryInitInfo = () => { throw new Error("private-native-error"); };
  const failed = await reader.inspect();
  assert.equal(failed.code, "call_failed");
  assert.doesNotMatch(JSON.stringify(failed), /private-native-error/);
});

test("Lision bridge queues login until injection and supports object and string replies", async () => {
  const host = new EventTarget();
  let injectionRequests = 0;
  host.webkit = { messageHandlers: { iOS_Native_InjectJavascript: {
    postMessage(value) { assert.equal(value, null); injectionRequests += 1; },
  } } };
  const reader = createAppUserReader({ defaultView: host, readyState: "complete" }, undefined, true);
  const login = new Promise((resolve, reject) => reader.start({
    onUser: (...args) => resolve(args), onError: reject, onGuestRequired: assert.fail,
  }));
  const debug = reader.inspect();
  assert.equal(injectionRequests, 1);
  assert.equal(reader.get(), null);
  assert.equal(host.WKWVJBCallbacks.length, 2);
  const replies = [];
  host.WKWebViewJavascriptBridge = {
    callHandler(handlerName, data, callback) {
      assert.equal(handlerName, "JSQueryInitInfo");
      assert.equal(data, null);
      replies.push(callback);
    },
  };
  const pending = host.WKWVJBCallbacks;
  delete host.WKWVJBCallbacks;
  for (const ready of pending) ready(host.WKWebViewJavascriptBridge);
  const payload = { user: { user_id: 20001, nick_name: "iOS 玩家", auth_token: "fixture-http-token" } };
  replies[0](payload);
  replies[1](JSON.stringify(payload));
  assert.deepEqual(await login, [{ id: "20001", nickname: "iOS 玩家", avatarUrl: "" }, "fixture-http-token"]);
  assert.deepEqual(await debug, {
    ok: true, bridge: "window.WKWebViewJavascriptBridge", id: "20001", nickname: "iOS 玩家",
    hasAvatar: false, hasHttpCredential: true,
  });
  assert.equal(reader.get().id, "20001");
  reader.destroy();
});

test("Lision login reports when the native handler does not respond", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = Object.assign(new EventTarget(), { WKWebViewJavascriptBridge: { callHandler() {} } });
  const reader = createAppUserReader({ defaultView: host, readyState: "complete" });
  const result = reader.inspect();
  t.mock.timers.tick(5000);
  assert.equal((await result).code, "callback_timeout");
  reader.destroy();
});

test("iOS window actions use the injected bridge and send the documented payloads", async (t) => {
  const host = new EventTarget();
  const inject = t.mock.fn();
  host.webkit = { messageHandlers: { iOS_Native_InjectJavascript: { postMessage: inject } } };
  const reader = createAppUserReader({ defaultView: host });
  t.after(() => reader.destroy());

  const hide = reader.getWindowAction("hide").call({ gameId: "31", status: 1 });
  assert.equal(inject.mock.callCount(), 1);
  assert.equal(reader.inspectClose().method, "window.WKWebViewJavascriptBridge.callHandler(close)");
  const calls = [];
  host.WKWebViewJavascriptBridge = {
    callHandler(method, params, respond) {
      calls.push({ method, params });
      respond(method === "hide");
    },
  };
  const pending = host.WKWVJBCallbacks;
  delete host.WKWVJBCallbacks;
  for (const ready of pending) ready(host.WKWebViewJavascriptBridge);

  assert.equal(await hide, true);
  assert.equal(await reader.getWindowAction("close").call({ gameId: "31" }), false);
  assert.deepEqual(calls, [
    { method: "hide", params: { gameId: "31", status: 1 } },
    { method: "close", params: { gameId: "31" } },
  ]);
});

test("Android window actions keep the direct positional arguments", (t) => {
  const host = new EventTarget();
  host.Android = { JSQueryInitInfo() {}, hide: t.mock.fn(), close: t.mock.fn() };
  const reader = createAppUserReader({ defaultView: host });
  t.after(() => reader.destroy());

  reader.getWindowAction("hide").call({ gameId: "31", status: 0 });
  reader.getWindowAction("close").call({ gameId: "31" });
  assert.deepEqual(host.Android.hide.mock.calls[0].arguments, ["31", 0]);
  assert.deepEqual(host.Android.close.mock.calls[0].arguments, ["31"]);
  assert.equal(host.Android.close.mock.calls[0].this, host.Android);
});

test("guest entry is skipped in recognized native hosts even without profile data", () => {
  const android = mockAndroid().host;
  const ios = { webkit: { messageHandlers: { whackGameBridge: { postMessage() {} } } } };
  const legacy = { WKWebViewJavascriptBridge: {} };
  const legacyWithError = { WKWebViewJavascriptBridge: { JSQueryInitInfo: () => "bad-json" } };
  const errors = [];

  for (const [host, appBridge] of [
    [android], [ios], [legacy], [legacyWithError], [{}, { available: true }],
  ]) {
    const document = { defaultView: Object.assign(new EventTarget(), host), readyState: "complete" };
    const reader = createAppUserReader(document, appBridge);
    reader.start({ onUser: assert.fail, onError: (error) => errors.push(error), onGuestRequired: assert.fail });
    assert.equal(reader.get(), null);
    reader.destroy();
  }
  assert.equal(errors.length, 1);
});
