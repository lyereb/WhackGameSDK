import { normalizeLobbyState, normalizeSettlement } from "./duel-state.js";
import {
  applyCommunityRoom, applyRoomApplyEvent, applyRoomUnapplyEvent, communityLobbyState,
  communitySettlementFromResult, fetchCommunityRoom, matchesCommunityRoomEvent, resolveCommunityWsUrl,
  primaryResultRule, resultRuleUnit, RoomConnectionError, RoomNotFoundError, startCommunityRoom, submitCommunityResult,
} from "./community-room.js";
import { createCommunityWimClient } from "./community-wim.js";

const controls = new Set(["game.join", "round.start", "round.finish", "round.forceEnd", "round.result"]);
const hasId = (value) => typeof value === "string" && value.trim().length > 0;
const isReleasedRoomStatus = (status) => status === 254 || status === 255;
const releasedRoomLabel = "房间已经被释放";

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
  gameId, game, transport, view, lobby = {}, settlement = {}, appUser, onAppUser, onGuestRequired, onMessage, onError,
  room, roomWsUrl, startupError, webSocketImpl, trafficLog, countdownSeconds = 3, countdownStepMs = 1000,
}) {
  const startedRounds = new Set();
  let phase = "idle";
  let round;
  let connection;
  let pendingLobbyAction;
  let lobbyState = normalizeLobbyState({ players: [null, null], isHost: !room });
  let roomInfo = null;
  let roomRequest;
  let disconnectedRoomCheck;
  let scoreRequest;
  let roomAuthToken = null;
  let localPlayerId = null;
  let localProfile = null;
  let appUserTimer;
  let roomReleased = false;
  let communityResultReceived = false;
  let wimClient;
  let wimHasJoined = false;

  function updateLobby(state) {
    if (phase === "destroyed") return false;
    lobbyState = normalizeLobbyState(state);
    view.updateLobby(lobbyState);
    return true;
  }

  function applyRoomInfo(info, playerId) {
    if (roomInfo?.status >= 3 && info.status < roomInfo.status) return;
    updateLobby(communityLobbyState(info, playerId));
    view.updateRoomBranding?.({
      title: typeof info.game_info?.game_name === "string" ? info.game_info.game_name : undefined,
      iconUrl: typeof info.game_info?.game_icon === "string" ? info.game_info.game_icon : undefined,
      rules: typeof info.game_rule === "string" ? info.game_rule : undefined,
    });
    roomInfo = info;
    if (isReleasedRoomStatus(info.status)) handleCommunityRoomReleased(info.status);
  }

  async function runRoomRequest(task, timeoutMessage) {
    roomRequest?.abort();
    const request = new AbortController();
    roomRequest = request;
    const timeout = setTimeout(() => request.abort(new RoomConnectionError(timeoutMessage)), 10000);
    try {
      return await task(request.signal);
    } catch (error) {
      if (request.signal.aborted) throw request.signal.reason;
      throw error;
    } finally {
      clearTimeout(timeout);
      if (roomRequest === request) roomRequest = undefined;
    }
  }

  async function refreshRoomSilently() {
    if (!room || !roomAuthToken || !localPlayerId || roomReleased || phase === "destroyed") return;
    try {
      const { info } = await runRoomRequest(
        (signal) => fetchCommunityRoom(room, roomAuthToken, localPlayerId, signal, trafficLog),
        "房间信息刷新超时。",
      );
      if (phase === "destroyed" || roomReleased) return;
      applyRoomInfo(info, localPlayerId);
    } catch (error) {
      if (error instanceof RoomNotFoundError && roomInfo) handleCommunityRoomReleased();
      else if (phase !== "destroyed" && !roomReleased && error?.name !== "AbortError") roomConnectionFailed(error, "fetchRoomInfo");
    }
  }

  function handleCommunityWimEvent({ event, data, message }) {
    if (phase === "destroyed" || roomReleased) return;
    if (event === "game_room_apply") {
      if (!roomInfo) return;
      const nextInfo = applyRoomApplyEvent(roomInfo, data);
      if (nextInfo !== roomInfo) {
        roomInfo = nextInfo;
        if (phase === "lobby") updateLobby(communityLobbyState(roomInfo, localPlayerId));
      }
      return;
    }
    if (event === "game_room_unapply") {
      if (!roomInfo) return;
      const nextInfo = applyRoomUnapplyEvent(roomInfo, data);
      if (nextInfo !== roomInfo) {
        roomInfo = nextInfo;
        if (phase === "lobby") updateLobby(communityLobbyState(roomInfo, localPlayerId));
      }
      return;
    }
    if (event === "game_start") {
      if (phase !== "lobby" || !matchesCommunityRoomEvent(room, data) ||
          startedRounds.has(room.chatRoomId) || roomInfo?.status >= 250) return;
      const isParticipant = lobbyState.players.some((player) => player?.id === localPlayerId);
      if (roomInfo) {
        roomInfo = { ...roomInfo, status: 3 };
        updateLobby(communityLobbyState(roomInfo, localPlayerId));
      }
      if (!isParticipant) {
        startedRounds.add(room.chatRoomId);
        view.showLobbyStarted?.();
        return;
      }
      startRound({
        roundId: room.chatRoomId,
        payload: {
          groupId: room.groupId,
          gameId: room.gameId,
          chatRoomId: room.chatRoomId,
          status: 3,
          roomInfo,
          resultRules: roomInfo?.result_rules ?? [],
          localSlot: lobbyState.localSlot,
          players: lobbyState.players,
        },
      });
      return;
    }
    if (event === "whackgroup:game_pk_result") {
      if (!Number.isInteger(data?.status) || !Array.isArray(data.players) ||
          (data.winner_user_ids != null && !Array.isArray(data.winner_user_ids))) return;
      communityResultReceived = true;
      if (roomInfo) {
        roomInfo = { ...roomInfo, status: data.status };
        updateLobby(communityLobbyState(roomInfo, localPlayerId));
      }
      const incompleteResult = phase === "result" && round.settlement?.status === "finished" &&
        round.settlement.scores.includes(undefined);
      if (phase === "playing" || phase === "waiting" || incompleteResult) {
        const next = communitySettlementFromResult(data, round, roomInfo?.result_rules);
        if (!incompleteResult) applySettlement(next);
        else if (next.status === "finished" && !next.scores.includes(undefined)) showSettlement(next);
      }
      return;
    }
    try {
      onMessage?.({
        type: event,
        gameId,
        roundId: phase === "playing" ? round?.id : undefined,
        payload: data,
        senderId: message?.sender_id !== undefined && message?.sender_id !== null
          ? String(message.sender_id)
          : undefined,
      });
    } catch (error) {
      report(error, "onMessage");
    }
  }

  function handleCommunityRoomReleased(status = 254) {
    if (phase === "destroyed" || roomReleased) return;
    roomReleased = true;
    roomRequest?.abort();
    disconnectedRoomCheck?.abort();
    if (!transport) view.setConnection("closed", false);
    wimClient?.disconnect();
    trafficLog?.write(releasedRoomLabel, { room_id: room.chatRoomId, status });
    clearLobbyAction();
    if (roomInfo) {
      roomInfo = { ...roomInfo, status, locked: true };
      updateLobby(communityLobbyState(roomInfo, localPlayerId));
    }
    if (phase === "lobby") {
      view.setLobbyError(releasedRoomLabel);
      view.setLobbyBusy(true, releasedRoomLabel);
      view.showRoomReleased?.();
    } else if (phase === "playing" || phase === "waiting") {
      applySettlement({
        status: "closed",
        players: round.players,
        localSlot: round.localSlot,
        scores: [undefined, undefined],
      });
    }
  }

  async function checkRoomAfterWimClose(connectionError) {
    const request = new AbortController();
    disconnectedRoomCheck = request;
    const timeout = setTimeout(() => request.abort(), 5000);
    view.setConnection("closed", false);
    view.setLobbyBusy(true, "正在确认房间状态");
    try {
      const { info } = await fetchCommunityRoom(room, roomAuthToken, localPlayerId, request.signal, trafficLog);
      if (isReleasedRoomStatus(info.status)) handleCommunityRoomReleased(info.status);
    } catch (error) {
      if (error instanceof RoomNotFoundError) handleCommunityRoomReleased();
    } finally {
      clearTimeout(timeout);
      disconnectedRoomCheck = undefined;
    }
    if (phase === "lobby" && !roomReleased) {
      view.setConnection("closed", true);
      view.setLobbyBusy(true, "服务器已断开，请重新连接");
      roomConnectionFailed(connectionError, "connectWim");
    }
  }

  function connectCommunityWim(wimToken) {
    if (transport || !room || roomReleased || phase === "destroyed") return;
    if (!wimToken) {
      view.setLobbyBusy(true, "缺少 WIM 登录凭证，请重新连接");
      view.setConnection("closed", true);
      roomConnectionFailed(new Error("房间信息缺少 WIM 登录凭证（user.wim.token）。"), "connectWim");
      return;
    }
    try {
      const wsUrl = roomWsUrl ?? resolveCommunityWsUrl(room);
      wimClient ??= createCommunityWimClient({
        url: wsUrl,
        roomId: room.chatRoomId,
        playerId: localPlayerId,
        WebSocketImpl: webSocketImpl,
        log: trafficLog,
        onStatus(status, error) {
          if (phase === "destroyed") return;
          if (status === "closed" && (roomReleased || wimClient?.released || communityResultReceived)) {
            view.setConnection("closed", false);
            return;
          }
          if (status === "closed" && error && phase === "lobby" && wimHasJoined) {
            void checkRoomAfterWimClose(error);
            return;
          }
          view.setConnection(status);
          if (phase === "lobby") view.setLobbyBusy(status !== "open", status === "closed"
            ? "服务器已断开，请重新连接" : "正在连接服务器");
          if (error) roomConnectionFailed(error, "connectWim");
          if (status === "open") view.clearConnectionFailure?.();
        },
        onJoined() {
          if (phase === "destroyed" || roomReleased) return;
          if (wimHasJoined) void refreshRoomSilently();
          else wimHasJoined = true;
        },
        onEvent: handleCommunityWimEvent,
        onReleased: handleCommunityRoomReleased,
        onError(error) {
          if (phase === "destroyed") return;
          trafficLog?.write("WIM 消息错误", { message: error.message });
          report(error, "wim");
        },
      });
      wimClient.connect(wimToken);
    } catch (error) {
      view.setLobbyBusy(true, "服务器连接失败，请重新连接");
      view.setConnection("closed", false);
      roomConnectionFailed(error, "connectWim");
    }
  }

  async function loadRoom(profile, authToken) {
    localProfile = profile;
    localPlayerId = profile.id;
    roomAuthToken = authToken || null;
    if (!transport) {
      view.setLobbyBusy(true, "正在获取房间信息");
      view.setConnection("connecting");
    }
    try {
      const { info, wimToken } = await runRoomRequest(
        (signal) => fetchCommunityRoom(room, authToken, profile.id, signal, trafficLog),
        "房间信息请求超时，请重新打开游戏。",
      );
      if (phase === "destroyed" || roomReleased) return;
      applyRoomInfo(info, profile.id);
      if (roomReleased) return;
      view.setLobbyBusy(false);
      if (info.status !== 250 || wimClient) {
        connectCommunityWim(wimToken);
        return;
      }
      if (!transport) view.setConnection("open");
    } catch (error) {
      if (phase === "destroyed" || roomReleased || error?.name === "AbortError") return;
      if (error instanceof RoomNotFoundError && roomInfo) {
        handleCommunityRoomReleased();
        return;
      }
      if (!transport) {
        view.setLobbyBusy(true, "无法获取房间信息，请重新连接");
        view.setConnection("closed", Boolean(authToken));
      }
      roomConnectionFailed(error, "fetchRoomInfo");
    }
  }

  async function communityLobbyAction(action) {
    if (!roomInfo || !localPlayerId || roomReleased) return;
    if (action.type === "join") {
      if (!lobbyState.canJoin || (action.slot !== 0 && action.slot !== 1) || lobbyState.players[action.slot]) return;
      await runRoomRequest(
        (signal) => applyCommunityRoom(room, roomAuthToken, {
          index: action.slot + 1, status: 1, isNpc: false, playerId: localPlayerId,
        }, signal, trafficLog),
        "报名请求超时，请重试。",
      );
      if (phase !== "lobby" || roomReleased) return;
      if (wimClient?.joined) {
        roomInfo = applyRoomApplyEvent(roomInfo, {
          user: {
            user_id: localPlayerId,
            nick_name: localProfile?.nickname || undefined,
            head_img: localProfile?.avatarUrl || undefined,
          },
          index: action.slot + 1,
          is_npc: false,
        });
        updateLobby(communityLobbyState(roomInfo, localPlayerId));
        return;
      }
    } else if (action.type === "ready") {
      const seatedSlot = lobbyState.players.findIndex((player) => player?.id === localPlayerId);
      if (seatedSlot === -1 || !lobbyState.canReady) return;
      if (lobbyState.isHost && lobbyState.ready) return;
      const nextStatus = lobbyState.ready ? 0 : 1;
      await runRoomRequest(
        (signal) => applyCommunityRoom(room, roomAuthToken, {
          index: seatedSlot + 1, status: nextStatus, isNpc: false, playerId: localPlayerId,
        }, signal, trafficLog),
        nextStatus === 1 ? "报名请求超时，请重试。" : "取消报名请求超时，请重试。",
      );
      if (phase !== "lobby" || roomReleased) return;
      if (wimClient?.joined) {
        roomInfo = nextStatus === 0
          ? applyRoomUnapplyEvent(roomInfo, { user: { user_id: localPlayerId } })
          : applyRoomApplyEvent(roomInfo, {
            user: {
              user_id: localPlayerId,
              nick_name: localProfile?.nickname || undefined,
              head_img: localProfile?.avatarUrl || undefined,
            },
            index: seatedSlot + 1,
            is_npc: false,
          });
        updateLobby(communityLobbyState(roomInfo, localPlayerId));
        return;
      }
    } else if (action.type === "start") {
      if (!lobbyState.isHost || !lobbyState.canStart || !lobbyState.players.every(Boolean)) return;
      await runRoomRequest(
        (signal) => startCommunityRoom(room, roomAuthToken, signal, trafficLog),
        "开始游戏请求超时，请重试。",
      );
      if (phase !== "lobby" || roomReleased || wimClient?.joined) return;
    } else {
      return;
    }
    if (phase !== "lobby" || roomReleased) return;
    const { info } = await runRoomRequest(
      (signal) => fetchCommunityRoom(room, roomAuthToken, localPlayerId, signal, trafficLog),
      "房间信息刷新超时，请稍后重试。",
    );
    if (phase === "lobby" && !roomReleased) applyRoomInfo(info, localPlayerId);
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
    view.setLobbyBusy(Boolean(wimClient && !wimClient.joined), wimClient?.status === "closed"
      ? "服务器已断开，请重新连接" : "正在连接服务器");
  }

  function lobbyBlockReason(action, handler, windowAction, useCommunityHandler) {
    if (!handler) return action.type === "exit" ? "当前环境无法关闭游戏" : "当前大厅暂不可操作";
    if (windowAction) return "";
    if (pendingLobbyAction) return "正在处理，请稍候";
    if (roomReleased) return releasedRoomLabel;
    if (room && !roomInfo) return "房间信息尚未就绪";
    if (useCommunityHandler && wimClient && !wimClient.joined) return "聊天室尚未连接";
    if (action.type === "start") {
      if (!lobbyState.isHost) return "只有房主可以开始对战";
      if (!lobbyState.players.every(Boolean)) return "等待玩家加入";
      if (!lobbyState.canStart) return "当前无法开始对战";
    }
    if (action.type === "ready" && lobbyState.isHost && lobbyState.ready && !lobbyState.canReady) return "房主不能取消报名";
    return "";
  }

  async function inspectAppUser() {
    const result = await appUser?.inspect?.();
    if (phase === "destroyed") return;
    if (result) trafficLog?.write(result.ok ? "JSQueryInitInfo 调用成功" : "JSQueryInitInfo 调用失败", result);
    if (!result?.ok) view.showToast?.(result?.message ?? "当前无法读取 App 登录信息");
  }

  function scanBridges() {
    const result = appUser?.scanBridges?.();
    if (result) trafficLog?.write(result.bridges.length ? "原生桥扫描结果" : "未发现原生桥对象", result);
    if (!result?.bridges.length) view.showToast?.("未发现原生桥对象");
  }

  function seatedCancelSlot() {
    if (!room || lobby.onAction || roomReleased || !roomInfo || !localPlayerId || !roomAuthToken) return -1;
    if (lobbyState.isHost || !lobbyState.ready || !lobbyState.canReady) return -1;
    return lobbyState.players.findIndex((player) => player?.id === localPlayerId);
  }

  async function lobbyAction(action) {
    if (phase !== "lobby") return;
    const windowAction = action.type === "minimize" || action.type === "exit";
    const useCommunityHandler = !windowAction && !lobby.onAction && Boolean(room);
    const handler = windowAction
      ? (action.type === "minimize" ? lobby.onMinimize : lobby.onExit)
      : (lobby.onAction ?? (room ? communityLobbyAction : undefined));
    const blocked = lobbyBlockReason(action, handler, windowAction, useCommunityHandler);
    if (blocked) {
      view.showToast?.(blocked);
      return;
    }

    const cancelSlotBeforeExit = action.type === "exit" ? seatedCancelSlot() : -1;
    if (cancelSlotBeforeExit !== -1 && pendingLobbyAction) {
      view.showToast?.("正在处理，请稍候");
      return;
    }

    const request = !windowAction || cancelSlotBeforeExit !== -1 ? {} : undefined;
    if (request) {
      pendingLobbyAction = request;
      view.setLobbyBusy(true, cancelSlotBeforeExit !== -1 ? "正在取消报名" : undefined);
    }
    view.setLobbyError("");
    let cancellingBeforeExit = false;
    try {
      if (cancelSlotBeforeExit !== -1) {
        cancellingBeforeExit = true;
        try {
          await runRoomRequest(
            (signal) => applyCommunityRoom(room, roomAuthToken, {
              index: cancelSlotBeforeExit + 1, status: 0, isNpc: false, playerId: localPlayerId,
            }, signal, trafficLog),
            "取消报名请求超时，请重试。",
          );
          if (phase !== "lobby") return;
          if (!roomReleased) {
            roomInfo = applyRoomUnapplyEvent(roomInfo, { user: { user_id: localPlayerId } });
            updateLobby(communityLobbyState(roomInfo, localPlayerId));
          }
        } catch (error) {
          if (error instanceof RoomNotFoundError) {
            handleCommunityRoomReleased();
          } else {
            throw error;
          }
        }
        cancellingBeforeExit = false;
      }
      const detail = action.type === "minimize" ? { ...action, status: Number(lobbyState.ready) } : action;
      if (await handler(detail) === false && phase === "lobby") {
        const message = action.type === "minimize" ? "当前无法最小化游戏" :
          action.type === "exit" ? "当前无法关闭游戏" : "当前无法完成此操作";
        view.showToast?.(message);
      }
    } catch (error) {
      const communityError = useCommunityHandler || cancellingBeforeExit;
      if (communityError && error?.name === "AbortError") return;
      if (phase === "lobby" && (!request || pendingLobbyAction === request)) {
        if (communityError && error instanceof RoomConnectionError) {
          roomConnectionFailed(error, "lobbyAction");
          view.showToast?.(error.message);
          return;
        }
        let message = "大厅操作失败，请重试。";
        if (communityError && error?.constructor === Error && error.message) message = error.message;
        else if (action.type === "exit") message = "关闭游戏失败，请重试";
        else if (action.type === "minimize") message = "最小化失败，请重试";
        if (communityError) trafficLog?.write("HTTP 请求失败", { message });
        view.setLobbyError(message);
        view.showToast?.(message);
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

  function roomConnectionFailed(error, operation) {
    if (roomReleased || disconnectedRoomCheck) return;
    trafficLog?.write("服务器连接失败", { operation, message: error?.message ?? "未知错误" });
    view.showConnectionFailure?.();
    report(error, operation);
  }

  function send(type, payload, roundId) {
    if (!hasId(type) || controls.has(type)) {
      throw new TypeError("A custom message type is required");
    }
    if (!transport && room) {
      if (!wimClient?.joined || roomReleased) {
        throw new Error("The SDK is disconnected");
      }
      wimClient.sendEvent(type, payload);
      return;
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

  async function sendCommunityFinish(refreshRules = false) {
    const current = round;
    const pending = current?.communityFinish;
    const waiting = () => round === current && phase === "waiting" && !roomReleased;
    if (!waiting() || !pending || scoreRequest) {
      if (refreshRules) view.showToast?.(scoreRequest ? "正在提交成绩，请稍候" : "当前没有待提交的成绩");
      return;
    }
    const request = new AbortController();
    scoreRequest = request;
    const timeout = setTimeout(() => request.abort(), 10000);
    view.setCommunitySubmission?.("submitting");
    try {
      let rules = roomInfo?.result_rules;
      if (refreshRules && (!Array.isArray(rules) || !rules.length)) {
        const { info } = await fetchCommunityRoom(room, roomAuthToken, localPlayerId, request.signal, trafficLog);
        if (!waiting()) return;
        roomInfo = info;
        rules = info.result_rules;
      }
      await submitCommunityResult(room, roomAuthToken, rules, pending.scores, request.signal, trafficLog);
      if (!waiting()) return;
      current.communityFinish = undefined;
      const rule = primaryResultRule(rules);
      const scores = [undefined, undefined];
      scores[current.localSlot] = pending.scores.find((item) => item.type === rule?.rule_code)?.score;
      showSettlement({ ...current.settlement, scores, scoreRuleCode: rule?.rule_code, scoreUnit: resultRuleUnit(rule) });
    } catch (error) {
      if (!waiting()) return;
      const message = request.signal.aborted ? "成绩提交超时，请重试。" : error?.message ?? "成绩提交失败。";
      view.setCommunitySubmission?.("failed", message);
      if (request.signal.aborted || error instanceof RoomConnectionError) {
        roomConnectionFailed(new Error(message), "submitCommunityResult");
      } else report(new Error(message), "submitCommunityResult");
      if (refreshRules) view.showToast?.(message);
    } finally {
      clearTimeout(timeout);
      if (scoreRequest === request) scoreRequest = undefined;
    }
  }

  function stopGame(current, reason) {
    current.controller.abort(reason);
    view.hideCountdown?.();
    if (!current.prepared && !current.started) return;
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
    const state = current?.settlement && current.settlement.status !== "closed" ? uploadStatus(current) : "unavailable";
    if (state !== "ready") {
      view.showToast?.(state === "uploading" ? "正在上传成绩，请稍候" : state === "uploaded" ? "成绩已上传" :
        "成绩尚未就绪");
      return;
    }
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
      if (round === current) view.showToast?.("上传失败，请重试");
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
      if (await settlement.onExit?.(detail) === false && phase === "lobby") view.showToast?.("当前无法关闭游戏");
    } catch (error) {
      report(error, "exitSettlement");
      if (phase === "lobby") view.showToast?.("关闭游戏失败，请重试");
    }
  }

  function waitForResult(reason, finish) {
    phase = "waiting";
    const communityFinish = room && !transport && reason === "game";
    if (communityFinish) round.communityFinish = { scores: finish.data?.scores };
    else round.finish = finish;
    stopGame(round, reason);
    if (phase === "waiting") {
      const rule = communityFinish ? primaryResultRule(roomInfo?.result_rules) : undefined;
      const reported = round.communityFinish?.scores;
      const score = Array.isArray(reported) ? reported.find((item) => item?.type === rule?.rule_code)?.score : undefined;
      const scores = [undefined, undefined];
      if (Number.isFinite(score)) scores[round.localSlot] = score;
      showSettlement({
        status: "waiting", players: round.players, localSlot: round.localSlot, scores,
        scoreRuleCode: rule?.rule_code, scoreUnit: resultRuleUnit(rule),
      });
      if (communityFinish) void sendCommunityFinish();
      else sendFinish();
    }
  }

  function runCountdown(current) {
    if (typeof view.showCountdown !== "function" || countdownSeconds <= 0) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let remaining = countdownSeconds;
      let timer;
      const done = (completed) => {
        clearTimeout(timer);
        current.controller.signal.removeEventListener("abort", onAbort);
        view.hideCountdown?.();
        resolve(completed);
      };
      const onAbort = () => done(false);
      if (current.controller.signal.aborted || phase !== "playing" || round !== current) {
        done(false);
        return;
      }
      current.controller.signal.addEventListener("abort", onAbort, { once: true });
      const tick = () => {
        if (current.controller.signal.aborted || phase !== "playing" || round !== current) {
          done(false);
          return;
        }
        view.showCountdown(remaining);
        remaining -= 1;
        timer = setTimeout(() => {
          if (remaining > 0) tick();
          else done(true);
        }, countdownStepMs);
      };
      tick();
    });
  }

  function startRound({ roundId, payload }) {
    const current = {
      id: roundId,
      controller: new AbortController(),
      players: lobbyState.players,
      localSlot: lobbyState.localSlot,
      prepared: false,
      started: false,
    };
    startedRounds.add(roundId);
    round = current;
    phase = "playing";
    clearLobbyAction();
    const isPlaying = () => phase === "playing" && round === current;
    const finish = (data) => {
      if (!isPlaying() || !current.started) return false;
      waitForResult("game", { reason: "game", data });
      return true;
    };
    const failed = (error, operation = "startGame") => {
      if (!isPlaying()) return;
      waitForResult("game-error", { reason: "game-error" });
      report(error, operation);
    };
    const launchStart = (container) => {
      if (!isPlaying()) return;
      current.started = true;
      try {
        Promise.resolve(game.start({
          container, gameId, roundId, payload, signal: current.controller.signal, finish,
          send(type, data) {
            if (!isPlaying() || !current.started) throw new Error("The round has ended");
            send(type, data, roundId);
          },
        })).catch((error) => failed(error, "startGame"));
      } catch (error) {
        failed(error, "startGame");
      }
    };

    if (typeof game.prepare === "function") {
      const container = view.showGame();
      current.prepared = true;
      void (async () => {
        try {
          await game.prepare({ container, gameId, roundId, payload, signal: current.controller.signal });
        } catch (error) {
          failed(error, "prepareGame");
          return;
        }
        if (!isPlaying()) return;
        const completed = await runCountdown(current);
        if (completed && isPlaying()) launchStart(container);
      })();
      return;
    }

    if (typeof view.showCountdown === "function" && countdownSeconds > 0) {
      void runCountdown(current).then((completed) => {
        if (!completed || !isPlaying()) return;
        launchStart(view.showGame());
      });
      return;
    }

    launchStart(view.showGame());
  }

  function applySettlement(next) {
    if (next.status === "waiting" && phase !== "waiting") return;
    const wasPlaying = phase === "playing";
    const nextPhase = next.status === "waiting" ? "waiting" : "result";
    phase = nextPhase;
    round.finish = undefined;
    if (nextPhase === "result") scoreRequest?.abort();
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
    if (transport) {
      if (connection?.status !== "closed" && !connection?.finishFailed) return false;
      if (connection.status !== "closed") {
        connection = undefined;
        disconnect();
        if (phase === "destroyed") return false;
      }
      connect();
      return true;
    }
    if (!room || roomReleased || communityResultReceived || roomRequest || disconnectedRoomCheck || !localProfile || !roomAuthToken) return false;
    const canRetry = wimClient ? wimClient.status === "closed" : phase === "lobby" && roomInfo?.status !== 250;
    if (!canRetry) return false;
    void loadRoom(localProfile, roomAuthToken);
    return true;
  }

  function enterLobby() {
    scoreRequest?.abort();
    round = undefined;
    phase = "lobby";
    view.showLobby();
  }

  return {
    start() {
      if (phase !== "idle") throw new Error("An SDK instance can only be started once");
      phase = "lobby";
      view.mount({ reconnect, lobbyAction, exitSettlement, inspectAppUser, scanBridges,
        uploadSettlement: settlement.onUpload ? uploadSettlement : undefined,
        retryCommunitySubmission: room && !transport ? () => sendCommunityFinish(true) : undefined,
      });
      view.showLobby();
      if (startupError) {
        view.setLobbyBusy(true, "服务器连接失败");
        view.setConnection("closed", false);
        roomConnectionFailed(startupError.error, startupError.operation);
        return;
      }
      if (room) view.setLobbyBusy(true, "正在读取 App 登录信息");
      if (transport) connect();
      if (phase !== "destroyed") {
        if (room && appUser) {
          appUserTimer = setTimeout(() => {
            if (!transport) {
              view.setLobbyBusy(true, "等待 App 登录信息超时");
              view.setConnection("closed", false);
            }
            roomConnectionFailed(new Error("等待 App 登录信息超时。"), "读取 App 登录信息");
          }, 10000);
        }
        appUser?.start({
          onUser(profile, authToken) {
            clearTimeout(appUserTimer);
            if (room) void loadRoom(profile, authToken);
            void notifyAppUser(profile);
          },
          async onGuestRequired() {
            clearTimeout(appUserTimer);
            if (room) {
              view.setLobbyBusy(true, "请从 App 的房间卡片进入");
              if (!transport) view.setConnection("closed", false);
              roomConnectionFailed(new Error("缺少 App 登录信息，请从 App 的房间卡片进入。"), "读取 App 登录信息");
            }
            try {
              await onGuestRequired?.({ gameId });
            } catch (error) {
              report(error, "onGuestRequired");
            }
          },
          onError(error) {
            clearTimeout(appUserTimer);
            if (room) {
              view.setLobbyBusy(true, "无法读取 App 登录信息");
              if (!transport) view.setConnection("closed", false);
              roomConnectionFailed(error, "queryAppInitInfo");
            } else report(error, "queryAppInitInfo");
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
      clearTimeout(appUserTimer);
      appUser?.destroy();
      roomRequest?.abort();
      disconnectedRoomCheck?.abort();
      scoreRequest?.abort();
      const activeWim = wimClient;
      wimClient = undefined;
      activeWim?.disconnect();
      roomInfo = null;
      roomAuthToken = null;
      localPlayerId = null;
      localProfile = null;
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
