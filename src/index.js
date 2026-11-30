import { createAppUserReader } from "./app-bridge.js";
import { readCommunityRoom, resolveCommunityWsUrl } from "./community-room.js";
import { createSession } from "./session.js";
import { createView } from "./view.js";
import { createTrafficLog } from "./traffic-log.js";

export { createWebSocketTransport } from "./websocket.js";
export { createAppBridge } from "./app-bridge.js";

function requireRoot(root) {
  if (!root || root.nodeType !== 1) {
    throw new TypeError("root must be a DOM element");
  }
}

export function createGameSdk(options) {
  return buildGameSdk(options);
}

function buildGameSdk({
  root, gameId, game, transport, title = "游戏大厅", lobby = {}, settlement = {}, appBridge, onAppUser, onGuestRequired,
  roomApiBaseUrl, roomWsUrl, requireCommunityRoom = false, debugEnabled = true, onMessage, onError,
}, startupError) {
  requireRoot(root);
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
  if (typeof game?.start !== "function" || typeof game.stop !== "function") {
    throw new TypeError("game must implement start and stop");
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
    Boolean(transport), debugEnabled ? trafficLog : undefined,
  );
  function minimizeGame({ status }) {
    const native = appUser.getNativeBridge();
    if (typeof native?.hide === "function") return native.hide(nativeGameId, status);
    if (native || appBridge?.available) view.showToast("宿主未提供最小化接口");
    else view.minimize();
  }

  let closeRequest;
  function closeGame(detail) {
    const native = appUser.getNativeBridge();
    if (native && typeof native.close !== "function") {
      view.showToast("宿主未提供关闭游戏接口");
      return;
    }
    if (!native && !appBridge?.available) {
      if (detail.source === "lobby") view.showToast("当前环境无法关闭游戏");
      return;
    }
    closeRequest ??= Promise.resolve().then(() =>
      native ? native.close(nativeGameId) : appBridge.call("closeGame", { gameId, ...detail })).finally(() => {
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
  const { title, debugEnabled, lobby: lobbyConfig = {} } = config;
  if (title !== undefined && typeof title !== "string") {
    throw new TypeError("Configuration title must be a string");
  }
  if (debugEnabled !== undefined && typeof debugEnabled !== "boolean") {
    throw new TypeError("Configuration debugEnabled must be a boolean");
  }
  if (!lobbyConfig || typeof lobbyConfig !== "object" || Array.isArray(lobbyConfig)) {
    throw new TypeError("Configuration lobby must be an object");
  }
  return { config, lobbyConfig, baseUrl: response.url || url };
}

export async function createGameSdkFromConfig({ root, configUrl = "./sdk.config.json", lobby, ...options }) {
  try {
    const { config: { gameId, title, roomApiBaseUrl, roomWsUrl, debugEnabled }, lobbyConfig, baseUrl } =
      await readSdkConfig(root, configUrl);
    const { mode, rules, iconUrl } = lobbyConfig;
    return createGameSdk({
      ...options,
      root,
      gameId,
      title: title ?? options.title,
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
    return buildGameSdk({ ...options, root, lobby, debugEnabled: false }, { operation: "读取大厅配置", error });
  }
}
