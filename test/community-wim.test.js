import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { readCommunityRoom, resolveCommunityWsUrl } from "../src/community-room.js";
import { createCommunityWimClient } from "../src/community-wim.js";
import { createSession } from "../src/session.js";
import { createTrafficLog } from "../src/traffic-log.js";

function createFakeWebSocketClass() {
  const sockets = [];
  class FakeWebSocket extends EventTarget {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = FakeWebSocket.CLOSED;
      this.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "", wasClean: false }));
    }
    receive(payload) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
    }
  }
  return { FakeWebSocket, sockets };
}

test("resolveCommunityWsUrl derives ws/wss from room endpoint and validates explicit roomWsUrl", () => {
  const httpsRoom = readCommunityRoom(
    "https://game.example.com/index.html?group_id=10001&game_id=12&id=G_123456",
    "https://api.example.com",
  );
  assert.equal(resolveCommunityWsUrl(httpsRoom).href, "wss://api.example.com/ws");
  const testRoom = readCommunityRoom(
    "https://game.example.com/?group_id=0&game_id=12&id=G_123456", "https://api-test.whackgroup.com",
  );
  assert.equal(resolveCommunityWsUrl(testRoom).href, "wss://api-test.whackgroup.com/im/ws");
  assert.equal(
    resolveCommunityWsUrl(httpsRoom, "wss://wim.example.com/ws", "https://game.example.com/").href,
    "wss://wim.example.com/ws",
  );
  assert.throws(
    () => resolveCommunityWsUrl(httpsRoom, "ws://wim.example.com:13001/ws", "https://game.example.com/"),
    /requires WSS/,
  );
  assert.equal(
    resolveCommunityWsUrl(httpsRoom, "ws://127.0.0.1:13001/ws", "https://game.example.com/").href,
    "ws://127.0.0.1:13001/ws",
  );
  const httpRoom = readCommunityRoom("http://127.0.0.1:4173/?group_id=0&game_id=12&id=G_123456");
  assert.equal(
    resolveCommunityWsUrl(httpRoom, "ws://test-wim.internal:13001/ws", "http://127.0.0.1:4173/").href,
    "ws://test-wim.internal:13001/ws",
  );
  assert.throws(() => resolveCommunityWsUrl(httpRoom, "https://wim.example.com/ws"), /ws: or wss:/);
});

test("WIM client joins room after connection.ready, parses nested events, and sends room.leave on disconnect", () => {
  const { FakeWebSocket, sockets } = createFakeWebSocketClass();
  const statuses = [];
  const events = [];
  const log = createTrafficLog();
  let diagnostics;
  log.subscribe((value) => { diagnostics = value; });
  let joined = 0;
  let released = 0;

  const client = createCommunityWimClient({
    url: "wss://wim.example.com/ws",
    roomId: "G_123456",
    playerId: "20001",
    WebSocketImpl: FakeWebSocket,
    log,
    onStatus: (status) => statuses.push(status),
    onJoined: () => { joined += 1; },
    onEvent: (event) => events.push(event),
    onReleased: () => { released += 1; },
    onError: assert.fail,
  });

  client.connect("wim-secret-jwt");
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, "wss://wim.example.com/ws?token=wim-secret-jwt");
  assert.deepEqual(statuses, ["connecting"]);
  sockets[0].dispatchEvent(new Event("open"));

  sockets[0].receive({ type: "connection.ready", payload: { user_id: 20001 } });
  assert.deepEqual(sockets[0].sent, [{ type: "room.join", payload: { room_id: "G_123456" } }]);

  sockets[0].receive({ type: "room.joined", payload: { room_id: "G_123456" } });
  assert.equal(joined, 1);
  assert.equal(client.joined, true);
  assert.deepEqual(statuses, ["connecting", "open"]);

  // Message for another room is ignored.
  sockets[0].receive({
    type: "message.created",
    payload: {
      message: {
        room_id: "G_OTHER",
        content: JSON.stringify({ event: "game_room_apply", data: JSON.stringify({ index: 2, user: { user_id: 20002 } }) }),
      },
    },
  });
  assert.equal(events.length, 0);

  // Double-encoded JSON message for this room is decoded cleanly.
  sockets[0].receive({
    type: "message.created",
    payload: {
      message: {
        id: "m-1",
        room_id: "G_123456",
        sender_id: 20001,
        message_type: "custom",
        content: JSON.stringify({
          event: "game_room_apply",
          data: JSON.stringify({ user: { user_id: 20002, nick_name: "用户A" }, index: 2, is_npc: false }),
        }),
      },
    },
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "game_room_apply");
  assert.deepEqual(events[0].data, { user: { user_id: 20002, nick_name: "用户A" }, index: 2, is_npc: false });

  client.disconnect();
  assert.deepEqual(sockets[0].sent.at(-1), { type: "room.leave", payload: { room_id: "G_123456" } });
  assert.equal(client.status, "closed");
  assert.equal(released, 0);
  assert.match(diagnostics, /WIM WebSocket 握手成功 #1[\s\S]+"stage": "waiting_ready"/);
  assert.match(diagnostics, /WIM 发送 #1[\s\S]+"stage": "joining_room"[\s\S]+"type": "room.join"/);
  assert.match(diagnostics, /WIM 接收 #1[\s\S]+"type": "room.joined"[\s\S]+"status": "open"/);

  assert.equal(client.connect("wim-secret-jwt"), true);
  sockets[1].dispatchEvent(Object.assign(new Event("close"), {
    code: 4001, reason: "expired wim-secret-jwt", wasClean: true,
  }));
  assert.equal(client.status, "closed");
  assert.match(diagnostics, /WIM 连接 #2[\s\S]+WIM WebSocket 关闭 #2[\s\S]+"code": 4001/);
  assert.match(diagnostics, /"reason": "expired \[已隐藏\]",\s+"was_clean": true/);
  assert.doesNotMatch(diagnostics, /wim-secret-jwt|\?token=/);
});

test("community session connects to WIM after room info, syncs live events, reconnects, and handles release", async (t) => {
  const { FakeWebSocket, sockets } = createFakeWebSocketClass();
  let roomInfoCalls = 0;
  let players = [{ index: 1, status: 1, user: { user_id: 20001, nick_name: "房主" } }];
  const server = createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    if (request.url === "/games/room/info") {
      roomInfoCalls += 1;
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        code: 0,
        msg: "",
        data: {
          group_id: 10001,
          game_id: 12,
          chat_room_id: "G_123456",
          status: 1,
          locked: false,
          creator: { user_id: 20001, nick_name: "房主" },
          user: { user_id: 20001, wim: { token: `room-wim-${roomInfoCalls}`, expires_in: 7200 } },
          players,
          game_info: { game_name: "猜猜乐" },
          game_rule: "规则",
          result_rules: [{ rule_code: "TIME", priority_weight: 1, result_direction: 1 }],
        },
      }));
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const origin = `http://127.0.0.1:${server.address().port}`;
  const room = readCommunityRoom(`${origin}/?group_id=10001&game_id=12&id=G_123456`);
  const screen = {};
  const started = [];
  const stopped = [];
  let appCallbacks;
  const session = createSession({
    gameId: "12",
    room,
    roomWsUrl: new URL("ws://127.0.0.1:13001/ws"),
    explicitRoomWsUrl: true,
    webSocketImpl: FakeWebSocket,
    game: {
      start(context) { started.push(context); },
      stop(detail) { stopped.push(detail); },
    },
    appUser: {
      start(callbacks) { appCallbacks = callbacks; },
      get() { return { id: "20001", nickname: "房主", avatarUrl: "" }; },
      destroy() {},
    },
    view: {
      mount(actions) { screen.actions = actions; },
      setConnection(state, canRetry) { screen.connection = state; screen.canRetry = canRetry; },
      setError(message) { screen.error = message; },
      showLobby() { screen.phase = "lobby"; },
      updateLobby(state) { screen.lobby = state; },
      updateRoomBranding() {},
      setLobbyBusy(busy) { screen.lobbyBusy = busy; },
      setLobbyError(message) { screen.lobbyError = message; },
      showConnectionFailure() { screen.connectionFailures = (screen.connectionFailures ?? 0) + 1; },
      showRoomReleased() { screen.releasedNotice = true; },
      showGame() { screen.phase = "playing"; return {}; },
      showSettlement(result) {
        screen.phase = result.status === "waiting" ? "waiting" : "result";
        screen.settlement = result;
      },
      setSettlementUpload() {},
      destroy() { screen.phase = "destroyed"; },
    },
  });

  session.start();
  appCallbacks.onUser({ id: "20001", nickname: "房主", avatarUrl: "" }, "auth-jwt");
  await new Promise((resolve) => setTimeout(resolve, 40));

  // Room info loaded first, then WIM WebSocket connected automatically.
  assert.equal(roomInfoCalls, 1);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, "ws://127.0.0.1:13001/ws?token=room-wim-1");
  assert.deepEqual(session.getRoomInfo().user.wim, { expires_in: 7200 });
  assert.equal(screen.connection, "connecting");
  assert.equal(screen.lobby.canStart, false);

  sockets[0].receive({ type: "connection.ready", payload: { user_id: 20001 } });
  sockets[0].receive({ type: "room.joined", payload: { room_id: "G_123456" } });
  assert.equal(screen.connection, "open");

  // Live apply event fills seat 2 -> host start button becomes enabled immediately.
  sockets[0].receive({
    type: "message.created",
    payload: {
      message: {
        room_id: "G_123456",
        content: JSON.stringify({
          event: "game_room_apply",
          data: JSON.stringify({ user: { user_id: 20002, nick_name: "对手" }, index: 2, is_npc: false }),
        }),
      },
    },
  });
  assert.equal(screen.lobby.players[1].id, "20002");
  assert.equal(screen.lobby.players[1].name, "对手");
  assert.equal(screen.lobby.canStart, true);

  // Live unapply event clears seat 2 -> host start button disables again.
  sockets[0].receive({
    type: "message.created",
    payload: {
      message: {
        room_id: "G_123456",
        content: JSON.stringify({
          event: "game_room_unapply",
          data: JSON.stringify({ user: { user_id: 20002 } }),
        }),
      },
    },
  });
  assert.equal(screen.lobby.players[1], null);
  assert.equal(screen.lobby.canStart, false);

  // Reconnect gets a fresh token before dialing and refreshes the room after joining again.
  players = [
    { index: 1, status: 1, user: { user_id: 20001, nick_name: "房主" } },
    { index: 2, status: 1, user: { user_id: 20002, nick_name: "对手" } },
  ];
  sockets[0].close();
  assert.equal(screen.connection, "closed");
  assert.equal(screen.canRetry, false);
  assert.equal(session.reconnect(), false);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(screen.canRetry, true);
  assert.equal(screen.connectionFailures, 1);
  assert.equal(session.reconnect(), true);
  assert.equal(session.reconnect(), false);
  assert.equal(sockets.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].url, "ws://127.0.0.1:13001/ws?token=room-wim-3");
  sockets[1].receive({ type: "connection.ready", payload: { user_id: 20001 } });
  sockets[1].receive({ type: "room.joined", payload: { room_id: "G_123456" } });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(roomInfoCalls, 4);
  assert.equal(screen.lobby.players[1].id, "20002");
  assert.equal(screen.lobby.canStart, true);

  // game_start event enters game gameplay.
  sockets[1].receive({
    type: "message.created",
    payload: {
      message: {
        room_id: "G_123456",
        content: JSON.stringify({
          event: "game_start",
          data: JSON.stringify({ group_id: 10001, game_id: 12, chat_room_id: "G_123456", status: 3 }),
        }),
      },
    },
  });
  assert.equal(screen.phase, "playing");
  assert.equal(started.length, 1);
  assert.equal(started[0].roundId, "G_123456");

  // whackgroup:game_pk_result stops game and renders duel settlement.
  sockets[1].receive({
    type: "message.created",
    payload: {
      message: {
        room_id: "G_123456",
        content: JSON.stringify({
          event: "whackgroup:game_pk_result",
          data: JSON.stringify({
            status: 250,
            winner_user_ids: [20001],
            players: [
              { user_id: 20001, scores: [{ user_id: 20001, type: "TIME", score: 12500 }] },
              { user_id: 20002, scores: [{ user_id: 20002, type: "TIME", score: 13800 }] },
            ],
          }),
        }),
      },
    },
  });
  assert.equal(stopped.length, 1);
  assert.equal(screen.phase, "result");
  assert.equal(screen.settlement.status, "finished");
  assert.deepEqual(screen.settlement.scores, [12500, 13800]);
  assert.equal(screen.settlement.winnerSlot, 0);

  // Return to lobby then receive room.released: cleans state and blocks reconnect.
  await screen.actions.exitSettlement();
  sockets[1].receive({ type: "room.released", payload: { room_id: "G_123456" } });
  assert.equal(screen.lobbyError, "房间已经被释放");
  assert.equal(screen.releasedNotice, true);
  assert.equal(screen.connectionFailures, 1);
  assert.equal(screen.canRetry, false);
  assert.equal(screen.lobby.canJoin, false);
  assert.equal(screen.lobby.canStart, false);
  assert.equal(session.reconnect(), false);
  session.destroy();
});

test("community PK syncs seats and scores and updates a partial WIM result when both scores arrive", async (t) => {
  const { FakeWebSocket, sockets } = createFakeWebSocketClass();
  const requests = [];
  let players = [{ index: 1, status: 1, user: { user_id: 20001, nick_name: "房主" } }];
  let roomStatus = 1;
  const rule = { rule_code: "DISTANCE", priority_weight: 1, result_direction: 2, rule_config: '{"unit":"centimeter"}' };
  const submitted = new Map();
  let failFirstSubmission = true;

  function broadcastEvent(event, data, roomId = "G_123456") {
    const envelope = {
      type: "message.created",
      payload: {
        message: {
          room_id: roomId,
          sender_id: 20001,
          message_type: "custom",
          content: JSON.stringify({ event, data: JSON.stringify(data) }),
        },
      },
    };
    for (const socket of sockets) {
      if (!socket.closed) socket.receive(envelope);
    }
  }

  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const params = Object.fromEntries(new URLSearchParams(body));
    const userId = Number(request.headers.authorization.replace("Bearer token-", ""));
    requests.push({ path: request.url, userId, params });
    if (request.url === "/games/room/info") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        code: 0,
        msg: "",
        data: {
          group_id: 10001,
          game_id: 12,
          chat_room_id: "G_123456",
          status: roomStatus,
          locked: false,
          creator: { user_id: 20001, nick_name: "房主" },
          user: { user_id: userId, wim: { token: `wim-${userId}` } },
          players,
          game_info: { game_name: "猜猜乐" },
          game_rule: "规则",
          result_rules: [rule],
        },
      }));
      return;
    }
    if (request.url === "/games/room/apply") {
      if (params.status === "1") {
        const user = { user_id: userId, nick_name: `玩家${userId}` };
        players = [...players.filter((p) => p.user.user_id !== userId), { index: Number(params.index), status: 1, user }];
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ code: 0, msg: "操作成功", data: null }));
        broadcastEvent("game_room_apply", { user, index: Number(params.index), is_npc: false });
      } else {
        players = players.filter((p) => p.user.user_id !== userId);
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ code: 0, msg: "操作成功", data: null }));
        broadcastEvent("game_room_unapply", { user: { user_id: userId } });
      }
      return;
    }
    if (request.url === "/games/room/start") {
      roomStatus = 3;
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ code: 0, msg: "游戏正式开启", data: {} }));
      broadcastEvent("game_start", { group_id: 10001, game_id: 12, chat_room_id: "G_123456", status: 3 });
      return;
    }
    if (request.url === "/games/room/result") {
      if (failFirstSubmission) {
        failFirstSubmission = false;
        response.writeHead(503).end(JSON.stringify({ code: 503, msg: "稍后再试" }));
        return;
      }
      const scores = JSON.parse(params.scores);
      submitted.set(userId, scores[0].score);
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ code: 0, data: { winner_user_ids: [] } }));
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const origin = `http://127.0.0.1:${server.address().port}`;
  const room = readCommunityRoom(`${origin}/?group_id=10001&game_id=12&chat_room_id=G_123456`);

  function createClient(userId, nickname) {
    const screen = {};
    const started = [];
    const trafficLog = createTrafficLog();
    trafficLog.subscribe((value) => { screen.diagnostics = value; });
    let appCallbacks;
    const session = createSession({
      gameId: "12",
      room,
      roomWsUrl: new URL("ws://127.0.0.1:13001/ws"),
      explicitRoomWsUrl: true,
      webSocketImpl: FakeWebSocket,
      trafficLog,
      game: { start(context) { started.push(context); }, stop() {} },
      appUser: {
        start(callbacks) { appCallbacks = callbacks; },
        get() { return { id: String(userId), nickname, avatarUrl: "" }; },
        destroy() {},
      },
      view: {
        mount(actions) { screen.actions = actions; },
        setConnection(state, canRetry) { screen.connection = state; screen.canRetry = canRetry; },
        setError() {},
        showLobby() { screen.phase = "lobby"; },
        updateLobby(state) { screen.lobby = state; },
        updateRoomBranding() {},
        setLobbyBusy(busy) { screen.lobbyBusy = busy; },
        setLobbyError(message) { screen.lobbyError = message; },
        showConnectionFailure() { screen.connectionFailures = (screen.connectionFailures ?? 0) + 1; },
        showGame() { screen.phase = "playing"; return {}; },
        showLobbyStarted() { screen.startedNotices = (screen.startedNotices ?? 0) + 1; },
        showSettlement(result) { screen.settlement = result; },
        setCommunitySubmission(state, message) { screen.submission = { state, message }; },
        setSettlementUpload() {},
        destroy() { screen.phase = "destroyed"; },
      },
    });
    session.start();
    appCallbacks.onUser({ id: String(userId), nickname, avatarUrl: "" }, `token-${userId}`);
    return { session, screen, started };
  }

  const host = createClient(20001, "房主");
  const guest = createClient(20002, "挑战者");
  const spectator = createClient(20003, "旁观者");
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(sockets.length, 3);
  [20001, 20002, 20003].forEach((uid, idx) => {
    sockets[idx].receive({ type: "connection.ready", payload: { user_id: uid } });
    sockets[idx].receive({ type: "room.joined", payload: { room_id: "G_123456" } });
  });

  // Guest clicks right empty seat (slot 1 -> index 2) to apply; WIM broadcasts to everyone.
  await guest.screen.actions.lobbyAction({ type: "join", slot: 1 });
  assert.equal(host.screen.lobby.players[1].id, "20002");
  assert.equal(host.screen.lobby.canStart, true);
  assert.equal(guest.screen.lobby.ready, true);
  assert.equal(guest.screen.lobby.canReady, true);

  // Guest clicks self avatar (dispatches ready) to cancel apply; WIM broadcasts to everyone.
  await guest.screen.actions.lobbyAction({ type: "ready" });
  assert.equal(host.screen.lobby.players[1], null);
  assert.equal(host.screen.lobby.canStart, false);
  assert.equal(guest.screen.lobby.ready, false);

  // Guest re-applies to seat 2, then host clicks start.
  await guest.screen.actions.lobbyAction({ type: "join", slot: 1 });
  assert.equal(host.screen.lobby.canStart, true);

  await host.screen.actions.lobbyAction({ type: "start" });
  // Both host and guest receive game_start broadcast and enter gameplay together; spectator stays in lobby.
  assert.equal(host.screen.phase, "playing");
  assert.equal(guest.screen.phase, "playing");
  assert.equal(host.started.length, 1);
  assert.equal(guest.started.length, 1);
  assert.equal(spectator.screen.phase, "lobby");
  assert.equal(spectator.started.length, 0);
  assert.equal(spectator.screen.startedNotices, 1);
  assert.equal(spectator.screen.lobby.inProgress, true);
  assert.equal(spectator.screen.lobby.canJoin, false);
  assert.equal(host.screen.startedNotices, undefined);
  assert.equal(guest.screen.startedNotices, undefined);
  broadcastEvent("game_start", { group_id: 10001, game_id: 12, chat_room_id: "G_123456", status: 3 });
  assert.equal(spectator.screen.startedNotices, 1);

  // No redundant /games/room/info calls were made while WIM was joined.
  assert.equal(requests.filter((r) => r.path === "/games/room/info").length, 3);

  assert.equal(host.started[0].finish({ scores: [{ type: "DISTANCE", score: 650 }] }), true);
  assert.equal(host.started[0].finish({ scores: [{ type: "DISTANCE", score: 900 }] }), false);
  assert.equal(host.screen.settlement.scores[0], 650);
  assert.equal(host.screen.settlement.scoreUnit, "米");
  await tWait(() => host.screen.submission.state === "failed");
  assert.equal(host.screen.submission.message, "稍后再试");
  await host.screen.actions.retryCommunitySubmission();
  assert.equal(host.screen.settlement.status, "waiting");
  assert.equal(guest.started[0].finish({ scores: [{ type: "DISTANCE", score: 720 }] }), true);
  await tWait(() => submitted.size === 2);
  const roomResult = {
    status: 250,
    winner_user_ids: [20001],
    players: [
      { user_id: 20001, scores: [{ type: "DISTANCE", score: submitted.get(20001) }] },
      { user_id: 20002, scores: [] },
    ],
  };
  broadcastEvent("whackgroup:game_pk_result", roomResult, "G_OTHER");
  broadcastEvent("whackgroup:game_pk_result", {
    group_id: 10001,
    game_id: 12,
    chat_room_id: "G_123456",
    status: 250,
    winner_user_ids: [20001],
    member_scores: [{ user_id: 20001, type: "DISTANCE", score: 650 }],
  });
  assert.equal(host.screen.settlement.status, "waiting");
  assert.equal(guest.screen.settlement.status, "waiting");
  broadcastEvent("whackgroup:game_pk_result", roomResult);
  for (const client of [host, guest]) {
    assert.equal(client.screen.settlement.status, "finished");
    assert.deepEqual(client.screen.settlement.scores, [650, undefined]);
    assert.equal(client.screen.settlement.winnerSlot, 0);
  }
  broadcastEvent("whackgroup:game_pk_result", {
    ...roomResult,
    winner_user_ids: [20002],
    players: [
      {
        user_id: 20002,
        user: { user_id: "20002", nick_name: "新昵称", head_img: "https://example.com/avatar.png" },
        scores: [{ user_id: 20002, type: "DISTANCE", score: submitted.get(20002) }],
      },
      roomResult.players[0],
    ],
  });
  broadcastEvent("whackgroup:game_pk_result", roomResult);
  for (const client of [host, guest]) {
    assert.deepEqual(client.screen.settlement.scores, [650, 720]);
    assert.equal(client.screen.settlement.winnerSlot, 1);
    assert.equal(client.screen.settlement.players[0].name, "房主");
    assert.equal(client.screen.settlement.players[1].name, "新昵称");
    assert.equal(client.screen.settlement.players[1].avatarUrl, "https://example.com/avatar.png");
  }
  assert.equal(spectator.screen.lobby.inProgress, false);
  await host.screen.actions.exitSettlement();
  assert.equal(host.screen.phase, "lobby");
  for (const [index, client] of [host, guest, spectator].entries()) {
    const connectionFailures = client.screen.connectionFailures;
    sockets[index].dispatchEvent(new Event("error"));
    sockets[index].close();
    assert.equal(client.screen.connection, "closed");
    assert.equal(client.screen.canRetry, false);
    assert.equal(client.screen.connectionFailures, connectionFailures);
    assert.equal(client.screen.lobbyBusy, false);
    assert.equal(client.session.reconnect(), false);
    assert.match(client.screen.diagnostics, /WIM WebSocket 关闭 #1[\s\S]+"code": 1006/);
  }
  assert.deepEqual(guest.screen.settlement.scores, [650, 720]);
  assert.equal(requests.filter((r) => r.path === "/games/room/info").length, 3);
  assert.deepEqual(requests.filter((r) => r.path === "/games/room/result").map(({ userId, params }) => ({
    userId, ...params, scores: JSON.parse(params.scores),
  })), [650, 650, 720].map((score) => ({
    userId: score === 720 ? 20002 : 20001, group_id: "10001", game_id: "12", chat_room_id: "G_123456",
    completed: "true", scores: [{ type: "DISTANCE", score }],
  })));

  host.session.destroy();
  guest.session.destroy();
  spectator.session.destroy();
});

test("community PK result omitting winner_user_ids settles as draw before room release", async (t) => {
  const sockets = [];
  class FakeWebSocket extends EventTarget {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      sockets.push(this);
    }
    send() {}
    close() {
      this.readyState = FakeWebSocket.CLOSED;
      this.dispatchEvent(Object.assign(new Event("close"), { code: 1006, reason: "", wasClean: false }));
    }
    receive(message) {
      this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(message) }));
    }
  }

  const server = createServer(async (request, response) => {
    for await (const chunk of request) { void chunk; }
    if (request.url === "/games/room/info") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        code: 0,
        data: {
          group_id: 10001,
          game_id: 31,
          chat_room_id: "G_draw_room",
          status: 1,
          locked: false,
          creator: { user_id: 20001, nick_name: "房主" },
          user: { user_id: 20001, wim: { token: "tok", expires_in: 7200 } },
          players: [
            { index: 1, status: 1, user: { user_id: 20001, nick_name: "房主" } },
            { index: 2, status: 1, user: { user_id: 20002, nick_name: "对手" } },
          ],
          game_info: { game_name: "外卖跳一跳" },
          result_rules: [{ rule_code: "DISTANCE" }],
        },
      }));
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ code: 0, data: null }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const origin = `http://127.0.0.1:${server.address().port}`;
  const room = readCommunityRoom(`${origin}/?group_id=10001&game_id=31&chat_room_id=G_draw_room`);
  const screen = {};
  const started = [];
  let appCallbacks;
  const session = createSession({
    gameId: "31",
    room,
    roomWsUrl: new URL("ws://127.0.0.1:13001/ws"),
    explicitRoomWsUrl: true,
    webSocketImpl: FakeWebSocket,
    game: {
      start(context) { started.push(context); },
      stop() {},
    },
    appUser: {
      start(callbacks) { appCallbacks = callbacks; },
      get() { return { id: "20001", nickname: "房主", avatarUrl: "" }; },
      destroy() {},
    },
    view: {
      mount() {},
      setConnection() {},
      setError() {},
      showLobby() {},
      updateLobby() {},
      updateRoomBranding() {},
      setLobbyBusy() {},
      setLobbyError() {},
      showGame() { return {}; },
      showSettlement(result) { screen.settlement = result; },
      setSettlementUpload() {},
      setCommunitySubmission() {},
      destroy() {},
    },
  });

  session.start();
  appCallbacks.onUser({ id: "20001", nickname: "房主", avatarUrl: "" }, "jwt");
  await tWait(() => sockets.length === 1);
  sockets[0].receive({ type: "connection.ready", payload: { user_id: 20001 } });
  sockets[0].receive({ type: "room.joined", payload: { room_id: "G_draw_room" } });
  sockets[0].receive({
    type: "message.created",
    payload: {
      message: {
        room_id: "G_draw_room",
        content: JSON.stringify({
          event: "game_start",
          data: JSON.stringify({ group_id: 10001, game_id: 31, chat_room_id: "G_draw_room" }),
        }),
      },
    },
  });
  started[0].finish({ scores: [{ type: "DISTANCE", score: 0 }] });
  sockets[0].receive({
    type: "message.created",
    payload: {
      message: {
        room_id: "G_draw_room",
        content: JSON.stringify({
          event: "whackgroup:game_pk_result",
          data: JSON.stringify({
            status: 250,
            players: [
              { user_id: 20001, scores: [{ user_id: 20001, type: "DISTANCE", score: 0 }] },
              { user_id: 20002, scores: [{ user_id: 20002, type: "DISTANCE", score: 0 }] },
            ],
          }),
        }),
      },
    },
  });
  sockets[0].receive({ type: "room.released", payload: { room_id: "G_draw_room" } });
  assert.equal(screen.settlement.status, "finished");
  assert.equal(screen.settlement.winnerSlot, null);
  assert.deepEqual(screen.settlement.scores, [0, 0]);
  session.destroy();
});

test("community PK supports sending custom sync events through WIM chat room and delivers senderId", async (t) => {
  const { FakeWebSocket, sockets } = createFakeWebSocketClass();
  const server = createServer(async (request, response) => {
    for await (const chunk of request) void chunk;
    if (request.url === "/games/room/info") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        code: 0,
        data: {
          group_id: 10001,
          game_id: 31,
          chat_room_id: "G_sync_room",
          status: 1,
          locked: false,
          creator: { user_id: 20001, nick_name: "房主" },
          user: { user_id: 20001, wim: { token: "tok-sync", expires_in: 7200 } },
          players: [
            { index: 1, status: 1, user: { user_id: 20001, nick_name: "房主" } },
            { index: 2, status: 1, user: { user_id: 20002, nick_name: "对手" } },
          ],
          game_info: { game_name: "愤怒的章鱼" },
          result_rules: [{ rule_code: "SCORE", priority_weight: 1, result_direction: 2 }],
        },
      }));
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ code: 0, data: null }));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const origin = `http://127.0.0.1:${server.address().port}`;
  const room = readCommunityRoom(`${origin}/?group_id=10001&game_id=31&chat_room_id=G_sync_room`);
  const started = [];
  const received = [];
  let appCallbacks;
  const session = createSession({
    gameId: "31",
    room,
    roomWsUrl: new URL("ws://127.0.0.1:13001/ws"),
    explicitRoomWsUrl: true,
    webSocketImpl: FakeWebSocket,
    countdownSeconds: 0,
    onMessage(msg) { received.push(msg); },
    game: {
      start(context) { started.push(context); },
      stop() {},
    },
    appUser: {
      start(callbacks) { appCallbacks = callbacks; },
      get() { return { id: "20001", nickname: "房主", avatarUrl: "" }; },
      destroy() {},
    },
    view: {
      mount() {},
      setConnection() {},
      setError() {},
      showLobby() {},
      updateLobby() {},
      updateRoomBranding() {},
      setLobbyBusy() {},
      setLobbyError() {},
      showGame() { return {}; },
      showSettlement() {},
      setSettlementUpload() {},
      setCommunitySubmission() {},
      destroy() {},
    },
  });

  session.start();
  appCallbacks.onUser({ id: "20001", nickname: "房主", avatarUrl: "" }, "jwt");
  await tWait(() => sockets.length === 1);
  sockets[0].receive({ type: "connection.ready", payload: { user_id: 20001 } });
  sockets[0].receive({ type: "room.joined", payload: { room_id: "G_sync_room" } });
  sockets[0].receive({
    type: "message.created",
    payload: {
      message: {
        room_id: "G_sync_room",
        content: JSON.stringify({
          event: "game_start",
          data: JSON.stringify({ group_id: 10001, game_id: 31, chat_room_id: "G_sync_room" }),
        }),
      },
    },
  });

  assert.equal(started.length, 1);
  assert.equal(started[0].payload.localSlot, 0);
  assert.equal(started[0].payload.players[1].id, "20002");

  started[0].send("ao:shoot", { side: "p1", charge: 0.72 });
  const sentMsg = sockets[0].sent.at(-1);
  assert.equal(sentMsg.type, "message.send");
  assert.equal(sentMsg.payload.room_id, "G_sync_room");
  assert.equal(sentMsg.payload.message_type, "custom");
  assert.equal(typeof sentMsg.payload.client_message_id, "string");
  assert.ok(sentMsg.payload.client_message_id.length > 0);
  assert.equal(sentMsg.payload.content, JSON.stringify({ event: "ao:shoot", data: { side: "p1", charge: 0.72 } }));

  sockets[0].receive({
    type: "message.created",
    payload: {
      message: {
        room_id: "G_sync_room",
        sender_id: 20002,
        message_type: "custom",
        content: JSON.stringify({ event: "ao:shoot", data: { side: "p2", charge: 0.65 } }),
      },
    },
  });
  assert.equal(received.length, 1);
  assert.equal(received[0].type, "ao:shoot");
  assert.equal(received[0].senderId, "20002");
  assert.deepEqual(received[0].payload, { side: "p2", charge: 0.65 });

  session.destroy();
});

async function tWait(condition) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for community submission");
}
