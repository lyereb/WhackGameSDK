const bridgeName = /bridge|javascriptinterface|nativeinterface|^(?:android|reactnativewebview|jsinterface|nativeapp)$/i;
const maxBridges = 16;
const maxMethods = 8;
const appBridgeNames = ["WKWebViewJavascriptBridge", "whackGameBridge"];
const signatureQuery = "JSQueryBridgeSignatures";
const windowMethods = ["hide", "close", "exit"];
const sdkArgumentCounts = { hide: 2, close: 1 };

function ownNames(object) {
  try {
    return Object.getOwnPropertyNames(object);
  } catch {
    return [];
  }
}

function prototypeOf(object) {
  try {
    return Object.getPrototypeOf(object);
  } catch {
    return null;
  }
}

function descriptorOf(object, name) {
  if (object == null) return undefined;
  try {
    return Object.getOwnPropertyDescriptor(object, name)
      ?? Object.getOwnPropertyDescriptor(prototypeOf(object) ?? {}, name);
  } catch {
    return undefined;
  }
}

function bridgeMethods(value) {
  const prototype = prototypeOf(value);
  const names = new Set(ownNames(value));
  if (prototype && prototype !== Object.prototype && prototype !== Function.prototype) {
    for (const name of ownNames(prototype)) names.add(name);
  }
  // Some native interfaces expose their methods without listing them as own properties.
  for (const name of ["JSQueryInitInfo", signatureQuery, "postMessage", "callHandler", ...windowMethods]) names.add(name);
  return [...names]
    .filter(name => name !== "constructor" && name.length <= 72 && typeof descriptorOf(value, name)?.value === "function")
    .slice(0, maxMethods);
}

function inspectWindowMethods(host, loginTarget) {
  const target = loginTarget ?? ["WKWebViewJavascriptBridge", "Android"].map(name => ({
    bridge: descriptorOf(host, name)?.value,
    path: `window.${name}`,
  })).find(({ bridge }) => typeof descriptorOf(bridge, "JSQueryInitInfo")?.value === "function");
  if (!target) return undefined;

  const methods = windowMethods.map(name => ({
    name,
    exposed: typeof descriptorOf(target.bridge, name)?.value === "function",
    sdkArgumentCount: sdkArgumentCounts[name],
  }));
  const result = { bridge: target.path, methods };
  const query = descriptorOf(target.bridge, signatureQuery)?.value;
  if (typeof query !== "function") {
    return { ...result, status: "unavailable", message: "宿主未提供 JSQueryBridgeSignatures，无法读取原生参数签名。" };
  }

  let response;
  try {
    response = query.call(target.bridge);
  } catch {
    return { ...result, status: "call_failed", message: "调用宿主签名查询接口失败。" };
  }
  let signatures;
  try {
    if (typeof response === "string" && response.length <= 4096) signatures = JSON.parse(response);
  } catch {
    // Report invalid responses without writing their raw contents to the log.
  }
  const isParameterList = list => Array.isArray(list) && list.every(type =>
    typeof type === "string" && /^[\w.$]+(?:\[\])*$/u.test(type));
  if (!signatures || typeof signatures !== "object" || Array.isArray(signatures) ||
      !methods.every(({ name }) => Array.isArray(signatures[name]) && signatures[name].every(isParameterList))) {
    return { ...result, status: "invalid_response", message: "宿主返回的签名格式无效。" };
  }
  for (const method of methods) {
    method.hostParameterTypes = signatures[method.name];
    if (method.sdkArgumentCount !== undefined) {
      method.matchesSdkArgumentCount = method.hostParameterTypes.some(parameters => parameters.length === method.sdkArgumentCount);
    }
  }
  return { ...result, status: "available" };
}

export function scanAppBridges(host, pageUrl, loginTarget) {
  const entries = [];
  let truncated = false;

  function add(container, name, path) {
    const descriptor = descriptorOf(container, name);
    if (!descriptor) return;
    if (entries.length === maxBridges) {
      truncated = true;
      return;
    }
    // Accessor properties are reported as such without evaluating them.
    const value = descriptor.value;
    const type = "value" in descriptor ? (value === null ? "null" : typeof value) : "accessor";
    const entry = { path, type };
    if (type === "object" || type === "function") {
      const methods = bridgeMethods(value);
      if (methods.length) entry.methods = methods;
    }
    entries.push(entry);
  }

  for (const name of appBridgeNames) add(host, name, `window.${name}`);
  const webkit = descriptorOf(host, "webkit");
  const handlerDescriptor = descriptorOf(webkit?.value, "messageHandlers");
  if (handlerDescriptor) {
    const handlers = handlerDescriptor.value;
    const names = new Set(["whackGameBridge", ...ownNames(handlers)]);
    const firstHandler = entries.length;
    for (const name of names) {
      if (name.length <= 72) add(handlers, name, `window.webkit.messageHandlers.${name}`);
    }
    if (entries.length === firstHandler) add(webkit.value, "messageHandlers", "window.webkit.messageHandlers");
  } else if (webkit?.get) {
    add(host, "webkit", "window.webkit");
  }
  add(descriptorOf(host, "chrome")?.value, "webview", "window.chrome.webview");

  for (const name of ownNames(host)) {
    if (!appBridgeNames.includes(name) && name.length <= 72 && bridgeName.test(name)) {
      add(host, name, `window.${name}`);
    }
  }

  const report = { origin: pageUrl ? new URL(pageUrl).origin : undefined, bridges: entries, truncated };
  const signatures = inspectWindowMethods(host, loginTarget);
  if (signatures) report.windowSignatures = signatures;
  return report;
}
