import { scanAppBridges } from "./bridge-diagnostics.js";

const channelName = "whackGameBridge";
let nextRequestId = 0;

function bridgeError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function findNativeChannel(host) {
  const ios = host?.webkit?.messageHandlers?.[channelName];
  if (typeof ios?.postMessage === "function") return { platform: "ios", channel: ios };
  const android = host?.[channelName];
  if (typeof android?.postMessage === "function" && typeof android.addEventListener === "function" &&
    typeof android.removeEventListener === "function") {
    return { platform: "android", channel: android };
  }
  return null;
}

export function createAppBridge({ host = globalThis.window, timeoutMs = 5000 } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("timeoutMs must be a positive timer duration in milliseconds");
  }

  const { platform, channel } = findNativeChannel(host) ?? { platform: null };
  const pending = new Map();
  let destroyed = false;

  function finish(id, error, result) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (error) request.reject(error);
    else request.resolve(result);
  }

  function receive(raw, expectedId) {
    let response;
    try {
      response = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch (error) {
      if (expectedId) finish(expectedId, bridgeError("INVALID_RESPONSE", "Invalid native reply JSON", error));
      return;
    }

    const id = response?.id;
    if (expectedId && id !== expectedId) {
      finish(expectedId, bridgeError("INVALID_RESPONSE", "Native reply does not match its request"));
      return;
    }
    if (!pending.has(id)) return;
    if (response.ok === true) {
      finish(id, null, response.result);
    } else if (response.ok === false && typeof response.error?.message === "string") {
      const { code, message } = response.error;
      finish(id, bridgeError(typeof code === "string" ? code : "NATIVE_ERROR", message));
    } else {
      finish(id, bridgeError("INVALID_RESPONSE", "Invalid native reply"));
    }
  }

  function onAndroidMessage(event) {
    receive(event.data);
  }

  if (platform === "android") channel.addEventListener("message", onAndroidMessage);

  return {
    get available() { return platform !== null && !destroyed; },
    platform,
    async call(method, params) {
      if (typeof method !== "string" || !method.trim()) {
        throw new TypeError("A native bridge method is required");
      }
      if (destroyed) throw bridgeError("DESTROYED", "The app bridge has been destroyed");
      if (platform === null) throw bridgeError("UNAVAILABLE", "No app bridge is available");

      const id = `whack-${++nextRequestId}`;
      const payload = JSON.stringify({ id, method, params });

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(id, bridgeError("TIMEOUT", `Native request timed out: ${method}`)), timeoutMs);
        pending.set(id, { resolve, reject, timer });

        try {
          if (platform === "android") {
            channel.postMessage(payload);
            return;
          }

          const reply = channel.postMessage(payload);
          if (typeof reply?.then !== "function") {
            finish(id, bridgeError("INVALID_RESPONSE", "The iOS bridge requires a reply handler"));
            return;
          }
          Promise.resolve(reply).then(
            (response) => receive(response, id),
            (error) => finish(id, bridgeError("NATIVE_ERROR", error?.message ?? String(error), error)),
          );
        } catch (error) {
          finish(id, bridgeError("POST_FAILED", `Could not send native request: ${method}`, error));
        }
      });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (platform === "android") channel.removeEventListener("message", onAndroidMessage);
      const error = bridgeError("DESTROYED", "The app bridge has been destroyed");
      for (const id of pending.keys()) finish(id, error);
    },
  };
}

const text = (value) => typeof value === "string" ? value.trim() : "";

class AppBridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const appInitBridgeNames = ["WKWebViewJavascriptBridge", "Android"];
const wkBridgePath = "window.WKWebViewJavascriptBridge";

function findAppInitBridge(host) {
  for (const name of appInitBridgeNames) {
    const bridge = host?.[name];
    if (typeof bridge?.JSQueryInitInfo === "function") return { bridge, path: `window.${name}` };
  }
  return undefined;
}

function findWkTarget(host) {
  const bridge = host?.WKWebViewJavascriptBridge;
  if (typeof bridge?.callHandler === "function") return { bridge };
  const inject = host?.webkit?.messageHandlers?.iOS_Native_InjectJavascript;
  if (typeof inject?.postMessage === "function") return { inject };
  return undefined;
}

function callWkHandler(host, target, method, params, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    let queue;
    let settled = false;
    let waitingForInjection = !target.bridge;
    const timer = setTimeout(() => finish(waitingForInjection
      ? new AppBridgeError("bridge_timeout", "等待 iOS 原生桥注入超时。")
      : new AppBridgeError("callback_timeout", `等待 iOS 的 ${method} 回调超时。`)), 5000);
    const cancel = () => finish(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });

    function finish(error, response) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (Array.isArray(queue) && host.WKWVJBCallbacks === queue) {
        const index = queue.indexOf(onBridgeReady);
        if (index !== -1) queue.splice(index, 1);
      }
      if (error) reject(error);
      else resolve(response);
    }

    function onBridgeReady(bridge) {
      if (settled) return;
      waitingForInjection = false;
      if (typeof bridge?.callHandler !== "function") {
        finish(new AppBridgeError("method_missing", "iOS 原生桥未提供 callHandler。"));
        return;
      }
      try {
        bridge.callHandler(method, params, (response) => finish(null, response));
      } catch {
        finish(new AppBridgeError("call_failed", `调用 iOS 的 ${method} 时发生错误。`));
      }
    }

    if (target.bridge) {
      onBridgeReady(target.bridge);
      return;
    }
    try {
      // Lision's injected script drains this queue once the bridge is available.
      queue = host.WKWVJBCallbacks ??= [];
      const shouldInject = queue.length === 0;
      queue.push(onBridgeReady);
      if (shouldInject) target.inject.postMessage(null);
    } catch {
      finish(new AppBridgeError("bridge_injection_failed", "无法请求注入 iOS 原生桥。"));
    }
  });
}

function readAppInitUser(bridge) {
  let response;
  try {
    response = bridge.JSQueryInitInfo();
  } catch {
    throw new AppBridgeError("call_failed", "调用 JSQueryInitInfo 时发生错误。");
  }
  if (typeof response !== "string") {
    throw new AppBridgeError("invalid_response", "JSQueryInitInfo 应同步返回 JSON 字符串。");
  }
  return parseAppInitUser(response);
}

function parseAppInitUser(response) {
  if (typeof response === "string") {
    try {
      response = JSON.parse(response);
    } catch {
      throw new AppBridgeError("invalid_json", "JSQueryInitInfo 返回的内容无法解析为 JSON。");
    }
  }
  const user = response?.user;
  if (!user || typeof user !== "object" || Array.isArray(user)) {
    throw new AppBridgeError("user_missing", "JSQueryInitInfo 的返回值缺少 user 对象。");
  }
  return user;
}

function appProfile(user, allowNumericId = false) {
  const id = allowNumericId && Number.isSafeInteger(user.user_id) && user.user_id > 0
    ? String(user.user_id) : text(user.user_id);
  if (!id) throw new AppBridgeError("user_id_missing", "user.user_id 缺失或不是有效字符串。");
  return Object.freeze({
    id,
    nickname: text(user.nick_name) || text(user.nickname),
    avatarUrl: text(user.head_img) || text(user.avatar),
  });
}

export function createAppUserReader(document, appBridge, readRoomToken = false) {
  const host = document.defaultView;
  const wkRequests = new AbortController();
  let callbacks;
  let queried = false;
  let guestNotified = false;
  let profile = null;
  let loginTarget;

  function read() {
    if (!callbacks || queried) return;
    const target = findAppInitBridge(host);
    const wkTarget = !target && findWkTarget(host);
    if (!target && !wkTarget) return;

    loginTarget = target;
    queried = true;
    host.removeEventListener("load", checkHost);
    const current = callbacks;
    if (wkTarget) {
      void callWkHandler(host, wkTarget, "JSQueryInitInfo", null, wkRequests.signal).then((response) => {
        if (callbacks !== current) return;
        const user = parseAppInitUser(response);
        profile = appProfile(user, true);
        current.onUser(profile, readRoomToken ? text(user.auth_token) : undefined);
      }).catch((error) => {
        if (callbacks === current) current.onError(error);
      });
      return;
    }
    let nextProfile;
    let roomToken;
    try {
      const user = readAppInitUser(target.bridge);
      nextProfile = appProfile(user);
      if (readRoomToken) roomToken = text(user.auth_token);
    } catch {
      if (callbacks === current) current.onError(new Error("Could not read the App user profile"));
      return;
    }
    if (callbacks !== current) return;
    profile = nextProfile;
    current.onUser(profile, roomToken);
  }

  function hasNativeHost() {
    return Boolean(host?.WKWebViewJavascriptBridge || host?.Android || appBridge?.available || findNativeChannel(host));
  }

  function getWindowAction(method) {
    const target = loginTarget ?? findAppInitBridge(host);
    const bridge = target?.bridge;
    if (typeof bridge?.[method] === "function") {
      return {
        path: target.path,
        method: `${target.path}.${method}`,
        call: ({ gameId, status }) => method === "hide" ? bridge.hide(gameId, status) : bridge.close(gameId),
      };
    }
    const wkTarget = findWkTarget(host);
    if (wkTarget) {
      return {
        path: wkBridgePath,
        method: `${wkBridgePath}.callHandler(${method})`,
        call: (params) => callWkHandler(host, wkTarget, method, params, wkRequests.signal),
      };
    }
    return target ? { path: target.path } : undefined;
  }

  function checkHost() {
    if (!callbacks) return;
    read();
    if (!callbacks || queried || guestNotified || hasNativeHost()) return;
    guestNotified = true;
    callbacks.onGuestRequired?.();
  }

  return {
    start(nextCallbacks) {
      callbacks = nextCallbacks;
      read();
      if (queried || !callbacks) return;
      if (document.readyState === "complete") checkHost();
      else host?.addEventListener("load", checkHost, { once: true });
    },
    get() {
      read();
      return profile;
    },
    getWindowAction,
    hasNativeHost,
    async inspect() {
      let target;
      let path;
      try {
        target = findAppInitBridge(host);
        const wkTarget = !target && findWkTarget(host);
        path = target?.path ?? (wkTarget ? wkBridgePath : undefined);
        if (!target && !wkTarget) {
          if (host?.WKWebViewJavascriptBridge || host?.Android) {
            throw new AppBridgeError("method_missing", "App 未提供 JSQueryInitInfo 方法。");
          }
          throw new AppBridgeError("bridge_missing", "页面未检测到 WKWebViewJavascriptBridge 或 Android 原生桥。");
        }
        const user = wkTarget
          ? parseAppInitUser(await callWkHandler(host, wkTarget, "JSQueryInitInfo", null, wkRequests.signal))
          : readAppInitUser(target.bridge);
        const { id, nickname, avatarUrl } = appProfile(user, Boolean(wkTarget));
        return {
          ok: true, bridge: path, id, nickname,
          hasAvatar: Boolean(avatarUrl),
          hasHttpCredential: Boolean(text(user.auth_token)),
        };
      } catch (error) {
        if (error instanceof AppBridgeError) {
          return { ok: false, bridge: path, code: error.code, message: error.message };
        }
        return { ok: false, code: "call_failed", message: "读取 App 登录桥时发生错误。" };
      }
    },
    scanBridges() {
      return scanAppBridges(host, document.URL);
    },
    inspectClose() {
      const target = loginTarget ?? findAppInitBridge(host);
      const bridges = appInitBridgeNames.map((name) => {
        const path = `window.${name}`;
        try {
          const bridge = target?.path === path ? target.bridge : host?.[name];
          const close = bridge?.close;
          return {
            path, present: bridge != null, closeType: typeof close,
            jsFunctionLength: typeof close === "function" ? close.length : undefined,
            callHandlerType: typeof bridge?.callHandler,
          };
        } catch {
          return { path, closeType: "unreadable" };
        }
      });
      const action = getWindowAction("close");
      return { selectedBridge: action?.path ?? null, method: action?.method ?? null, bridges };
    },
    destroy() {
      wkRequests.abort();
      host?.removeEventListener("load", checkHost);
      callbacks = undefined;
      profile = null;
      loginTarget = undefined;
    },
  };
}
