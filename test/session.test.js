import assert from "node:assert/strict";
import test from "node:test";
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
