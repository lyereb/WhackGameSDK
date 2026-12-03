import { createDuelLobby } from "./duel-lobby.js";
import { createDuelSettlement } from "./duel-settlement.js";

const connectionLabels = {
  connecting: "正在连接服务器",
  open: "已连接",
  closed: "服务器连接已断开",
};

export function createView(root, title, lobbyOptions, showConnection = true, trafficLog, inspectClose, orientation = "portrait") {
  const document = root.ownerDocument;
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    if (tag === "button") node.dataset.whackButton = "";
    return node;
  }

  const shell = element("section", "whack-sdk");
  shell.dataset.orientation = orientation;
  const unbindButtonSounds = bindButtonSounds(shell);
  const header = element("header", "whack-sdk-header");
  header.hidden = !showConnection;
  const status = element("span", "whack-sdk-status");
  status.setAttribute("role", "status");
  const retry = element("button", "whack-sdk-button whack-sdk-button-secondary", "重新连接");
  retry.type = "button";
  retry.hidden = true;
  header.append(status, retry);

  const error = element("p", "whack-sdk-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const screen = element("div", "whack-sdk-screen");
  shell.append(header, error, screen);
  const restore = element("button", "whack-sdk-button whack-sdk-restore", "展开大厅");
  restore.type = "button";
  restore.hidden = true;
  function expand() {
    delete shell.dataset.minimized;
    restore.hidden = true;
  }
  restore.addEventListener("click", () => {
    expand();
    shell.querySelector(".whack-duel-minimize")?.focus({ preventScroll: true });
  });

  const toast = element("p", "whack-sdk-toast");
  toast.setAttribute("role", "status");
  function dismissToast() {
    clearTimeout(toastTimer);
    delete toast.dataset.visible;
    toast.textContent = "";
  }
  let toastTimer;
  function showToast(message) {
    clearTimeout(toastTimer);
    const layer = Array.from(shell.querySelectorAll("dialog[open]")).at(-1) ?? shell;
    if (toast.parentElement !== layer) layer.append(toast);
    toast.textContent = message;
    toast.dataset.visible = "";
    toastTimer = setTimeout(dismissToast, 2600);
  }

  const countdown = element("div", "whack-sdk-countdown");
  countdown.setAttribute("role", "status");
  countdown.setAttribute("aria-live", "assertive");
  countdown.setAttribute("aria-atomic", "true");
  countdown.hidden = true;
  function hideCountdown() {
    countdown.hidden = true;
    countdown.replaceChildren();
  }
  function closeExitConfirm() {
    if (lobby.exitConfirm?.open) lobby.exitConfirm.close();
  }
  function showCountdown(step) {
    closeExitConfirm();
    expand();
    dismissToast();
    if (debug?.dialog.open) debug.dialog.close();
    const stage = element("div", "whack-sdk-countdown-stage");
    const ring = element("span", "whack-sdk-countdown-ring");
    ring.setAttribute("aria-hidden", "true");
    const number = element("span", "whack-sdk-countdown-number", String(step));
    number.dataset.step = String(step);
    const label = element("span", "whack-sdk-countdown-label", "准备开始");
    stage.append(ring, number, label);
    countdown.replaceChildren(stage);
    countdown.hidden = false;
  }

  let actions;
  let settlementView;
  let iconUrl = lobbyOptions.iconUrl;
  function setScreen(name, content) {
    shell.dataset.screen = name;
    screen.dataset.screen = name;
    screen.replaceChildren(content);
  }

  const lobby = createDuelLobby(element, title, lobbyOptions, (action) => actions.lobbyAction(action), showToast);
  const debug = trafficLog && createDebugPanel(element, trafficLog, {
    inspectUser: () => actions.inspectAppUser(), scanBridges: () => actions.scanBridges(), inspectClose, showToast,
  });
  if (debug) shell.append(debug.dialog);
  shell.append(lobby.notice, lobby.exitConfirm, countdown, restore, toast);

  return {
    mount(nextActions) {
      actions = nextActions;
      retry.addEventListener("click", () => {
        if (actions.reconnect()) retry.closest("dialog")?.close();
        else showToast("当前无法重新连接，请稍候");
      });
      root.append(shell);
    },
    minimize() {
      closeExitConfirm();
      dismissToast();
      shell.dataset.minimized = "";
      restore.hidden = false;
      restore.focus({ preventScroll: true });
    },
    showToast,
    setConnection(state, canRetry = state === "closed") {
      header.hidden = false;
      header.dataset.connection = state;
      header.dataset.canRetry = String(Boolean(canRetry));
      status.textContent = connectionLabels[state];
      status.dataset.connection = state;
      retry.hidden = !canRetry;
    },
    setError(message) {
      error.textContent = message;
      error.hidden = !message;
    },
    showLobby() {
      hideCountdown();
      settlementView = undefined;
      if (debug) {
        debug.connection.append(header);
        lobby.toolbar.append(debug.button);
      } else header.remove();
      setScreen("lobby", lobby.element);
      screen.scrollTop = 0;
    },
    updateLobby: lobby.update,
    updateRoomBranding({ title: nextTitle, iconUrl: nextIconUrl, rules }) {
      title = nextTitle || title;
      iconUrl = nextIconUrl || iconUrl;
      lobby.updateBranding({ title, iconUrl, rules });
    },
    setLobbyBusy: lobby.setBusy,
    setLobbyError: lobby.setError,
    showLobbyStarted: lobby.showStarted,
    showRoomReleased: lobby.showRoomReleased,
    showConnectionFailure: lobby.showConnectionFailure,
    clearConnectionFailure: lobby.clearConnectionFailure,
    showCountdown,
    hideCountdown,
    showGame() {
      closeExitConfirm();
      expand();
      dismissToast();
      if (debug?.dialog.open) debug.dialog.close();
      const container = element("div", "whack-sdk-game");
      shell.prepend(header);
      setScreen("playing", container);
      screen.scrollTop = 0;
      return container;
    },
    showSettlement(result) {
      closeExitConfirm();
      hideCountdown();
      expand();
      dismissToast();
      const oldStatus = settlementView?.element.dataset.status;
      settlementView = createDuelSettlement(element, { title, iconUrl, actions, result });
      if (debug) {
        if (header.parentElement !== debug.connection) debug.connection.append(header);
        settlementView.element.prepend(debug.button);
      } else if (header.parentElement !== shell) shell.prepend(header);
      setScreen("settlement", settlementView.element);
      if (oldStatus !== result.status) {
        shell.scrollTop = 0;
        screen.scrollTop = 0;
      }
    },
    setSettlementUpload(value, failed) { settlementView?.setUploadStatus(value, failed); },
    setCommunitySubmission(state, message) { settlementView?.setCommunitySubmission(state, message); },
    destroy() {
      closeExitConfirm();
      hideCountdown();
      dismissToast();
      unbindButtonSounds();
      shell.remove();
    },
  };
}

function bindButtonSounds(shell) {
  const host = shell.ownerDocument.defaultView;
  const AudioContext = host?.AudioContext ?? host?.webkitAudioContext;
  if (!AudioContext) return () => {};
  let audio;

  async function playClick(event) {
    if (!event.isTrusted || !event.target?.closest?.("button[data-whack-button]")) return;
    try {
      const context = audio ??= new AudioContext();
      if (context.state !== "running") await context.resume();
      if (audio !== context || context.state !== "running") return;

      const tone = context.createOscillator();
      const volume = context.createGain();
      const start = context.currentTime;
      const end = start + 0.065;
      tone.frequency.setValueAtTime(760, start);
      tone.frequency.exponentialRampToValueAtTime(490, end);
      volume.gain.setValueAtTime(0.0001, start);
      volume.gain.exponentialRampToValueAtTime(0.065, start + 0.005);
      volume.gain.exponentialRampToValueAtTime(0.0001, end);
      tone.connect(volume).connect(context.destination);
      tone.onended = () => volume.disconnect();
      tone.start(start);
      tone.stop(end);
    } catch {
      // Audio restrictions and device failures must leave button actions usable.
    }
  }

  // Capture clicks before button handlers replace the screen or close the host WebView.
  shell.addEventListener("click", playClick, true);
  return () => {
    shell.removeEventListener("click", playClick, true);
    const context = audio;
    audio = undefined;
    if (context && context.state !== "closed") void context.close().catch(() => {});
  };
}

async function copyLogText(dialog, value) {
  const document = dialog.ownerDocument;
  try {
    const clipboard = document.defaultView?.navigator.clipboard;
    if (clipboard?.writeText) {
      await clipboard.writeText(value);
      return true;
    }
  } catch {
    // Some App WebViews restrict the Clipboard API and still support selection-based copying.
  }

  if (!dialog.open || typeof document.execCommand !== "function") return false;
  const previousFocus = document.activeElement;
  const selection = document.createElement("textarea");
  selection.className = "whack-duel-log-copy-field";
  selection.readOnly = true;
  selection.value = value;
  dialog.append(selection);
  try {
    selection.focus({ preventScroll: true });
    selection.select();
    selection.setSelectionRange(0, value.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    selection.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

function createDebugPanel(element, trafficLog, { inspectUser, scanBridges, inspectClose, showToast }) {
  const dialog = element("dialog", "whack-duel-log-dialog");
  dialog.setAttribute("aria-label", "调试");
  const header = element("div", "whack-duel-log-header");
  const connection = element("div", "whack-duel-debug-connection");
  const tools = element("div", "whack-duel-debug-actions");
  const log = element("pre", "whack-duel-log-content");
  const footer = element("div", "whack-duel-log-footer");
  let logText = "";

  function button(className, label, onClick) {
    const control = element("button", className, label);
    control.type = "button";
    control.addEventListener("click", onClick);
    return control;
  }

  const runTool = (tool) => async () => {
    await tool();
    log.scrollTop = log.scrollHeight;
  };
  header.append(element("h2", null, "调试"), button("whack-duel-log-close", "关闭", () => dialog.close()));
  tools.append(
    button("whack-duel-log-close", "调用 JSQueryInitInfo", runTool(inspectUser)),
    button("whack-duel-log-close", "扫描原生桥", runTool(scanBridges)),
    button("whack-duel-log-close", "检查 close", runTool(inspectClose)),
  );
  footer.append(
    button("whack-duel-log-copy", "复制日志", async () => {
      if (!logText) {
        showToast("暂无日志可复制");
        return;
      }
      const copied = await copyLogText(dialog, logText);
      if (dialog.open) showToast(copied ? "日志已复制" : "复制失败，请重试");
    }),
    button("whack-duel-log-clear", "清空日志", () => trafficLog.clear()),
  );
  dialog.append(header, connection, tools, element("h3", "whack-duel-log-heading", "服务器通信日志"), log, footer);
  trafficLog.subscribe((value) => {
    logText = value;
    log.textContent = logText || "暂无通信记录";
  });
  return {
    dialog,
    connection,
    button: button("whack-duel-log-button", "调试", () => { if (!dialog.open) dialog.showModal(); }),
  };
}

