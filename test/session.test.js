import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { readCommunityRoom } from "../src/community-room.js";
import { createSession } from "../src/session.js";

function setup(gameOptions = {}, lobby = {}, settlement = {}) {
  const sent = [];
  const started = [];
  const stopped = [];
  const received = [];
  const errors = [];
  const screen = {};
  let callbacks;
  let sendFailure;
  let disconnected = 0;

  const session = createSession({
    gameId: "game-a",
    lobby,
    settlement,
    game: {
      start(context) {
        started.push(context);
        return gameOptions.start?.(context);
      },
      stop(detail) {
        stopped.push(detail);
      },
    },
    transport: {
      connect(next) { callbacks = next; },
      send(message) {
        if (sendFailure === message.type) throw new Error("simulated send failure");
        sent.push(message);
      },
      disconnect() { disconnected += 1; },
    },
    view: {
      mount(actions) { screen.actions = actions; },
      setConnection(state, canRetry) {
        screen.connection = state;
        screen.canRetry = state === "closed" || Boolean(canRetry);
      },
      setError(message) { screen.error = message; },
      showLobby() { screen.phase = "lobby"; },
      updateLobby(state) { screen.lobby = state; },
      setLobbyBusy(busy) { screen.lobbyBusy = busy; },
      setLobbyError(message) { screen.lobbyError = message; },
      showGame() { screen.phase = "playing"; return {}; },
      showSettlement(result) {
        screen.phase = result.status === "waiting" ? "waiting" : "result";
        screen.settlement = result;
        screen.result = result.summary;
      },
      setSettlementUpload(status, failed) { screen.upload = { status, failed }; },
      destroy() { screen.phase = "destroyed"; },
    },
    onMessage: (message) => received.push(message),
    onError: (error, operation) => errors.push({ error, operation }),
  });

  const push = (type, roundId, payload, gameId = "game-a") =>
    callbacks.onMessage({ type, gameId, roundId, payload });
  const open = () => callbacks.onStatus("open");
  session.start();
  return {
    session, screen, sent, started, stopped, received, errors, push, open,
    close() { callbacks.onStatus("closed"); },
    currentCallbacks() { return callbacks; },
    failSending(type) { sendFailure = type; },
    disconnected() { return disconnected; },
  };
}

test("game scope, local finish, server result, and next round", () => {
  const { screen, sent, started, stopped, push, open, received, session } = setup();
  assert.equal(screen.phase, "lobby");
  assert.throws(() => session.send("game.ping"), /disconnected/);
  open();
  assert.deepEqual(sent[0], { type: "game.join", gameId: "game-a" });
  push("round.start", "wrong-game", {}, "game-b");
  assert.equal(started.length, 0);
  push("round.start", "first", { level: 4 });
  push("round.start", "first");
  assert.equal(started.length, 1);
  const [first] = started;
  assert.deepEqual(first.payload, { level: 4 });
  assert.equal(screen.phase, "playing");
  first.send("game.hit", { target: 2 });
  assert.deepEqual(sent.at(-1), {
    type: "game.hit", gameId: "game-a", roundId: "first", payload: { target: 2 },
  });
  push("game.update", "wrong-round");
  push("game.update", "first");
  assert.equal(received.length, 1);

  assert.equal(first.finish({ hits: 3 }), true);
  assert.equal(first.signal.aborted, true);
  assert.equal(first.finish({ hits: 99 }), false);
  assert.throws(() => first.send("game.hit"), /ended/);
  assert.equal(screen.phase, "waiting");
  assert.deepEqual(stopped, [{ roundId: "first", reason: "game" }]);
  assert.deepEqual(sent.at(-1), {
    type: "round.finish", gameId: "game-a", roundId: "first", payload: { reason: "game", data: { hits: 3 } },
  });
  push("round.result", "other", { title: "Wrong round" });
  assert.equal(screen.phase, "waiting");
  const result = { title: "Server score", rows: [{ label: "Hits", value: 2 }] };
  push("round.result", "first", result);
  push("round.result", "first", { title: "Duplicate" });
  assert.equal(screen.phase, "result");
  assert.deepEqual(screen.result, result);
  screen.actions.exitSettlement();
  push("round.start", "first");
  assert.equal(screen.phase, "lobby");
  push("round.start", "second");
  push("round.forceEnd", "first");
  assert.equal(screen.phase, "playing");
  assert.equal(first.finish(), false);
  assert.equal(started.length, 2);
});

test("force end aborts an in-flight start and ignores its later failure", async () => {
  let rejectStart;
  const { screen, started, stopped, sent, errors, push, open } = setup({
    start() { return new Promise((_, reject) => { rejectStart = reject; }); },
  });
  open();
  push("round.start", "first");
  push("round.forceEnd", "first");
  push("round.forceEnd", "first");
  assert.equal(screen.phase, "waiting");
  assert.equal(started[0].signal.reason, "server");
  assert.equal(started[0].finish(), false);
  assert.deepEqual(stopped, [{ roundId: "first", reason: "server" }]);
  assert.equal(sent.length, 1);
  rejectStart(new Error("loading was cancelled"));
  await Promise.resolve();
  assert.equal(errors.length, 0);
  push("round.result", "first", { title: "Server ended the round" });
  assert.equal(screen.phase, "result");
});

test("pending finish resumes after rejoining and stops replaying after server force end", () => {
  const { session, screen, started, sent, stopped, push, open, close, currentCallbacks } = setup();
  open();
  push("round.start", "first");
  const oldCallbacks = currentCallbacks();
  close();
  assert.equal(started[0].finish(4), true);
  assert.equal(screen.canRetry, true);
  assert.equal(session.reconnect(), true);
  open();
  open();
  oldCallbacks.onMessage({ type: "round.result", gameId: "game-a", roundId: "first", payload: { title: "Old" } });
  assert.equal(screen.phase, "waiting");
  assert.deepEqual(sent.map(({ type }) => type), ["game.join", "game.join", "round.finish"]);
  close();
  session.reconnect();
  open();
  assert.deepEqual(sent.slice(-2).map(({ type }) => type), ["game.join", "round.finish"]);
  push("round.forceEnd", "first");
  close();
  session.reconnect();
  open();
  assert.equal(sent.at(-1).type, "game.join");
  assert.equal(sent.filter(({ type }) => type === "round.finish").length, 2);
  assert.equal(stopped.length, 1);
});

test("failed finish sends can be retried, and only valid results end a playing round", () => {
  const { session, sent, screen, stopped, push, open, started, errors, disconnected, failSending } = setup();
  open();
  push("round.start", "first");
  push("round.result", "first", { title: "Malformed", rows: [null] });
  assert.equal(screen.phase, "playing");
  assert.equal(errors[0].operation, "receive");
  failSending("round.finish");
  started[0].finish();
  assert.equal(screen.canRetry, true);
  assert.equal(errors[1].operation, "sendFinish");
  failSending(undefined);
  assert.equal(session.reconnect(), true);
  assert.equal(disconnected(), 1);
  open();
  assert.equal(screen.canRetry, false);
  assert.equal(sent.at(-1).type, "round.finish");
  push("round.result", "first", { title: "Valid" });
  screen.actions.exitSettlement();
  push("round.start", "second");
  push("round.result", "second", { title: "Direct result" });
  assert.equal(screen.result.title, "Direct result");
  assert.deepEqual(stopped.at(-1), { roundId: "second", reason: "result" });
});

test("a failed game start reports game-error and destroy ignores late messages", () => {
  const { session, screen, sent, stopped, errors, push, open, disconnected } = setup({
    start() { throw new Error("cannot load the game"); },
  });
  open();
  push("round.start", "first");
  assert.equal(screen.phase, "waiting");
  assert.equal(sent.at(-1).payload.reason, "game-error");
  assert.equal(errors[0].operation, "startGame");
  assert.equal(stopped[0].reason, "game-error");
  session.destroy();
  session.destroy();
  push("round.result", "first", { title: "Late" });
  assert.equal(screen.phase, "destroyed");
  assert.equal(disconnected(), 1);
  assert.throws(() => session.start(), /only be started once/);
});

test("a pending lobby intent cannot block or overwrite the lobby after a round", async () => {
  const actions = [];
  let rejectJoin;
  const { screen, session, push, open, errors } = setup({}, {
    onAction(action) {
      actions.push(action);
      if (action.type === "join") {
        return new Promise((_, reject) => { rejectJoin = reject; });
      }
    },
  });
  open();
  const roster = { players: [{ id: "blue" }, null] };
  session.updateLobby(roster);
  assert.deepEqual(screen.lobby.players.map((player) => player?.id ?? null), ["blue", null]);
  const join = screen.actions.lobbyAction({ type: "join", slot: 1 });
  await screen.actions.lobbyAction({ type: "join", slot: 1 });
  assert.equal(actions.length, 1);
  assert.equal(screen.lobbyBusy, true);
  push("round.start", "first");
  assert.equal(screen.phase, "playing");
  assert.equal(screen.lobbyBusy, false);
  push("round.result", "first", { title: "Complete" });
  await screen.actions.exitSettlement();
  await screen.actions.lobbyAction({ type: "ready" });
  rejectJoin(new Error("previous room intent failed"));
  await join;
  assert.deepEqual(actions.map(({ type }) => type), ["join", "ready"]);
  assert.equal(screen.lobbyError, "");
  assert.equal(errors[0].operation, "lobbyAction");
});

test("the waiting score follows the local slot and an in-flight upload survives final settlement", async () => {
  const uploads = [];
  let resolveUpload;
  const { session, screen, started, stopped, push, open, close, sent } = setup({}, {}, {
    onUpload(detail) {
      uploads.push(detail);
      return new Promise((resolve) => { resolveUpload = resolve; });
    },
  });
  open();
  session.updateLobby({
    localSlot: 1,
    players: [{ id: "blue", avatarUrl: "/blue.png" }, { id: "red", avatarUrl: "/red.png" }],
  });
  push("round.start", "match");
  session.updateLobby({ players: [null, null] });
  started[0].finish({ hits: 5 });
  assert.equal(screen.upload.status, "unavailable");
  push("round.result", "old", { status: "waiting", score: 99 });
  assert.deepEqual(screen.settlement.scores, [undefined, undefined]);
  push("round.result", "match", { status: "waiting", score: "0:42" });
  assert.equal(screen.settlement.players[1].avatarUrl, "/red.png");
  assert.deepEqual(screen.settlement.scores, [undefined, "0:42"]);
  close();
  session.reconnect();
  open();
  assert.equal(sent.filter(({ type }) => type === "round.finish").length, 1);
  const upload = screen.actions.uploadSettlement();
  await screen.actions.uploadSettlement();
  push("round.result", "match", { status: "finished", scores: ["1:02", "0:42"], winnerSlot: 1 });
  assert.equal(screen.phase, "result");
  assert.equal(screen.upload.status, "uploading");
  resolveUpload();
  await upload;
  assert.equal(screen.upload.status, "uploaded");
  assert.deepEqual(uploads, [{
    gameId: "game-a", roundId: "match", playerId: "red", score: "0:42", status: "waiting",
  }]);
  assert.deepEqual(screen.settlement.scores, ["1:02", "0:42"]);
  assert.equal(screen.settlement.winnerSlot, 1);
  assert.equal(stopped.length, 1);
});

test("a transient disconnect preserves waiting and a server-confirmed closure exits without results", async () => {
  const exits = [];
  const { session, screen, started, push, open, close, stopped } = setup({}, {}, {
    onExit(detail) { exits.push(detail); },
  });
  open();
  session.updateLobby({ players: [{ id: "blue" }, { id: "red" }] });
  push("round.start", "match");
  started[0].finish();
  close();
  assert.equal(screen.settlement.status, "waiting");
  session.reconnect();
  open();
  push("round.result", "match", { status: "closed" });
  assert.equal(screen.settlement.status, "closed");
  assert.deepEqual(screen.settlement.scores, [undefined, undefined]);
  assert.deepEqual(screen.settlement.players.map(({ id }) => id), ["blue", "red"]);
  push("round.result", "match", { status: "finished", scores: [1, 2], winnerSlot: 1 });
  assert.equal(screen.settlement.status, "closed");
  await screen.actions.exitSettlement();
  assert.equal(screen.phase, "lobby");
  assert.deepEqual(exits, [{ gameId: "game-a", roundId: "match", status: "closed" }]);
  assert.equal(stopped.length, 1);
});

test("exiting during settlement ignores a late result and permits a new round", async () => {
  const { screen, started, push, open } = setup();
  open();
  push("round.start", "match");
  started[0].finish();
  await screen.actions.exitSettlement();
  push("round.result", "match", { status: "finished", scores: [3, 2] });
  assert.equal(screen.phase, "lobby");
  push("round.start", "next");
  assert.equal(screen.phase, "playing");
  assert.equal(started.length, 2);
});

test("lobby guards enforce host-only start, two seated players, and host cannot cancel apply", async () => {
  const actions = [];
  const { session, screen, open } = setup({}, {
    onAction(action) { actions.push(action); },
  });
  open();

  // Host with only 1 seat filled and already ready: cannot start and cannot cancel.
  session.updateLobby({
    players: [{ id: "20001", ready: true, isHost: true }, null],
    localSlot: 0,
    isHost: true,
    ready: true,
    canReady: false,
    canStart: true,
  });
  await screen.actions.lobbyAction({ type: "start" });
  await screen.actions.lobbyAction({ type: "ready" });
  assert.equal(actions.length, 0);

  // Guest with both seats filled: cannot start, can cancel apply.
  session.updateLobby({
    players: [{ id: "20001", ready: true, isHost: true }, { id: "20002", ready: true, isHost: false }],
    localSlot: 1,
    isHost: false,
    ready: true,
    canReady: true,
    canStart: false,
  });
  await screen.actions.lobbyAction({ type: "start" });
  await screen.actions.lobbyAction({ type: "ready" });
  assert.deepEqual(actions, [{ type: "ready" }]);

  // Host with both seats filled: can start, still cannot cancel.
  session.updateLobby({
    players: [{ id: "20001", ready: true, isHost: true }, { id: "20002", ready: true, isHost: false }],
    localSlot: 0,
    isHost: true,
    ready: true,
    canReady: false,
    canStart: true,
  });
  await screen.actions.lobbyAction({ type: "ready" });
  await screen.actions.lobbyAction({ type: "start" });
  assert.deepEqual(actions, [{ type: "ready" }, { type: "start" }]);
});

test("community room session handles host start and guest apply/cancel against server endpoints", async (t) => {
  const requests = [];
  let players = [
    { index: 1, status: 1, user: { user_id: 20001, nick_name: "房主" } },
  ];
  let roomStatus = 1;
  let currentUserId = 20001;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const params = Object.fromEntries(new URLSearchParams(body));
    requests.push({ path: request.url, params });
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
          user: { user_id: currentUserId },
          players,
          game_info: { game_name: "猜猜乐" },
          game_rule: "规则",
          result_rules: [{ rule_code: "MAX_SCORE" }],
        },
      }));
      return;
    }
    if (request.url === "/games/room/apply") {
      if (params.status === "1") {
        players = [...players, { index: Number(params.index), status: 1, user: { user_id: currentUserId, nick_name: "玩家B" } }];
      } else {
        players = players.filter((seat) => String(seat.user.user_id) !== String(currentUserId));
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ code: 0, msg: "操作成功", data: null }));
      return;
    }
    if (request.url === "/games/room/start") {
      roomStatus = 3;
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ code: 0, msg: "游戏正式开启", data: {} }));
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const origin = `http://127.0.0.1:${server.address().port}`;
  const room = readCommunityRoom(`${origin}/?group_id=10001&game_id=12&id=G_123456`);

  function createCommunitySession(userId) {
    currentUserId = userId;
    const screen = {};
    let appCallbacks;
    const session = createSession({
      gameId: "12",
      room,
      game: { start() {}, stop() {} },
      appUser: {
        start(callbacks) { appCallbacks = callbacks; },
        get() { return { id: String(userId), nickname: "", avatarUrl: "" }; },
        destroy() {},
      },
      view: {
        mount(actions) { screen.actions = actions; },
        setConnection() {},
        setError() {},
        showLobby() { screen.phase = "lobby"; },
        updateLobby(state) { screen.lobby = state; },
        updateRoomBranding() {},
        setLobbyBusy(busy) { screen.lobbyBusy = busy; },
        setLobbyError(message) { screen.lobbyError = message; },
        showGame() { return {}; },
        showSettlement() {},
        setSettlementUpload() {},
        destroy() {},
      },
    });
    session.start();
    return { session, screen, triggerUser: () => appCallbacks.onUser({ id: String(userId) }, "jwt-token") };
  }

  // Guest joins slot 2, tries to start (blocked), cancels apply, then joins slot 2 again.
  const guest = createCommunitySession(20002);
  guest.triggerUser();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(guest.screen.lobby.isHost, false);
  assert.equal(guest.screen.lobby.canJoin, true);
  assert.equal(guest.screen.lobby.canStart, false);

  await guest.screen.actions.lobbyAction({ type: "join", slot: 1 });
  assert.equal(guest.screen.lobby.localSlot, 1);
  assert.equal(guest.screen.lobby.ready, true);
  assert.equal(guest.screen.lobby.canReady, true);
  assert.equal(guest.screen.lobby.canStart, false);

  await guest.screen.actions.lobbyAction({ type: "start" });
  assert.equal(requests.some((req) => req.path === "/games/room/start"), false);

  await guest.screen.actions.lobbyAction({ type: "ready" });
  assert.equal(guest.screen.lobby.ready, false);
  assert.equal(guest.screen.lobby.players[1], null);

  await guest.screen.actions.lobbyAction({ type: "join", slot: 1 });
  assert.equal(guest.screen.lobby.players[1].id, "20002");
  assert.deepEqual(
    requests.filter(({ path }) => path === "/games/room/apply").map(({ params }) => [params.status, params.user_id]),
    [["1", "20002"], ["0", "20002"], ["1", "20002"]],
  );
  guest.session.destroy();

  // Host enters with both seats filled: cannot cancel, can start.
  const host = createCommunitySession(20001);
  host.triggerUser();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(host.screen.lobby.isHost, true);
  assert.equal(host.screen.lobby.canReady, false);
  assert.equal(host.screen.lobby.canStart, true);

  const countBeforeCancel = requests.length;
  await host.screen.actions.lobbyAction({ type: "ready" });
  assert.equal(requests.length, countBeforeCancel);

  await host.screen.actions.lobbyAction({ type: "start" });
  assert.equal(requests.some((req) => req.path === "/games/room/start"), true);
  assert.equal(host.session.getRoomInfo().status, 3);
  host.session.destroy();
});

test("confirming lobby exit cancels community registration before calling onExit for seated guests", async (t) => {
  const order = [];
  let players = [
    { index: 1, status: 1, user: { user_id: 20001, nick_name: "房主" } },
    { index: 2, status: 1, user: { user_id: 20002, nick_name: "玩家B" } },
  ];
  let applyResponse = { status: 200, body: { code: 0, msg: "操作成功", data: null } };
  let currentUserId = 20002;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const params = Object.fromEntries(new URLSearchParams(body));
    if (request.url === "/games/room/info") {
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
          user: { user_id: currentUserId },
          players,
          game_info: { game_name: "猜猜乐" },
          game_rule: "规则",
          result_rules: [{ rule_code: "MAX_SCORE" }],
        },
      }));
      return;
    }
    if (request.url === "/games/room/apply") {
      order.push(`apply:${params.index}:${params.status}:${params.user_id}`);
      response.writeHead(applyResponse.status, { "Content-Type": "application/json" })
        .end(JSON.stringify(applyResponse.body));
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const origin = `http://127.0.0.1:${server.address().port}`;
  const room = readCommunityRoom(`${origin}/?group_id=10001&game_id=12&id=G_123456`);

  function createRoomExitSession(userId) {
    currentUserId = userId;
    const screen = { toasts: [] };
    let appCallbacks;
    const session = createSession({
      gameId: "12",
      room,
      lobby: {
        onExit() { order.push(`exit:${userId}`); },
      },
      game: { start() {}, stop() {} },
      appUser: {
        start(callbacks) { appCallbacks = callbacks; },
        get() { return { id: String(userId), nickname: "", avatarUrl: "" }; },
        destroy() {},
      },
      view: {
        mount(actions) { screen.actions = actions; },
        setConnection() {},
        setError() {},
        showLobby() { screen.phase = "lobby"; },
        updateLobby(state) { screen.lobby = state; },
        updateRoomBranding() {},
        setLobbyBusy(busy) { screen.lobbyBusy = busy; },
        setLobbyError(message) { screen.lobbyError = message; },
        showToast(message) { screen.toasts.push(message); },
        showGame() { return {}; },
        showSettlement() {},
        setSettlementUpload() {},
        destroy() {},
      },
    });
    session.start();
    appCallbacks.onUser({ id: String(userId) }, "jwt-token");
    return { session, screen };
  }

  // 1. Seated guest: unapply failure aborts exit and reports error.
  applyResponse = { status: 400, body: { code: 400, msg: "取消报名失败测试", data: null } };
  const failingGuest = createRoomExitSession(20002);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await failingGuest.screen.actions.lobbyAction({ type: "exit" });
  assert.deepEqual(order, ["apply:2:0:20002"]);
  assert.equal(failingGuest.screen.toasts.at(-1), "取消报名失败测试");

  // 2. Seated guest: successful unapply calls onExit strictly afterward.
  order.length = 0;
  applyResponse = { status: 200, body: { code: 0, msg: "操作成功", data: null } };
  await failingGuest.screen.actions.lobbyAction({ type: "exit" });
  assert.deepEqual(order, ["apply:2:0:20002", "exit:20002"]);
  assert.equal(failingGuest.screen.lobby.players[1], null);
  failingGuest.session.destroy();

  // 3. Seated guest when room is already gone (404): still closes game cleanly.
  order.length = 0;
  applyResponse = { status: 404, body: { code: 404, msg: "房间不存在", data: null } };
  const goneRoomGuest = createRoomExitSession(20002);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await goneRoomGuest.screen.actions.lobbyAction({ type: "exit" });
  assert.deepEqual(order, ["apply:2:0:20002", "exit:20002"]);
  goneRoomGuest.session.destroy();

  // 4. Host in slot 1: cannot unapply, directly calls onExit without sending apply.
  order.length = 0;
  const host = createRoomExitSession(20001);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await host.screen.actions.lobbyAction({ type: "exit" });
  assert.deepEqual(order, ["exit:20001"]);
  host.session.destroy();

  // 5. Unseated guest: directly calls onExit without sending apply.
  order.length = 0;
  players = [players[0]];
  const unseated = createRoomExitSession(20003);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await unseated.screen.actions.lobbyAction({ type: "exit" });
  assert.deepEqual(order, ["exit:20003"]);
  unseated.session.destroy();
});
