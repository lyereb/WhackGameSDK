import { normalizeLobbyState, normalizeSettlement } from "./duel-state.js";
import { communityLobbyState, fetchCommunityRoom } from "./community-room.js";

const controls = new Set(["game.join", "round.start", "round.finish", "round.forceEnd", "round.result"]);
const hasId = (value) => typeof value === "string" && value.trim().length > 0;

function validResult(payload) {
  return payload != null &&
    typeof payload === "object" &&
    typeof payload.title === "string" &&
    (payload.message === undefined || typeof payload.message === "string") &&
    (payload.rows === undefined || (Array.isArray(payload.rows) && payload.rows.every((row) =>
      typeof row?.label === "string" &&
      (typeof row.value === "string" || Number.isFinite(row.value)))));
}

export function createSession({
  gameId, game, transport, view, lobby = {}, settlement = {}, appUser, onAppUser, onGuestRequired, onMessage, onError, room, trafficLog,
}) {
  const startedRounds = new Set();
  let phase = "idle";
  let round;
  let connection;
  let pendingLobbyAction;
  let lobbyState = normalizeLobbyState({ players: [null, null] });
  let roomInfo = null;
  let roomRequest;

  function updateLobby(state) {
    if (phase === "destroyed") return false;
    lobbyState = normalizeLobbyState(state);
    view.updateLobby(lobbyState);
    return true;
  }

  async function loadRoom(profile, authToken) {
    const request = new AbortController();
    roomRequest = request;
    const timeout = setTimeout(() => request.abort(), 10000);
    try {
      const info = await fetchCommunityRoom(room, authToken, profile.id, request.signal, trafficLog);
      if (phase === "destroyed" || request.signal.aborted) return;
      updateLobby(communityLobbyState(info, profile.id));
      view.updateRoomBranding({
        title: typeof info.game_info?.game_name === "string" ? info.game_info.game_name : undefined,
        iconUrl: typeof info.game_info?.game_icon === "string" ? info.game_info.game_icon : undefined,
        rules: typeof info.game_rule === "string" ? info.game_rule : undefined,
      });
      roomInfo = info;
      view.setLobbyBusy(false);
    } catch (error) {
      if (phase === "destroyed") return;
      const message = request.signal.aborted ? "房间信息请求超时，请重新打开游戏。"
        : error?.constructor === Error ? error.message : "房间信息加载失败，请重新打开游戏。";
      trafficLog?.write("HTTP 请求失败", { message });
      view.setLobbyError(message);
      report(new Error(message), "fetchRoomInfo");
    } finally {
      clearTimeout(timeout);
      if (roomRequest === request) roomRequest = undefined;
    }
  }

  async function notifyAppUser(profile) {
    try {
      await onAppUser?.(profile);
    } catch (error) {
      report(error, "onAppUser");
    }
  }

  function clearLobbyAction() {
    if (!pendingLobbyAction) return;
    pendingLobbyAction = undefined;
    view.setLobbyBusy(false);
  }

  async function lobbyAction(action) {
    if (phase !== "lobby") return;
    const windowAction = action.type === "minimize" || action.type === "exit";
    const handler = windowAction
      ? (action.type === "minimize" ? lobby.onMinimize : lobby.onExit)
      : lobby.onAction;
    if (!handler || (!windowAction && (pendingLobbyAction || (room && !roomInfo)))) return;

    const request = windowAction ? undefined : {};
    if (request) {
      pendingLobbyAction = request;
      view.setLobbyBusy(true);
    }
    view.setLobbyError("");
    try {
      await handler(action);
    } catch (error) {
      if (phase === "lobby" && (!request || pendingLobbyAction === request)) {
        view.setLobbyError("大厅操作失败，请重试。");
      }
      report(error, "lobbyAction");
    } finally {
      if (request && pendingLobbyAction === request) clearLobbyAction();
    }
  }

  function report(error, operation) {
    try {
      onError?.(error, operation);
    } catch (callbackError) {
      console.error(callbackError);
    }
  }

  function send(type, payload, roundId) {
    if (!hasId(type) || controls.has(type)) {
      throw new TypeError("A custom message type is required");
    }
    if (connection?.status !== "open") {
      throw new Error("The SDK is disconnected");
    }
    const message = { type, gameId, roundId, payload };
    trafficLog?.write("通信发送", message);
    transport.send(message);
  }

  function sendFinish() {
    if (phase !== "waiting" || !round.finish || connection?.status !== "open" ||
        round.lastFinishConnection === connection) {
      return;
    }
    const attempt = connection;
    round.lastFinishConnection = attempt;
    try {
      const message = { type: "round.finish", gameId, roundId: round.id, payload: round.finish };
      trafficLog?.write("通信发送", message);
      transport.send(message);
    } catch (error) {
      if (connection === attempt && phase === "waiting" && round.finish) {
        attempt.finishFailed = true;
        view.setError("结束消息发送失败。");
        view.setConnection(connection.status, true);
      }
      report(error, "sendFinish");
    }
  }

  function stopGame(current, reason) {
    current.controller.abort(reason);
    try {
      game.stop({ roundId: current.id, reason });
    } catch (error) {
      report(error, "stopGame");
    }
  }

  function uploadStatus(current) {
    const { scores, players, localSlot } = current.settlement;
    if (!settlement.onUpload || !players[localSlot] || scores[localSlot] === undefined) return "unavailable";
    if (current.uploading) return "uploading";
    return current.uploadedScore === scores[localSlot] ? "uploaded" : "ready";
  }

  function showSettlement(next) {
    round.settlement = next;
    view.showSettlement(next);
    view.setSettlementUpload(uploadStatus(round));
  }

  async function uploadSettlement() {
    const current = round;
    if (!current?.settlement || current.settlement.status === "closed" || uploadStatus(current) !== "ready") return;
    const { players, localSlot, scores, status } = current.settlement;
    const score = scores[localSlot];
    current.uploading = true;
    view.setSettlementUpload("uploading");
    let failed = false;
    try {
      await settlement.onUpload({ gameId, roundId: current.id, playerId: players[localSlot].id, score, status });
      current.uploadedScore = score;
    } catch (error) {
      failed = true;
      report(error, "uploadSettlement");
    } finally {
      current.uploading = false;
      if (round === current && current.settlement && current.settlement.status !== "closed") {
        view.setSettlementUpload(
          uploadStatus(current), failed && current.settlement.scores[localSlot] === score,
        );
      }
    }
  }

  async function exitSettlement() {
    if (!round?.settlement) return;
    const detail = { gameId, roundId: round.id, status: round.settlement.status };
    enterLobby();
    try {
      await settlement.onExit?.(detail);
    } catch (error) {
      report(error, "exitSettlement");
    }
  }

  function waitForResult(reason, finish) {
    phase = "waiting";
    round.finish = finish;
    stopGame(round, reason);
    if (phase === "waiting") {
      showSettlement({
        status: "waiting", players: round.players, localSlot: round.localSlot, scores: [undefined, undefined],
      });
      sendFinish();
    }
  }

  function startRound({ roundId, payload }) {
    const current = {
      id: roundId, controller: new AbortController(), players: lobbyState.players, localSlot: lobbyState.localSlot,
    };
    startedRounds.add(roundId);
    round = current;
    phase = "playing";
    clearLobbyAction();
    const container = view.showGame();
    const isPlaying = () => phase === "playing" && round === current;
    const finish = (data) => {
      if (!isPlaying()) return false;
      waitForResult("game", { reason: "game", data });
      return true;
    };
    const failed = (error) => {
      if (!isPlaying()) return;
      waitForResult("game-error", { reason: "game-error" });
      report(error, "startGame");
    };
    try {
      Promise.resolve(game.start({
        container, gameId, roundId, payload, signal: current.controller.signal, finish,
        send(type, data) {
          if (!isPlaying()) throw new Error("The round has ended");
          send(type, data, roundId);
        },
      })).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  function applySettlement(next) {
    if (next.status === "waiting" && phase !== "waiting") return;
    const wasPlaying = phase === "playing";
    const nextPhase = next.status === "waiting" ? "waiting" : "result";
    phase = nextPhase;
    round.finish = undefined;
    round.players = next.players;
    clearFinishError();
    if (wasPlaying) stopGame(round, next.status === "closed" ? "server" : "result");
    if (phase === nextPhase) showSettlement(next);
  }

  function receive(message) {
    if (!message || !hasId(message.type) || !hasId(message.gameId)) {
      report(new TypeError("Invalid SDK message"), "receive");
      return;
    }
    if (message.gameId !== gameId) return;

    const { type, roundId, payload } = message;
    if (type === "round.start" || type === "round.forceEnd" || type === "round.result") {
      if (!hasId(roundId)) {
        report(new TypeError("A round message requires roundId"), "receive");
        return;
      }
      if (type === "round.start") {
        if (phase === "lobby" && !startedRounds.has(roundId)) startRound(message);
        return;
      }
      if (roundId !== round?.id || (phase !== "playing" && phase !== "waiting")) return;
      if (type === "round.forceEnd") {
        if (phase === "playing") waitForResult("server");
        else round.finish = undefined;
        clearFinishError();
        return;
      }
      if (payload?.status !== undefined) {
        let next;
        try {
          next = normalizeSettlement(payload, round);
        } catch (error) {
          report(error, "receive");
          return;
        }
        applySettlement(next);
        return;
      }
      if (!validResult(payload)) {
        report(new TypeError("Invalid round result"), "receive");
        return;
      }
      applySettlement({
        status: "finished", players: round.players, localSlot: round.localSlot,
        scores: [undefined, undefined], summary: payload,
      });
      return;
    }

    if (controls.has(type) || (roundId !== undefined && (phase !== "playing" || roundId !== round.id))) {
      return;
    }
    try {
      onMessage?.(message);
    } catch (error) {
      report(error, "onMessage");
    }
  }

  function clearFinishError() {
    if (!connection?.finishFailed) return;
    connection.finishFailed = false;
    view.setError("");
    view.setConnection(connection.status);
  }

  function disconnect() {
    try {
      transport.disconnect();
    } catch (error) {
      report(error, "disconnect");
    }
  }

  function connect() {
    const attempt = { status: "connecting" };
    connection = attempt;
    view.setConnection("connecting");
    view.setError("");

    function close() {
      attempt.status = "closed";
      view.setConnection("closed");
    }

    try {
      transport.connect({
        onStatus(status) {
          trafficLog?.write("连接状态", { status });
          if (connection !== attempt || attempt.status === "closed") return;
          if (status === "closed") {
            close();
          } else if (status === "open" && attempt.status === "connecting") {
            attempt.status = "open";
            try {
              const message = { type: "game.join", gameId };
              trafficLog?.write("通信发送", message);
              transport.send(message);
            } catch (error) {
              if (connection === attempt) {
                close();
                disconnect();
              }
              report(error, "join");
              return;
            }
            if (connection !== attempt || attempt.status === "closed") return;
            view.setConnection("open", attempt.finishFailed);
            sendFinish();
          }
        },
        onMessage(message) {
          trafficLog?.write("通信接收", message);
          if (connection === attempt && attempt.status === "open") receive(message);
        },
        onError(error) {
          trafficLog?.write("通信错误", { message: error?.message ?? "连接错误" });
          if (connection === attempt) report(error, "transport");
        },
      });
    } catch (error) {
      if (connection === attempt) {
        close();
        disconnect();
      }
      report(error, "connect");
    }
  }

  function reconnect() {
    if (connection?.status !== "closed" && !connection?.finishFailed) return false;
    if (connection.status !== "closed") {
      connection = undefined;
      disconnect();
      if (phase === "destroyed") return false;
    }
    connect();
    return true;
  }

  function enterLobby() {
    round = undefined;
    phase = "lobby";
    view.showLobby();
  }

  return {
    start() {
      if (phase !== "idle") throw new Error("An SDK instance can only be started once");
      phase = "lobby";
      view.mount({ reconnect, lobbyAction, uploadSettlement, exitSettlement });
      view.showLobby();
      if (room) view.setLobbyBusy(true);
      if (transport) connect();
      if (phase !== "destroyed") {
        appUser?.start({
          onUser(profile, authToken) {
            if (room) void loadRoom(profile, authToken);
            void notifyAppUser(profile);
          },
          async onGuestRequired() {
            if (room) view.setLobbyError("请在 App 内打开游戏，或通过游客入口登录。");
            try {
              await onGuestRequired?.({ gameId });
            } catch (error) {
              report(error, "onGuestRequired");
            }
          },
          onError(error) {
            if (room) view.setLobbyError("无法读取 App 用户信息，请重新打开游戏。");
            report(error, "queryAppInitInfo");
          },
        });
      }
    },
    reconnect,
    getAppUser() {
      return appUser?.get() ?? null;
    },
    getRoomInfo() {
      return roomInfo;
    },
    updateLobby,
    send(type, payload) {
      send(type, payload);
    },
    destroy() {
      if (phase === "destroyed") return;
      const wasPlaying = phase === "playing";
      phase = "destroyed";
      appUser?.destroy();
      roomRequest?.abort();
      roomInfo = null;
      clearLobbyAction();
      const wasConnected = connection !== undefined;
      connection = undefined;
      if (wasPlaying) stopGame(round, "destroy");
      round = undefined;
      startedRounds.clear();
      if (wasConnected) disconnect();
      view.destroy();
    },
  };
}
