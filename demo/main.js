import { createGameSdkFromConfig } from "../src/index.js";

const forceButton = document.querySelector("#force-end");
const closeButton = document.querySelector("#close-server");
const root = document.querySelector("#game");
const serverPanel = document.querySelector("#demo-server");
const dock = document.querySelector("#lobby-dock");
const restoreButton = document.querySelector("#restore-lobby");
const preview = new URLSearchParams(location.search);
const target = 3;
const localPlayers = [{ id: "蓝方-2048" }, { id: "红方-0724" }];
const players = [null, null];
let ready = false;
let client;
let gameId;
let active;
let nextRound = 1;
let removeHitListener;
let pendingResult;
const leaderboard = new Map();

function push(type, roundId, payload) {
  client?.onMessage({ type, gameId, roundId, payload });
}

function settle(status, result = {}) {
  const { id, hits } = active;
  clearTimeout(pendingResult);
  active = undefined;
  const scores = [hits, 2];
  const winnerSlot = hits === 2 ? null : Number(hits < 2);
  push("round.result", id, status === "closed"
    ? { status }
    : { status, scores, winnerSlot, ...result });
}

function startRound() {
  active = { id: `demo-${nextRound++}`, hits: 0 };
  ready = false;
  push("round.start", active.id, { target });
}

const transport = {
  connect(callbacks) {
    client = callbacks;
    callbacks.onStatus("open");
  },
  send(message) {
    if (message.type === "game.join") {
      gameId = message.gameId;
      return;
    }
    if (!active || message.roundId !== active.id) return;
    if (message.type === "demo.hit") active.hits += 1;
    if (message.type === "round.finish") {
      push("round.result", active.id, { status: "waiting", score: active.hits });
      pendingResult = setTimeout(() => settle("finished"), 6000);
    }
  },
  disconnect() {
    client = undefined;
  },
};

const sdk = await createGameSdkFromConfig({
  root,
  orientation: preview.get("orientation") ?? undefined,
  transport,
  lobby: {
    onAction({ type, slot }) {
      if (type === "join") {
        players[slot] = localPlayers[slot];
      } else if (type === "ready") {
        ready = !ready;
      } else if (type === "start") {
        startRound();
      }
      updateLobby();
    },
    onMinimize() {
      hideLobby("展开大厅");
    },
    onExit() {
      players.fill(null);
      ready = false;
      updateLobby();
      hideLobby("重新进入大厅");
    },
  },
  settlement: {
    async onUpload({ roundId, playerId, score }) {
      await new Promise((resolve) => setTimeout(resolve, 350));
      leaderboard.set(roundId, { playerId, score });
    },
    onExit() {
      clearTimeout(pendingResult);
      active = undefined;
    },
  },
  game: {
    prepare({ container, payload }) {
      const play = document.createElement("div");
      play.className = "demo-play";
      play.innerHTML = '<h2>点击挑战</h2><p></p><button type="button">击中目标</button>';
      play.querySelector("p").textContent = `命中 0 / ${payload.target}`;
      container.append(play);
    },
    start({ container, payload, finish, send }) {
      if (container.closest('[data-orientation="landscape"]')) container.append(serverPanel);
      serverPanel.hidden = false;
      const play = container.querySelector(".demo-play");
      const progress = play.querySelector("p");
      const button = play.querySelector("button");
      const goal = payload.target;
      let hits = 0;
      const updateProgress = () => { progress.textContent = `命中 ${hits} / ${goal}`; };
      const hit = () => {
        send("demo.hit");
        hits += 1;
        updateProgress();
        if (hits >= goal) finish({ hits });
      };
      updateProgress();
      button.addEventListener("click", hit);
      removeHitListener = () => button.removeEventListener("click", hit);
      button.focus();
    },
    stop() {
      serverPanel.hidden = true;
      removeHitListener?.();
      removeHitListener = undefined;
    },
  },
  onError: (error, operation) => console.error(operation, error),
}).catch((error) => {
  const message = document.createElement("p");
  message.setAttribute("role", "alert");
  message.textContent = "无法加载 SDK 配置，请检查 sdk.config.json。";
  root.append(message);
  throw error;
});

function updateLobby() {
  sdk.updateLobby({
    players: players.map((player) => player && { ...player, ready }),
    canReady: players.every(Boolean),
    ready,
    canStart: players.every(Boolean) && ready,
  });
}

function hideLobby(label) {
  root.hidden = true;
  restoreButton.textContent = label;
  dock.hidden = false;
  restoreButton.focus();
}

forceButton.addEventListener("click", () => {
  if (!active) return;
  push("round.forceEnd", active.id);
  settle("finished");
});

closeButton.addEventListener("click", () => {
  if (active) settle("closed");
});

restoreButton.addEventListener("click", () => {
  dock.hidden = true;
  root.hidden = false;
  root.querySelector("button:enabled")?.focus();
});

sdk.start();

const settlementPreview = preview.get("settlement");
if (["waiting", "finished", "closed"].includes(settlementPreview)) {
  players[0] = localPlayers[0];
  players[1] = localPlayers[1];
  updateLobby();
  startRound();
  if (settlementPreview === "waiting") {
    push("round.forceEnd", active.id);
    push("round.result", active.id, { status: "waiting", score: "1,280" });
  } else {
    settle(settlementPreview, { scores: ["1,280", "1,060"], winnerSlot: 0 });
  }
}
