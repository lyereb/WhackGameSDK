import assert from "node:assert/strict";
import test from "node:test";
import { createDuelLobby } from "../src/duel-lobby.js";
import { normalizeLobbyState } from "../src/duel-state.js";

function createFakeElement(tag, className, text) {
  const listeners = new Map();
  const attributes = new Map();
  const node = {
    tagName: tag.toUpperCase(),
    className: className ?? "",
    textContent: text ?? "",
    hidden: false,
    disabled: false,
    open: false,
    isConnected: true,
    dataset: {},
    children: [],
    parent: null,
    get childElementCount() { return this.children.length; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    getBoundingClientRect() { return { left: 100, right: 300, top: 100, bottom: 260 }; },
    append(...items) {
      for (const item of items) {
        item.parent = this;
        this.children.push(item);
      }
    },
    prepend(...items) {
      for (const item of items.reverse()) {
        item.parent = this;
        this.children.unshift(item);
      }
    },
    before(item) {
      if (!this.parent) return;
      const index = this.parent.children.indexOf(this);
      if (index !== -1) {
        item.parent = this.parent;
        this.parent.children.splice(index, 0, item);
      }
    },
    remove() {
      if (!this.parent) return;
      const index = this.parent.children.indexOf(this);
      if (index !== -1) this.parent.children.splice(index, 1);
      this.parent = null;
    },
    replaceChildren(...items) {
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
    click(event = {}) {
      if (this.disabled || this.hidden) return;
      for (const listener of listeners.get("click") ?? []) listener({ target: this, ...event });
    },
  };
  return node;
}

function findAll(root, predicate, results = []) {
  if (predicate(root)) results.push(root);
  for (const child of root.children) findAll(child, predicate, results);
  return results;
}

function unavailable(control) {
  return control.getAttribute("aria-disabled") === "true";
}

function byClass(root, name) {
  return findAll(root, (node) => node.className.split(" ").includes(name));
}

test("community duel lobby distinguishes host and guest controls, host badge, and two-seat start requirement", () => {
  const dispatched = [];
  const toasts = [];
  const lobby = createDuelLobby(
    createFakeElement,
    "猜猜乐",
    { communityRoom: true },
    (action) => dispatched.push(action),
    (message) => toasts.push(message),
  );

  const seats = byClass(lobby.element, "whack-duel-seat");
  const hostBadges = byClass(lobby.element, "whack-duel-player-host");
  const playerIds = byClass(lobby.element, "whack-duel-player-id");
  const [controls] = byClass(lobby.element, "whack-duel-controls");
  const [readyButton] = byClass(lobby.element, "whack-duel-ready");
  const [startButton] = byClass(lobby.element, "whack-duel-start");

  assert.equal(controls.hidden, true);
  assert.equal(unavailable(readyButton), true);
  assert.ok(seats.every(unavailable));

  // Host seated in left slot 0 alone: host badge visible, cancel button hidden, start button visible but disabled.
  lobby.update(normalizeLobbyState({
    players: [{ id: "20001", name: "房主A", ready: true, isHost: true }, null],
    localSlot: 0,
    isHost: true,
    ready: true,
    canJoin: false,
    canReady: false,
    canStart: false,
  }));
  assert.equal(lobby.element.dataset.role, "host");
  assert.equal(playerIds[0].textContent, "房主A");
  assert.equal(hostBadges[0].hidden, false);
  assert.equal(hostBadges[1].hidden, true);
  assert.equal(readyButton.hidden, true);
  assert.equal(startButton.hidden, false);
  assert.equal(unavailable(startButton), true);
  assert.equal(controls.dataset.count, "1");
  assert.equal(unavailable(seats[0]), true);
  assert.equal(unavailable(seats[1]), true);
  startButton.click();
  assert.deepEqual(toasts, ["等待玩家加入"]);
  assert.deepEqual(dispatched, []);

  // Opponent fills right slot 1: host can now click start.
  lobby.update(normalizeLobbyState({
    players: [
      { id: "20001", name: "房主A", ready: true, isHost: true },
      { id: "20002", name: "玩家B", ready: true, isHost: false },
    ],
    localSlot: 0,
    isHost: true,
    ready: true,
    canJoin: false,
    canReady: false,
    canStart: true,
  }));
  assert.equal(readyButton.hidden, true);
  assert.equal(startButton.hidden, false);
  assert.equal(unavailable(startButton), false);
  startButton.click();
  assert.deepEqual(dispatched, [{ type: "start" }]);

  // Guests join from an empty seat.
  lobby.update(normalizeLobbyState({
    players: [{ id: "20001", name: "房主A", ready: true, isHost: true }, null],
    localSlot: 0,
    isHost: false,
    ready: false,
    canJoin: true,
    canReady: false,
    canStart: false,
  }));
  assert.equal(lobby.element.dataset.role, "guest");
  assert.equal(startButton.hidden, true);
  assert.equal(readyButton.hidden, true);
  assert.equal(controls.hidden, true);
  assert.equal(unavailable(seats[0]), true);
  assert.equal(unavailable(seats[1]), false);
  seats[1].click();
  assert.deepEqual(dispatched.at(-1), { type: "join", slot: 1 });

  // Guest seated in slot 1: start button still hidden, self avatar is clickable to cancel apply, host avatar stays disabled.
  lobby.update(normalizeLobbyState({
    players: [
      { id: "20001", name: "房主A", ready: true, isHost: true },
      { id: "20002", name: "玩家B", ready: true, isHost: false },
    ],
    localSlot: 1,
    isHost: false,
    ready: true,
    canJoin: false,
    canReady: true,
    canStart: false,
  }));
  assert.equal(startButton.hidden, true);
  assert.equal(unavailable(seats[0]), true);
  assert.equal(seats[0].dataset.cancelable, undefined);
  assert.equal(unavailable(seats[1]), false);
  assert.equal(seats[1].dataset.cancelable, "true");
  seats[1].click();
  assert.deepEqual(dispatched.at(-1), { type: "ready" });

  assert.equal(readyButton.hidden, false);
  assert.equal(unavailable(readyButton), false);
  assert.equal(readyButton.textContent, "取消报名");
  assert.equal(controls.hidden, false);
  assert.equal(controls.dataset.count, "1");
  readyButton.click();
  assert.deepEqual(dispatched.at(-1), { type: "ready" });
});

test("standalone duel lobby keeps both ready and start buttons visible by default", () => {
  const lobby = createDuelLobby(
    createFakeElement,
    "点击挑战",
    { onAction() {} },
    () => {},
  );
  const [controls] = byClass(lobby.element, "whack-duel-controls");
  const [readyButton] = byClass(lobby.element, "whack-duel-ready");
  const [startButton] = byClass(lobby.element, "whack-duel-start");

  assert.equal(readyButton.hidden, false);
  assert.equal(readyButton.textContent, "准备");
  assert.equal(startButton.hidden, false);
  assert.equal(unavailable(startButton), true);
  assert.equal(controls.dataset.count, "2");
});

test("lobby exit button opens confirmation dialog, backdrop closes it, and confirm dispatches exit", () => {
  const dispatched = [];
  const lobby = createDuelLobby(
    createFakeElement,
    "猜猜乐",
    { communityRoom: true },
    (action) => dispatched.push(action),
  );
  const [exitButton] = byClass(lobby.element, "whack-duel-exit");
  const [message] = byClass(lobby.exitConfirm, "whack-duel-confirm-message");
  const [cancelButton] = byClass(lobby.exitConfirm, "whack-duel-confirm-cancel");
  const [okButton] = byClass(lobby.exitConfirm, "whack-duel-confirm-ok");

  // Guest not seated: clicking exit opens dialog without dispatching exit yet.
  lobby.update(normalizeLobbyState({
    players: [{ id: "20001", ready: true, isHost: true }, null],
    localSlot: 0,
    isHost: false,
    ready: false,
    canJoin: true,
    canReady: false,
    canStart: false,
  }));
  exitButton.click();
  assert.equal(lobby.exitConfirm.open, true);
  assert.equal(message.textContent, "确定要退出当前游戏吗？");
  assert.deepEqual(dispatched, []);

  // Clicking inside dialog area does not close it; clicking outside (backdrop) closes it.
  lobby.exitConfirm.click({ clientX: 200, clientY: 180 });
  assert.equal(lobby.exitConfirm.open, true);
  lobby.exitConfirm.click({ clientX: 20, clientY: 20 });
  assert.equal(lobby.exitConfirm.open, false);
  assert.deepEqual(dispatched, []);

  // Seated guest: message mentions automatic unapply; cancel closes without exit; ok closes and dispatches exit.
  lobby.update(normalizeLobbyState({
    players: [{ id: "20001", ready: true, isHost: true }, { id: "20002", ready: true, isHost: false }],
    localSlot: 1,
    isHost: false,
    ready: true,
    canJoin: false,
    canReady: true,
    canStart: false,
  }));
  exitButton.click();
  assert.equal(lobby.exitConfirm.open, true);
  assert.match(message.textContent, /取消报名/);
  cancelButton.click();
  assert.equal(lobby.exitConfirm.open, false);
  assert.deepEqual(dispatched, []);

  exitButton.click();
  assert.equal(lobby.exitConfirm.open, true);
  okButton.click();
  assert.equal(lobby.exitConfirm.open, false);
  assert.deepEqual(dispatched, [{ type: "exit" }]);
});

test("updateBranding inserts and updates rules inside details before actions, never inside actions", () => {
  const lobby = createDuelLobby(
    createFakeElement,
    "默认标题",
    { communityRoom: true },
    () => {},
  );
  const [details] = byClass(lobby.element, "whack-duel-details");
  const [actions] = byClass(lobby.element, "whack-duel-actions");
  assert.equal(byClass(lobby.element, "whack-duel-rules").length, 0);

  lobby.updateBranding({ title: "色块大战", rules: "操作你的角色开始对地图染色！" });
  const [rules] = byClass(lobby.element, "whack-duel-rules");
  assert.equal(rules.parent, details);
  assert.equal(details.children.indexOf(rules), details.children.indexOf(actions) - 1);
  assert.equal(byClass(actions, "whack-duel-rules").length, 0);

  // Repeated branding updates do not duplicate or reparent rules.
  lobby.updateBranding({ rules: "抢占更多的复活点！" });
  assert.equal(byClass(details, "whack-duel-rules").length, 1);
  assert.equal(byClass(actions, "whack-duel-rules").length, 0);

  // Clearing rules removes the section cleanly.
  lobby.updateBranding({ rules: "" });
  assert.equal(byClass(lobby.element, "whack-duel-rules").length, 0);
});
