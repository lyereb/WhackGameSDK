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
    dataset: {},
    children: [],
    parent: null,
    get childElementCount() { return this.children.length; },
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
    click() {
      if (this.disabled || this.hidden) return;
      for (const listener of listeners.get("click") ?? []) listener();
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
    undefined,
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
