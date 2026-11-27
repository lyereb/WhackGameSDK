const maxId = 9_223_372_036_854_775_807n;

function decimalId(value) {
  const text = Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== "string" || !/^(0|[1-9]\d{0,18})$/.test(text) || BigInt(text) > maxId) return null;
  return text;
}

export function readCommunityRoom(pageUrl, apiBaseUrl) {
  const page = new URL(pageUrl);
  const params = page.searchParams;
  if (apiBaseUrl === undefined && !params.has("group_id") && !params.has("game_id")) {
    return null;
  }

  const groupId = decimalId(params.get("group_id"));
  const gameId = decimalId(params.get("game_id"));
  const chatRoomId = params.get("id")?.trim();
  if (groupId === null || !gameId || gameId === "0" || !chatRoomId) {
    throw new TypeError("Community PK URL requires group_id, game_id and id");
  }
  if (apiBaseUrl !== undefined && (typeof apiBaseUrl !== "string" || !apiBaseUrl.trim())) {
    throw new TypeError("roomApiBaseUrl must be a non-empty URL");
  }
  const endpoint = new URL("/games/room/info", apiBaseUrl === undefined ? page : new URL(apiBaseUrl, page));
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && local)) {
    throw new TypeError("Community PK room API requires HTTPS");
  }
  return { groupId, gameId, chatRoomId, endpoint };
}

export async function fetchCommunityRoom(room, authToken, playerId, signal, log) {
  if (!authToken) throw new Error("缺少游戏登录凭证，请从 App 重新进入。");
  log?.write("HTTP 发送 POST /games/room/info", {
    group_id: room.groupId, game_id: room.gameId, chat_room_id: room.chatRoomId,
  });
  const response = await fetch(room.endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${authToken}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      group_id: room.groupId,
      game_id: room.gameId,
      chat_room_id: room.chatRoomId,
    }),
    signal,
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) {
    log?.write("HTTP 响应", { status: response.status });
    throw new Error(`房间信息请求失败（HTTP ${response.status}）。`);
  }
  let result;
  try {
    result = await response.json();
  } catch {
    log?.write("HTTP 响应", { status: response.status, error: "响应格式无效" });
    throw new Error("服务器返回的房间数据格式无效。");
  }
  log?.write("HTTP 响应", { status: response.status, body: result });
  if (result?.code !== 0) {
    const suffix = Number.isSafeInteger(result?.code) ? `（错误码 ${result.code}）` : "";
    throw new Error(`服务器未能返回房间信息${suffix}。`);
  }
  const info = result.data;
  if (decimalId(info?.group_id) !== room.groupId || decimalId(info?.game_id) !== room.gameId ||
      info.chat_room_id !== room.chatRoomId || decimalId(info.user?.user_id) !== playerId ||
      !Array.isArray(info.players) || !Number.isInteger(info.status) || typeof info.locked !== "boolean") {
    throw new Error("房间信息与当前链接或玩家不匹配。");
  }
  return info;
}

export function communityLobbyState(info, playerId) {
  const players = [null, null];
  for (const seat of info.players) {
    if (seat?.index !== 1 && seat?.index !== 2) continue;
    const id = decimalId(seat.user?.user_id);
    if (!id || players[seat.index - 1] || (seat.status !== 0 && seat.status !== 1)) {
      throw new Error("服务器返回的房间座位数据无效。");
    }
    players[seat.index - 1] = {
      id,
      avatarUrl: typeof seat.user.head_img === "string" ? seat.user.head_img : undefined,
      ready: seat.status === 1,
    };
  }
  const localSlot = players.findIndex((player) => player?.id === playerId);
  return {
    players,
    localSlot: localSlot === -1 ? 0 : localSlot,
    ready: localSlot !== -1 && players[localSlot].ready,
    canJoin: info.status === 1 && !info.locked,
  };
}
