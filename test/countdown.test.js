import assert from "node:assert/strict";
import test from "node:test";
import { createGameSdk, createGameSdkFromConfig } from "../src/index.js";
import { createSession } from "../src/session.js";
import { createView } from "../src/view.js";

function createFakeDom(url = "https://game.example.com/") {
  function makeNode(tag) {
    const listeners = new Map();
    const attributes = new Map();
    return {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      hidden: false,
      disabled: false,
      open: false,
      dataset: {},
      children: [],
      parentElement: null,
      ownerDocument: null,
      get childElementCount() { return this.children.length; },
      append(...items) {
        for (const item of items) {
          item.parentElement?.removeChild?.(item);
          item.parentElement = this;
          this.children.push(item);
        }
      },
      prepend(...items) {
        for (const item of items.reverse()) {
          item.parentElement?.removeChild?.(item);
          item.parentElement = this;
          this.children.unshift(item);
        }
      },
      removeChild(item) {
        const index = this.children.indexOf(item);
        if (index !== -1) this.children.splice(index, 1);
        if (item.parentElement === this) item.parentElement = null;
      },
      before(item) {
        if (!this.parentElement) return;
        const index = this.parentElement.children.indexOf(this);
        if (index !== -1) {
          item.parentElement = this.parentElement;
          this.parentElement.children.splice(index, 0, item);
        }
      },
      remove() { this.parentElement?.removeChild(this); },
      replaceChildren(...items) {
        for (const child of this.children) child.parentElement = null;
        this.children = [];
        this.append(...items);
      },
      setAttribute(name, value) { attributes.set(name, String(value)); },
      removeAttribute(name) { attributes.delete(name); },
      getAttribute(name) { return attributes.get(name); },
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      removeEventListener(type, listener) {
        const list = listeners.get(type);
        if (!list) return;
        const index = list.indexOf(listener);
        if (index !== -1) list.splice(index, 1);
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      focus() {},
      close() { this.open = false; },
      showModal() { this.open = true; },
    };
  }

  const document = {
    URL: url,
    baseURI: url,
    readyState: "complete",
    defaultView: new EventTarget(),
    createElement(tag) {
      const node = makeNode(tag);
      node.ownerDocument = document;
      return node;
    },
  };
  const root = document.createElement("div");
  return { document, root };
}

function findAll(node, predicate, results = []) {
  if (predicate(node)) results.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, results);
  return results;
}

function createCountdownSession({ game, countdownSeconds = 3, countdownStepMs = 15 } = {}) {
  const events = [];
  const errors = [];
  const sent = [];
  let callbacks;
  let lastContainer;
  const session = createSession({
    gameId: "game-a",
    countdownSeconds,
    countdownStepMs,
    game,
    transport: {
      connect(next) { callbacks = next; },
      send(message) { sent.push(message); },
      disconnect() {},
    },
    view: {
      mount() {},
      setConnection() {},
      setError() {},
      showLobby() { events.push("showLobby"); },
      updateLobby() {},
      setLobbyBusy() {},
      setLobbyError() {},
      showCountdown(step) { events.push(`countdown:${step}`); },
      hideCountdown() { events.push("hideCountdown"); },
      showGame() {
        lastContainer = { id: `container-${events.length}` };
        events.push("showGame");
        return lastContainer;
      },
      showSettlement(result) { events.push(`settlement:${result.status}`); },
      setSettlementUpload() {},
      destroy() { events.push("destroy"); },
    },
    onError: (error, operation) => errors.push({ error, operation }),
  });
  session.start();
  callbacks.onStatus("open");
  const push = (type, roundId, payload) => callbacks.onMessage({ type, gameId: "game-a", roundId, payload });
  return { session, events, errors, sent, push, getContainer: () => lastContainer };
}

test("game.prepare mounts game screen first, runs 3-2-1 countdown overlay, then calls game.start with the same container", async () => {
  let prepareContext;
  let startContext;
  let resolvePrepare;
  const { events, push, getContainer } = createCountdownSession({
    game: {
      prepare(context) {
        prepareContext = context;
        events.push("prepare:begin");
        return new Promise((resolve) => {
          resolvePrepare = () => {
            events.push("prepare:done");
            resolve();
          };
        });
      },
      start(context) {
        startContext = context;
        events.push("start");
      },
      stop({ reason }) {
        events.push(`stop:${reason}`);
      },
    },
  });

  push("round.start", "r1", { level: 2 });
  assert.deepEqual(events, ["showLobby", "showGame", "prepare:begin"]);
  assert.equal(prepareContext.container, getContainer());
  assert.equal(prepareContext.roundId, "r1");
  assert.deepEqual(prepareContext.payload, { level: 2 });
  assert.equal(prepareContext.finish, undefined);
  assert.equal(prepareContext.send, undefined);
  assert.equal(startContext, undefined);

  resolvePrepare();
  await new Promise((resolve) => setTimeout(resolve, 90));

  assert.deepEqual(events, [
    "showLobby",
    "showGame",
    "prepare:begin",
    "prepare:done",
    "countdown:3",
    "countdown:2",
    "countdown:1",
    "hideCountdown",
    "start",
  ]);
  assert.equal(startContext.container, prepareContext.container);
  assert.equal(typeof startContext.finish, "function");
  assert.equal(typeof startContext.send, "function");
});

test("without game.prepare, SDK plays 3-2-1 countdown over lobby before entering game container", async () => {
  const { events, push } = createCountdownSession({
    game: {
      start() { events.push("start"); },
      stop({ reason }) { events.push(`stop:${reason}`); },
    },
  });

  push("round.start", "r1", { target: 3 });
  assert.deepEqual(events, ["showLobby", "countdown:3"]);
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.deepEqual(events, [
    "showLobby",
    "countdown:3",
    "countdown:2",
    "countdown:1",
    "hideCountdown",
    "showGame",
    "start",
  ]);
});

test("force end during countdown cancels timer, hides overlay, skips start, and only stops if prepare ran", async () => {
  // With game.prepare: stop must be called so the game cleans up prepared scene.
  const prepared = createCountdownSession({
    countdownStepMs: 30,
    game: {
      prepare() { prepared.events.push("prepare"); },
      start() { prepared.events.push("start"); },
      stop({ reason }) { prepared.events.push(`stop:${reason}`); },
    },
  });
  prepared.push("round.start", "r1");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(prepared.events.includes("countdown:3"));
  prepared.push("round.forceEnd", "r1");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.ok(prepared.events.includes("stop:server"));
  assert.ok(prepared.events.includes("hideCountdown"));
  assert.equal(prepared.events.includes("start"), false);

  // Without game.prepare: stop must not be called because neither prepare nor start ran.
  const plain = createCountdownSession({
    countdownStepMs: 30,
    game: {
      start() { plain.events.push("start"); },
      stop({ reason }) { plain.events.push(`stop:${reason}`); },
    },
  });
  plain.push("round.start", "r1");
  assert.deepEqual(plain.events, ["showLobby", "countdown:3"]);
  plain.push("round.forceEnd", "r1");
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(plain.events.includes("start"), false);
  assert.equal(plain.events.some((item) => item.startsWith("stop:")), false);
  assert.ok(plain.events.includes("settlement:waiting"));
});

test("failed game.prepare skips countdown, reports prepareGame error, and stops round", async () => {
  const { events, errors, sent, push } = createCountdownSession({
    game: {
      async prepare() {
        events.push("prepare");
        throw new Error("asset missing");
      },
      start() { events.push("start"); },
      stop({ reason }) { events.push(`stop:${reason}`); },
    },
  });

  push("round.start", "r1");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(events.includes("countdown:3"), false);
  assert.equal(events.includes("start"), false);
  assert.ok(events.includes("stop:game-error"));
  assert.equal(errors[0].operation, "prepareGame");
  assert.equal(sent.at(-1).payload.reason, "game-error");
});

test("createView renders unified SDK countdown DOM and createGameSdk validates optional game.prepare", () => {
  const { root } = createFakeDom();
  const view = createView(root, "测试游戏", { mode: "duel" }, false);
  view.mount({ reconnect() {}, lobbyAction() {}, exitSettlement() {} });

  const [countdown] = findAll(root, (node) => node.className === "whack-sdk-countdown");
  assert.equal(countdown.hidden, true);

  view.showCountdown(3);
  assert.equal(countdown.hidden, false);
  const [number3] = findAll(countdown, (node) => node.className === "whack-sdk-countdown-number");
  assert.equal(number3.textContent, "3");
  assert.equal(number3.dataset.step, "3");

  view.showCountdown(2);
  const [number2] = findAll(countdown, (node) => node.className === "whack-sdk-countdown-number");
  assert.equal(number2.textContent, "2");
  assert.notEqual(number2, number3);

  view.hideCountdown();
  assert.equal(countdown.hidden, true);
  assert.equal(countdown.children.length, 0);

  const { root: sdkRoot } = createFakeDom();
  assert.throws(
    () => createGameSdk({
      root: sdkRoot,
      gameId: "demo",
      game: { prepare: "invalid", start() {}, stop() {} },
      transport: { connect() {}, send() {}, disconnect() {} },
    }),
    /prepare must be a function/,
  );
});

test("SDK configuration selects the shared landscape shell and defaults to portrait", async () => {
  const { root } = createFakeDom();
  const options = {
    root,
    game: { start() {}, stop() {} },
    transport: { connect() {}, send() {}, disconnect() {} },
  };

  function configUrl(config) {
    const json = JSON.stringify({ gameId: "demo", ...config });
    return `data:application/json,${encodeURIComponent(json)}`;
  }

  for (const [config, override, expected] of [
    [{}, undefined, "portrait"],
    [{ orientation: "landscape" }, undefined, "landscape"],
    [{ orientation: "landscape" }, "portrait", "portrait"],
  ]) {
    const sdk = await createGameSdkFromConfig({ ...options, configUrl: configUrl(config), orientation: override });
    try {
      sdk.start();
      const [shell] = findAll(root, (node) => node.className === "whack-sdk");
      assert.equal(shell.dataset.orientation, expected);
    } finally {
      sdk.destroy();
    }
  }

  await assert.rejects(
    createGameSdkFromConfig({ ...options, configUrl: configUrl({ orientation: null }) }),
    /orientation must be "portrait" or "landscape"/,
  );
});

test("the SDK shell exposes the active screen and connection controls for layout styles", () => {
  const { root } = createFakeDom();
  const view = createView(root, "测试游戏", { mode: "duel" });
  view.mount({ reconnect() {}, lobbyAction() {}, exitSettlement() {} });
  const [shell] = root.children;
  const [screen] = findAll(shell, (node) => node.className === "whack-sdk-screen");
  const [header] = findAll(shell, (node) => node.className === "whack-sdk-header");
  const [retry] = findAll(header, (node) => node.tagName === "BUTTON");

  view.showLobby();
  assert.equal(shell.dataset.screen, "lobby");
  assert.equal(screen.dataset.screen, "lobby");

  const container = view.showGame();
  assert.equal(shell.dataset.screen, "playing");
  assert.equal(screen.dataset.screen, "playing");
  assert.equal(container, screen.children[0]);

  view.setConnection("open");
  assert.equal(header.dataset.connection, "open");
  assert.equal(header.dataset.canRetry, "false");
  assert.equal(retry.hidden, true);
  view.setConnection("open", true);
  assert.equal(header.dataset.canRetry, "true");
  assert.equal(retry.hidden, false);

  view.showSettlement({ status: "closed", players: [null, null], localSlot: 0 });
  assert.equal(shell.dataset.screen, "settlement");
  assert.equal(screen.dataset.screen, "settlement");
  view.destroy();
});

test("settlement layout tracks the number of visible actions", () => {
  const { root } = createFakeDom();
  const view = createView(root, "测试游戏", { mode: "duel" });
  view.mount({ reconnect() {}, lobbyAction() {}, exitSettlement() {}, retryCommunitySubmission() {} });
  const players = [{ name: "A" }, { name: "B" }];
  const getButtons = () => findAll(root, (node) => node.className === "whack-settlement-buttons")[0];

  view.showSettlement({ status: "waiting", players, localSlot: 0, scores: [undefined, undefined] });
  assert.equal(getButtons().dataset.count, "1");
  assert.equal(getButtons().children[0].hidden, true);
  view.setCommunitySubmission("failed", "提交失败");
  assert.equal(getButtons().dataset.count, "2");
  assert.equal(getButtons().children[0].hidden, false);
  view.setCommunitySubmission("submitting");
  assert.equal(getButtons().dataset.count, "1");
  assert.equal(getButtons().children[0].hidden, true);

  view.showSettlement({ status: "finished", players, localSlot: 0, scores: [undefined, undefined] });
  assert.equal(getButtons().dataset.count, "1");
  assert.equal(getButtons().children.length, 1);
  view.destroy();
});
