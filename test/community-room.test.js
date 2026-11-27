import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { communityLobbyState, fetchCommunityRoom, readCommunityRoom } from "../src/community-room.js";

test("community links use id for the chat room and keep IDs as decimal strings", () => {
  const origin = "https://game.example.com";
  const url = `${origin}/index.html?id=G_test%2Broom&group_id=0&game_id=9223372036854775807`;
  const room = readCommunityRoom(url, "https://api.example.com");
  assert.deepEqual(room, {
    groupId: "0",
    gameId: "9223372036854775807",
    chatRoomId: "G_test+room",
    endpoint: new URL("https://api.example.com/games/room/info"),
  });
  assert.equal(readCommunityRoom(`${url}&chat_room_id=G_other`).chatRoomId, "G_test+room");
  assert.equal(readCommunityRoom(`${origin}/?id=standalone`), null);
  assert.throws(() => readCommunityRoom(`${origin}/?group_id=0&game_id=31`), /requires group_id/);
  assert.throws(() => readCommunityRoom(`${origin}/?group_id=0&game_id=31&chat_room_id=G_test`), /requires group_id/);
  assert.throws(() => readCommunityRoom(`${origin}/?group_id=0&game_id=0&id=G_test`), /requires group_id/);
  assert.throws(() => readCommunityRoom(url, "http://api.example.com"), /requires HTTPS/);
});

test("room info sends authenticated form data and maps seats from server indices and status", async (t) => {
  const requests = [];
  const info = {
    group_id: 0,
    game_id: 31,
    chat_room_id: "G_test+room",
    user: { user_id: 10002 },
    players: [
      { index: 2, status: 1, user: { user_id: 10002, head_img: "/avatars/red.png" } },
      { index: 1, status: 0, user: { user_id: "10001" } },
    ],
    status: 1,
    locked: false,
    game_info: { game_name: "测试对局" },
    result_rules: [{ rule_code: "MAX_SCORE" }],
  };
  let payload = { code: 0, data: info };
  let status = 200;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      contentType: request.headers["content-type"],
      params: Object.fromEntries(new URLSearchParams(body)),
    });
    response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const origin = `http://127.0.0.1:${server.address().port}`;
  const room = readCommunityRoom(`${origin}/?group_id=0&game_id=31&id=G_test%2Broom&user_id=999`);
  await assert.rejects(fetchCommunityRoom(room, "", "10002"), /缺少游戏登录凭证/);
  assert.equal(requests.length, 0);
  const data = await fetchCommunityRoom(room, "fixture-token", "10002");
  assert.deepEqual(requests[0], {
    method: "POST",
    path: "/games/room/info",
    authorization: "Bearer fixture-token",
    contentType: "application/x-www-form-urlencoded",
    params: { group_id: "0", game_id: "31", chat_room_id: "G_test+room" },
  });
  assert.deepEqual(data.result_rules, info.result_rules);
  assert.deepEqual(communityLobbyState(data, "10002"), {
    players: [
      { id: "10001", avatarUrl: undefined, ready: false },
      { id: "10002", avatarUrl: "/avatars/red.png", ready: true },
    ],
    localSlot: 1,
    ready: true,
    canJoin: true,
  });
  assert.equal(communityLobbyState({ ...data, locked: true }, "10002").canJoin, false);

  await assert.rejects(fetchCommunityRoom(room, "fixture-token", "999"), /不匹配/);
  payload = { code: 404, msg: "unused", data: null };
  await assert.rejects(fetchCommunityRoom(room, "fixture-token", "10002"), /错误码 404/);
  status = 401;
  await assert.rejects(fetchCommunityRoom(room, "fixture-token", "10002"), /HTTP 401/);
});
