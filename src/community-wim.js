function parseJsonMaybe(value) {
  if (typeof value !== "string") return value;
  return JSON.parse(value);
}

function sameDecimalId(value, expected) {
  if (value === undefined || value === null) return false;
  const text = Number.isSafeInteger(value) ? String(value) : String(value);
  return text === expected;
}

export function createCommunityWimClient({
  url, roomId, playerId, WebSocketImpl = globalThis.WebSocket, log,
  onStatus, onJoined, onEvent, onReleased, onError,
}) {
  if (typeof WebSocketImpl !== "function") {
    throw new Error("WebSocket is not available in this environment");
  }
  const baseUrl = url instanceof URL ? new URL(url.href) : new URL(url);
  const logUrl = `${baseUrl.origin}${baseUrl.pathname}`;
  const joinTimeoutMs = 10000;
  let socket;
  let attempt;
  let attemptCount = 0;
  let sentMessageSeq = 0;
  let status = "idle";
  let joined = false;
  let released = false;
  let joinTimer;

  function writeLog(label, details, connectionAttempt = attempt) {
    if (!log || !connectionAttempt) return;
    log.write(`${label} #${connectionAttempt.number}`, {
      url: logUrl,
      room_id: roomId,
      stage: connectionAttempt.stage,
      elapsed_ms: Math.round(performance.now() - connectionAttempt.startedAt),
      ...details,
    });
  }

  function redactToken(text, token) {
    if (typeof text !== "string" || !token) return text;
    return text.replaceAll(token, "[已隐藏]").replaceAll(encodeURIComponent(token), "[已隐藏]");
  }

  function socketFailure(message, error, token) {
    const detail = redactToken(error?.message, token);
    return new Error(detail ? `${message} ${detail}` : message);
  }

  function setStatus(next, error) {
    if (status === next) return;
    status = next;
    if (next !== "connecting") clearTimeout(joinTimer);
    writeLog("WIM 连接状态", { status: next, message: error?.message });
    onStatus?.(next, error);
  }

  function sendRaw(current, message) {
    if (socket !== current || current.readyState !== WebSocketImpl.OPEN) return false;
    current.send(JSON.stringify(message));
    writeLog("WIM 发送", { message });
    return true;
  }

  function handleMessage(current, raw, token) {
    if (socket !== current) return;
    let envelope;
    try {
      const text = typeof raw === "string"
        ? raw
        : new TextDecoder().decode(raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw);
      envelope = JSON.parse(text);
    } catch (error) {
      onError?.(new Error("WIM 消息 JSON 解析失败", { cause: error }));
      return;
    }
    writeLog("WIM 接收", { message: envelope });

    const { type, payload } = envelope ?? {};
    if (type === "connection.ready") {
      if (payload?.user_id !== undefined && playerId && !sameDecimalId(payload.user_id, playerId)) {
        closeSocket(new Error("WIM 连接用户与当前玩家不匹配。"));
        return;
      }
      attempt.stage = "joining_room";
      try {
        sendRaw(current, { type: "room.join", payload: { room_id: roomId } });
      } catch (error) {
        closeSocket(socketFailure("WIM 发送入房请求失败。", error, token));
      }
      return;
    }

    if (type === "room.joined") {
      if (payload?.room_id !== roomId) return;
      joined = true;
      attempt.stage = "joined";
      setStatus("open");
      onJoined?.();
      return;
    }

    if (type === "room.left") {
      if (payload?.room_id === roomId) joined = false;
      return;
    }

    if (type === "room.released") {
      if (payload?.room_id !== roomId) return;
      released = true;
      closeSocket();
      onReleased?.();
      return;
    }

    if (type === "message.created") {
      const message = payload?.message;
      if (!message || message.room_id !== roomId) return;
      let content;
      let eventData;
      try {
        content = parseJsonMaybe(message.content);
        if (!content || typeof content !== "object" || typeof content.event !== "string") {
          return;
        }
        eventData = content.data === undefined ? undefined : parseJsonMaybe(content.data);
      } catch (error) {
        onError?.(new Error("WIM 房间事件解析失败", { cause: error }));
        return;
      }
      onEvent?.({ event: content.event, data: eventData, message });
    }
  }

  function connect(token) {
    if (released || socket) return false;
    const connectUrl = new URL(baseUrl.href);
    connectUrl.searchParams.set("token", token);
    const currentAttempt = { number: ++attemptCount, stage: "handshake", startedAt: performance.now() };
    attempt = currentAttempt;
    writeLog("WIM 连接", { player_id: playerId, join_timeout_ms: joinTimeoutMs });
    setStatus("connecting");

    let current;
    try {
      current = new WebSocketImpl(connectUrl.href);
    } catch (error) {
      setStatus("closed", socketFailure("WIM WebSocket 初始化失败。", error, token));
      return false;
    }
    socket = current;
    joined = false;
    joinTimer = setTimeout(() => closeSocket(new Error("WIM 加入聊天室超时。")), joinTimeoutMs);

    current.addEventListener("open", () => {
      if (socket !== current) return;
      currentAttempt.stage = "waiting_ready";
      writeLog("WIM WebSocket 握手成功");
    });
    current.addEventListener("message", ({ data }) => handleMessage(current, data, token));
    current.addEventListener("error", () => {
      if (socket !== current) return;
      writeLog("WIM WebSocket 错误", { ready_state: current.readyState });
      closeSocket(new Error("WIM WebSocket 连接错误。"));
    });
    current.addEventListener("close", ({ code, reason, wasClean }) => {
      writeLog("WIM WebSocket 关闭", { code, reason: redactToken(reason, token), was_clean: wasClean }, currentAttempt);
      if (socket !== current) return;
      socket = undefined;
      joined = false;
      const detail = Number.isInteger(code) ? `（关闭码 ${code}）` : "";
      setStatus("closed", new Error(`WIM WebSocket 连接已断开${detail}。`));
    });
    return true;
  }

  function disconnect() {
    const current = socket;
    if (joined && !released && current?.readyState === WebSocketImpl.OPEN) {
      try {
        sendRaw(current, { type: "room.leave", payload: { room_id: roomId } });
      } catch {
        // Best-effort leave before closing socket.
      }
    }
    closeSocket();
  }

  function closeSocket(error) {
    const current = socket;
    socket = undefined;
    joined = false;
    try {
      current?.close();
    } catch {
      // Ignore close failures on teardown.
    }
    setStatus("closed", error);
  }

  function nextClientMessageId() {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
    sentMessageSeq += 1;
    return `wim-${playerId || "u"}-${Date.now()}-${sentMessageSeq}`;
  }

  function sendEvent(event, data) {
    if (typeof event !== "string" || !event.trim()) {
      throw new TypeError("WIM event name must be a non-empty string");
    }
    if (!joined || released || !socket || socket.readyState !== WebSocketImpl.OPEN) {
      throw new Error("The WIM chat room is disconnected");
    }
    const content = JSON.stringify(data === undefined ? { event } : { event, data });
    const sent = sendRaw(socket, {
      type: "message.send",
      payload: {
        room_id: roomId,
        client_message_id: nextClientMessageId(),
        message_type: "custom",
        content,
      },
    });
    if (!sent) throw new Error("The WIM chat room is disconnected");
    return true;
  }

  return {
    connect,
    disconnect,
    sendEvent,
    get status() { return status; },
    get joined() { return joined; },
    get released() { return released; },
  };
}
