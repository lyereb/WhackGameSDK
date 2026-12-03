import { createAppUserReader } from "./app-bridge.js";
import { readCommunityRoom, resolveCommunityWsUrl } from "./community-room.js";
import { createSession } from "./session.js";
import { createView } from "./view.js";
import { createTrafficLog } from "./traffic-log.js";

export { createWebSocketTransport } from "./websocket.js";
export { createAppBridge } from "./app-bridge.js";
export { RESULT_RULE_CODES } from "./community-room.js";

function requireRoot(root) {
  if (!root || root.nodeType !== 1) {
    throw new TypeError("root must be a DOM element");
  }
}

export function createGameSdk(options) {
  return buildGameSdk(options);
}

function buildGameSdk({
  root, gameId, game, transport, title = "游戏大厅", orientation = "portrait", lobby = {}, settlement = {}, appBridge,
  onAppUser, onGuestRequired,
  roomApiBaseUrl, roomWsUrl, requireCommunityRoom = false, debugEnabled = true, onMessage, onError,
}, startupError) {
  requireRoot(root);
  validateOrientation(orientation);
  let room;
  let resolvedRoomWsUrl;
  if (!startupError) {
    try {
      room = readCommunityRoom(root.ownerDocument.URL, roomApiBaseUrl);
      if (requireCommunityRoom && !room) {
        throw new TypeError("房间链接缺少 group_id、game_id 和 chat_room_id（或 id）。");
      }
      if (room && roomWsUrl !== undefined) {
        resolvedRoomWsUrl = resolveCommunityWsUrl(room, roomWsUrl, root.ownerDocument.URL);
      }
    } catch (error) {
      if (!requireCommunityRoom) throw error;
      startupError = { operation: "房间链接或聊天室配置", error };
    }
  }
  gameId = room?.gameId ?? gameId;
  if (!startupError && (typeof gameId !== "string" || !gameId.trim())) {
    throw new TypeError("gameId must be a non-empty string");
  }
  if (typeof game?.start !== "function" || typeof game.stop !== "function" ||
      (game.prepare !== undefined && typeof game.prepare !== "function")) {
    throw new TypeError("game must implement start and stop, and prepare must be a function if provided");
  }
  if (!startupError && (!room || transport !== undefined) &&
      ["connect", "send", "disconnect"].some((name) => typeof transport?.[name] !== "function")) {
    throw new TypeError("transport must implement connect, send and disconnect");
  }
  if (!lobby || typeof lobby !== "object" || (lobby.mode !== undefined && lobby.mode !== "duel")) {
    throw new TypeError("The supported lobby mode is duel");
  }
  if (["iconUrl", "rules"].some((name) => lobby[name] !== undefined && typeof lobby[name] !== "string")) {
    throw new TypeError("lobby.iconUrl and lobby.rules must be strings");
  }
  if (["onAction", "onMinimize", "onExit"].some((name) =>
    lobby[name] !== undefined && typeof lobby[name] !== "function")) {
    throw new TypeError("Lobby action handlers must be functions");
  }
  if (!settlement || typeof settlement !== "object" || ["onUpload", "onExit"].some((name) =>
    settlement[name] !== undefined && typeof settlement[name] !== "function")) {
    throw new TypeError("Settlement action handlers must be functions");
  }
  if (appBridge !== undefined && (typeof appBridge?.available !== "boolean" || typeof appBridge.call !== "function")) {
    throw new TypeError("appBridge must expose available and call");
  }
  if (onAppUser !== undefined && typeof onAppUser !== "function") {
    throw new TypeError("onAppUser must be a function");
  }
  if (onGuestRequired !== undefined && typeof onGuestRequired !== "function") {
    throw new TypeError("onGuestRequired must be a function");
  }
  const appUser = createAppUserReader(root.ownerDocument, appBridge, Boolean(room));
  const nativeGameId = (typeof gameId === "string" && gameId.trim()) ||
    new URL(root.ownerDocument.URL).searchParams.get("game_id")?.trim() || null;
  const trafficLog = createTrafficLog();
  const view = createView(
    root, title, { ...lobby, communityRoom: Boolean(room) || requireCommunityRoom },
    Boolean(transport), debugEnabled ? trafficLog : undefined, inspectClose, orientation,
  );
  function inspectClose() {
    try {
      const { method, ...details } = appUser.inspectClose();
      const gameIdArgument = details.selectedBridge ? nativeGameId : (gameId ?? null);
      trafficLog.write("关闭接口检查", {
        ...details,
        sdkMethod: method ?? (!details.selectedBridge && appBridge?.available ? "closeGame" : null),
        gameId: gameIdArgument,
        gameIdType: gameIdArgument === null ? "null" : typeof gameIdArgument,
        note: "jsFunctionLength 是 JS 函数的 length，无法据此确定原生方法签名。",
      });
    } catch {
      trafficLog.write("关闭接口检查失败", { message: "无法读取当前 WebView 的原生桥。" });
    }
  }

  async function minimizeGame({ status }) {
    const target = appUser.getWindowAction("hide");
    if (target?.call) {
      const params = { gameId: nativeGameId, status };
      trafficLog.write("最小化游戏调用", { method: target.method, ...params });
      try {
        const result = await target.call(params);
        if (result === false) trafficLog.write("最小化游戏被宿主拒绝", { method: target.method });
        return result;
      } catch (error) {
        trafficLog.write("最小化游戏调用失败", { method: target.method, message: error?.message ?? "未知错误" });
        throw error;
      }
    }
    if (target || appUser.hasNativeHost()) view.showToast("宿主未提供最小化接口");
    else view.minimize();
  }

  let closeRequest;
  function closeGame(detail) {
    closeRequest ??= Promise.resolve().then(async () => {
      const call = { source: detail.source };
      try {
        const target = appUser.getWindowAction("close");
        const bridgeAvailable = !target && appBridge?.available;
        const argument = target ? nativeGameId : (gameId ?? null);
        call.method = target?.method ?? (bridgeAvailable ? "closeGame" : null);
        call.gameId = argument;
        call.gameIdType = argument === null ? "null" : typeof argument;
        if (!target?.call && !bridgeAvailable) {
          const nativeHost = Boolean(target) || appUser.hasNativeHost();
          const message = nativeHost ? "宿主未提供关闭游戏接口" : "当前环境无法关闭游戏";
          trafficLog.write("关闭游戏未调用", { ...call, message });
          if (nativeHost || detail.source === "lobby") view.showToast(message);
          return;
        }
        trafficLog.write("关闭游戏调用", call);
        const result = await (target?.call
          ? target.call({ gameId: nativeGameId }) : appBridge.call("closeGame", { gameId, ...detail }));
        trafficLog.write(result === false ? "关闭游戏被宿主拒绝" : "关闭游戏调用返回", {
          ...call,
          returnType: result === null ? "null" : typeof result,
          returnValue: typeof result === "boolean" ? result : undefined,
        });
        return result;
      } catch (error) {
        trafficLog.write("关闭游戏调用失败", {
          ...call, message: typeof error === "string" ? error : error?.message ?? "未知错误",
        });
        throw error;
      }
    }).finally(() => {
      closeRequest = undefined;
    });
    return closeRequest;
  }

  lobby = {
    ...lobby,
    onMinimize: lobby.onMinimize ?? minimizeGame,
    onExit: lobby.onExit ?? (() => closeGame({ source: "lobby" })),
  };
  settlement = {
    ...settlement,
    onExit: settlement.onExit ?? (({ roundId, status }) => closeGame({ source: "settlement", roundId, status })),
  };
  return createSession({
    gameId, game, transport, lobby, settlement, onAppUser, onGuestRequired, onMessage, onError, room, trafficLog, startupError,
    roomWsUrl: resolvedRoomWsUrl,
    appUser,
    view,
  });
}

function validateOrientation(orientation) {
  if (orientation !== "portrait" && orientation !== "landscape") {
    throw new TypeError('orientation must be "portrait" or "landscape"');
  }
}

async function readSdkConfig(root, configUrl) {
  requireRoot(root);
  if (typeof configUrl !== "string" || !configUrl.trim()) {
    throw new TypeError("configUrl must be a non-empty string");
  }
  const url = new URL(configUrl, root.ownerDocument.baseURI);
  const request = new AbortController();
  const timeout = setTimeout(() => request.abort(new Error("读取大厅配置超时。")), 10000);
  let response;
  let config;
  try {
    response = await fetch(url, { cache: "no-cache", signal: request.signal });
    if (!response.ok) throw new Error(`Could not load SDK configuration (HTTP ${response.status})`);
    try {
      config = await response.json();
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw new Error("Invalid SDK configuration JSON", { cause: error });
    }
  } finally {
    clearTimeout(timeout);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new TypeError("SDK configuration must be a JSON object");
  }
  const { title, orientation, debugEnabled, lobby: lobbyConfig = {} } = config;
  if (title !== undefined && typeof title !== "string") {
    throw new TypeError("Configuration title must be a string");
  }
  if (debugEnabled !== undefined && typeof debugEnabled !== "boolean") {
    throw new TypeError("Configuration debugEnabled must be a boolean");
  }
  if (orientation !== undefined) validateOrientation(orientation);
  if (!lobbyConfig || typeof lobbyConfig !== "object" || Array.isArray(lobbyConfig)) {
    throw new TypeError("Configuration lobby must be an object");
  }
  return { config, lobbyConfig, baseUrl: response.url || url };
}

export async function createGameSdkFromConfig({ root, configUrl = "./sdk.config.json", lobby, ...options }) {
  let orientation = options.orientation;
  try {
    const { config, lobbyConfig, baseUrl } =
      await readSdkConfig(root, configUrl);
    const { gameId, title, roomApiBaseUrl, roomWsUrl, debugEnabled } = config;
    if (orientation === undefined) orientation = config.orientation;
    const { mode, rules, iconUrl } = lobbyConfig;
    return createGameSdk({
      ...options,
      root,
      gameId,
      title: title ?? options.title,
      orientation,
      debugEnabled,
      roomApiBaseUrl: options.roomApiBaseUrl ?? roomApiBaseUrl,
      roomWsUrl: options.roomWsUrl ?? roomWsUrl,
      lobby: {
        mode,
        rules,
        iconUrl: typeof iconUrl === "string" && iconUrl ? new URL(iconUrl, baseUrl).href : iconUrl,
        onAction: lobby?.onAction,
        onMinimize: lobby?.onMinimize,
        onExit: lobby?.onExit,
      },
    });
  } catch (error) {
    if (!options.requireCommunityRoom) throw error;
    return buildGameSdk({ ...options, root, lobby, orientation, debugEnabled: false }, { operation: "读取大厅配置", error });
  }
}
