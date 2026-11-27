import { createGameIcon } from "./duel-brand.js";
import { normalizeLobbyState } from "./duel-state.js";

export function createDuelLobby(element, title, options, dispatch, trafficLog) {
  function button(className, label, action) {
    const control = element("button", className, label);
    control.type = "button";
    control.addEventListener("click", () => dispatch(action));
    return control;
  }

  const lobby = element("section", "whack-duel");
  const layout = element("div", "whack-duel-layout");
  lobby.append(layout);
  const toolbar = element("header", "whack-duel-toolbar");
  if (options.onMinimize) {
    const minimize = button("whack-duel-window whack-duel-minimize", undefined, { type: "minimize" });
    minimize.setAttribute("aria-label", "最小化大厅");
    toolbar.append(minimize);
  }
  if (options.onExit) {
    const exit = button("whack-duel-window whack-duel-exit", undefined, { type: "exit" });
    exit.setAttribute("aria-label", "退出大厅");
    toolbar.append(exit);
  }
  if (trafficLog) {
    const logButton = button("whack-duel-log-button", "日志", { type: "log" });
    const dialog = element("dialog", "whack-duel-log-dialog");
    const header = element("div", "whack-duel-log-header");
    const heading = element("h2", null, "服务器通信日志");
    const close = element("button", "whack-duel-log-close", "关闭");
    close.type = "button";
    close.addEventListener("click", () => dialog.close());
    header.append(heading, close);
    const log = element("pre", "whack-duel-log-content");
    const clear = element("button", "whack-duel-log-clear", "清空日志");
    clear.type = "button";
    clear.addEventListener("click", () => trafficLog.clear());
    dialog.append(header, log, clear);
    trafficLog.subscribe((value) => { log.textContent = value || "暂无通信记录"; });
    logButton.addEventListener("click", () => dialog.showModal());
    toolbar.append(logButton);
    lobby.append(dialog);
  }
  if (toolbar.childElementCount) lobby.prepend(toolbar);

  const hero = element("div", "whack-duel-hero");
  const logo = element("div", "whack-duel-logo");
  const icon = createGameIcon(element, options.iconUrl, "whack-duel-icon");
  const heading = element("h1", "whack-duel-heading", title);
  logo.append(icon);
  hero.append(logo, heading);

  const lineup = element("div", "whack-duel-lineup");
  const versus = element("div", "whack-duel-versus");
  const versusImage = element("img");
  versusImage.src = new URL("./assets/duel/versus.png", import.meta.url).href;
  versusImage.alt = "对战";
  versus.append(versusImage);

  const seats = ["蓝方", "红方"].map((team, slot) => {
    const join = button("whack-duel-seat", undefined, { type: "join", slot });
    join.dataset.slot = String(slot);
    join.setAttribute("aria-label", `加入${team}`);
    const info = element("div", "whack-duel-player-info");
    info.dataset.slot = String(slot);
    info.setAttribute("role", "status");
    const id = element("span", "whack-duel-player-id");
    const ready = element("span", "whack-duel-player-ready", "已准备");
    info.append(id, ready);
    return { join, info, id, ready, team };
  });
  lineup.append(seats[0].join, versus, seats[1].join);

  const details = element("div", "whack-duel-details");
  const roster = element("div", "whack-duel-roster");
  roster.append(seats[0].info, seats[1].info);
  details.append(roster);

  const controls = element("div", "whack-duel-controls");
  const readyButton = button("whack-duel-cta whack-duel-ready", "准备", { type: "ready" });
  const startButton = button("whack-duel-cta whack-duel-start", "开始对战", { type: "start" });
  controls.append(readyButton, startButton);
  const rules = element("section", "whack-duel-rules");
  const rulesText = element("p", "whack-duel-rules-text", options.rules);
  rules.append(element("h2", "whack-duel-rules-heading", "游戏规则"), rulesText);
  if (options.rules) details.append(rules);
  const error = element("p", "whack-duel-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  details.append(controls, error);
  layout.append(hero, lineup, details);

  let state = normalizeLobbyState({ players: [null, null] });
  let busy = false;

  function updateControls() {
    for (const [slot, { join }] of seats.entries()) {
      join.disabled = busy || !options.onAction || !state.canJoin || Boolean(state.players[slot]);
    }
    readyButton.disabled = busy || !options.onAction || !state.canReady;
    readyButton.setAttribute("aria-pressed", String(state.ready));
    readyButton.textContent = state.ready ? "取消准备" : "准备";
    startButton.disabled = busy || !options.onAction || !state.canStart || !state.players.every(Boolean);
  }

  function renderPlayers() {
    for (const [slot, { join, id, ready, team }] of seats.entries()) {
      const player = state.players[slot];
      id.textContent = player?.id ?? "等待玩家加入";
      ready.hidden = !player?.ready;
      join.setAttribute("aria-label", player ? `${team}玩家 ${player.id}` : `加入${team}`);
      join.replaceChildren();
      if (!player) continue;
      const avatar = element("span", "whack-duel-avatar");
      avatar.setAttribute("aria-hidden", "true");
      avatar.append(element("span", undefined, Array.from(player.id.trim())[0].toUpperCase()));
      if (player.avatarUrl) {
        const image = element("img", "whack-duel-avatar-image");
        image.alt = "";
        image.addEventListener("error", () => image.remove(), { once: true });
        image.src = player.avatarUrl;
        avatar.append(image);
      }
      join.append(avatar);
    }
    updateControls();
  }

  renderPlayers();
  return {
    element: lobby,
    updateBranding({ title: nextTitle, iconUrl, rules: nextRules }) {
      if (nextTitle) heading.textContent = nextTitle;
      if (iconUrl) icon.src = iconUrl;
      if (nextRules !== undefined) {
        rulesText.textContent = nextRules;
        if (nextRules) controls.before(rules);
        else rules.remove();
      }
    },
    update(nextState) {
      state = nextState;
      renderPlayers();
    },
    setBusy(value) {
      busy = value;
      updateControls();
    },
    setError(message) {
      error.textContent = message;
      error.hidden = !message;
    },
  };
}
