import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createTrafficLog } from "../src/traffic-log.js";
import {
  applyCommunityRoom, communityLobbyState, communitySettlementFromResult, fetchCommunityRoom, formatResultScore,
  readCommunityRoom, RESULT_RULE_CODES, startCommunityRoom, submitCommunityResult,
} from "../src/community-room.js";

test("HTTP logs show correlated request and response details while hiding credentials", async (t) => {
  const server = createServer(async (request, response) => {
    for await (const chunk of request) { void chunk; }
    response.writeHead(400, { "Content-Type": "text/plain" }).end("server diagnostic text");
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const room = readCommunityRoom(`http://127.0.0.1:${server.address().port}/?group_id=0&game_id=31&id=G_test`);
  const log = createTrafficLog();
  let output;
  log.subscribe((value) => { output = value; });
  await assert.rejects(applyCommunityRoom(room, "fixture-secret", { index: 2, status: 1, playerId: "10002" }, undefined, log));
  assert.match(output, /HTTP 发送 #(\d+)/);
  const id = output.match(/HTTP 发送 #(\d+)/)[1];
  assert.match(output, new RegExp(`HTTP 响应 #${id}`));
  assert.match(output, /\/games\/room\/apply/);
  assert.match(output, /chat_room_id/);
  assert.match(output, /"status": 400/);
  assert.match(output, /server diagnostic text/);
  assert.match(output, /\[已隐藏\]/);
  assert.doesNotMatch(output, /fixture-secret/);
});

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
  assert.equal(readCommunityRoom(`${origin}/?group_id=0&game_id=31&chat_room_id=G_test`).chatRoomId, "G_test");
  assert.throws(() => readCommunityRoom(`${origin}/?group_id=0&game_id=0&id=G_test`), /requires group_id/);
  assert.throws(() => readCommunityRoom(url, "http://api.example.com"), /requires HTTPS/);
});

test("community result requires every enabled numeric indicator before issuing a request", async () => {
  const room = readCommunityRoom("https://api.example.com/?group_id=0&game_id=31&chat_room_id=G_test");
  const rules = [{ rule_code: "MAX_SCORE" }, { rule_code: "PASS_FAIL" }];
  const distance = { type: "MAX_SCORE", score: 600 };
  await assert.rejects(submitCommunityResult(room, "test", [], [distance]), /未返回结算规则/);
  for (const incomplete of [[distance], [distance, distance], [distance, { type: "PASS_FAIL", score: "1" }]]) {
    await assert.rejects(submitCommunityResult(room, "test", rules, incomplete), /每项结算规则/);
  }
  for (const [type, score] of [[RESULT_RULE_CODES.DISTANCE, 1.5], [RESULT_RULE_CODES.TIME, -1], [RESULT_RULE_CODES.SCORE, 4.2]]) {
    await assert.rejects(submitCommunityResult(room, "test", [{ rule_code: type }], [{ type, score }]), /每项结算规则/);
  }
});

test("standard result rules format raw centimeter, millisecond and integer scores", () => {
  const { DISTANCE, TIME, SCORE } = RESULT_RULE_CODES;
  assert.equal(formatResultScore(42000, DISTANCE), "420 米");
  assert.equal(formatResultScore("12345", DISTANCE, "centimeter"), "123.45 米");
  assert.equal(formatResultScore(61999, TIME, "millisecond"), "01:01");
  assert.equal(formatResultScore(0, TIME), "00:00");
  assert.equal(formatResultScore(980, SCORE), "980");
  assert.equal(formatResultScore(undefined, DISTANCE), "—");
  assert.equal(formatResultScore(420, "MAX_SCORE", "米"), "420 米");
});

test("settlement only formats scores that belong to the configured standard rule", () => {
  const round = { players: [{ id: "101" }, { id: "102" }], localSlot: 0 };
  const rules = [{ rule_code: RESULT_RULE_CODES.TIME }];
  const result = communitySettlementFromResult({
    status: 250,
    winner_user_ids: [101],
    players: [
      { user_id: 101, scores: [{ type: RESULT_RULE_CODES.SCORE, score: 980 }, { type: RESULT_RULE_CODES.TIME, score: 65000 }] },
      { user_id: 102, scores: [{ type: RESULT_RULE_CODES.DISTANCE, score: 65000 }, { score: 14000 }] },
    ],
  }, round, rules);
  assert.equal(result.scoreRuleCode, RESULT_RULE_CODES.TIME);
  assert.deepEqual(result.scores, [65000, undefined]);
  assert.equal(formatResultScore(result.scores[0], result.scoreRuleCode, result.scoreUnit), "01:05");
});

test("omitted or empty winner_user_ids settles as a draw", () => {
  const round = { players: [{ id: "101" }, { id: "102" }], localSlot: 0 };
  const rules = [{ rule_code: RESULT_RULE_CODES.DISTANCE }];
  const players = [
    { user_id: 101, scores: [{ type: RESULT_RULE_CODES.DISTANCE, score: 0 }] },
    { user_id: 102, scores: [{ type: RESULT_RULE_CODES.DISTANCE, score: 0 }] },
  ];
  for (const extra of [{}, { winner_user_ids: null }, { winner_user_ids: [] }, { winner_user_ids: [101, 102] }]) {
    const result = communitySettlementFromResult({ status: 250, players, ...extra }, round, rules);
    assert.equal(result.status, "finished");
    assert.equal(result.winnerSlot, null);
    assert.deepEqual(result.scores, [0, 0]);
  }
});

test("room info sends authenticated form data and maps host, guest, seats and permissions", async (t) => {
  const requests = [];
  const info = {
    group_id: 0,
    game_id: 31,
    chat_room_id: "G_test+room",
    creator: { user_id: "10001", nick_name: "房主", head_img: "/avatars/blue.png" },
    user: { user_id: 10002, wim: { user_id: 10002, token: "fixture-wim-token", expires_in: 7200 } },
    players: [
      { index: 2, status: 1, user: { user_id: 10002, head_img: "/avatars/red.png" } },
      { index: 1, status: 1, user: { user_id: "10001", nick_name: "房主", head_img: "/avatars/blue.png" } },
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
  const { info: data, wimToken } = await fetchCommunityRoom(room, "fixture-token", "10002");
  assert.equal(wimToken, "fixture-wim-token");
  assert.deepEqual(data.user.wim, { user_id: 10002, expires_in: 7200 });
  assert.deepEqual(requests[0], {
    method: "POST",
    path: "/games/room/info",
    authorization: "Bearer fixture-token",
    contentType: "application/x-www-form-urlencoded",
    params: { group_id: "0", game_id: "31", chat_room_id: "G_test+room" },
  });
  assert.deepEqual(data.result_rules, info.result_rules);

  // Non-host seated in slot 2: no start permission, can cancel apply, cannot join another seat.
  assert.deepEqual(communityLobbyState(data, "10002"), {
    players: [
      { id: "10001", name: "房主", avatarUrl: "/avatars/blue.png", ready: true, isHost: true },
      { id: "10002", avatarUrl: "/avatars/red.png", ready: true, isHost: false },
    ],
    localSlot: 1,
    isHost: false,
    ready: true,
    canJoin: false,
    canReady: true,
    canStart: false,
    inProgress: false,
  });

  // Host seated in slot 1 with both seats filled: can start, cannot cancel apply.
  assert.deepEqual(communityLobbyState(data, "10001"), {
    players: [
      { id: "10001", name: "房主", avatarUrl: "/avatars/blue.png", ready: true, isHost: true },
      { id: "10002", avatarUrl: "/avatars/red.png", ready: true, isHost: false },
    ],
    localSlot: 0,
    isHost: true,
    ready: true,
    canJoin: false,
    canReady: false,
    canStart: true,
    inProgress: false,
  });

  // Only host seated in slot 1 (seat 2 empty): host cannot start until both seats are filled, and cannot cancel.
  const waitingForOpponent = { ...data, players: [info.players[1]] };
  const hostWaiting = communityLobbyState(waitingForOpponent, "10001");
  assert.equal(hostWaiting.isHost, true);
  assert.equal(hostWaiting.localSlot, 0);
  assert.equal(hostWaiting.canStart, false);
  assert.equal(hostWaiting.canReady, false);
  assert.equal(hostWaiting.canJoin, false);

  // Non-host not yet seated while seat 2 is open: can join seat 2, cannot start, cannot cancel.
  const guestJoining = communityLobbyState(waitingForOpponent, "10002");
  assert.equal(guestJoining.isHost, false);
  assert.equal(guestJoining.canJoin, true);
  assert.equal(guestJoining.canReady, false);
  assert.equal(guestJoining.canStart, false);

  // Locked room disables join, ready/cancel, and start.
  const lockedHost = communityLobbyState({ ...data, locked: true }, "10001");
  assert.equal(lockedHost.canJoin, false);
  assert.equal(lockedHost.canStart, false);
  const lockedGuest = communityLobbyState({ ...data, locked: true }, "10002");
  assert.equal(lockedGuest.canReady, false);
  const startedRoom = communityLobbyState({ ...data, status: 3 }, "10003");
  assert.equal(startedRoom.inProgress, true);
  assert.equal(startedRoom.canJoin, false);
  assert.equal(communityLobbyState({ ...data, status: 250 }, "10003").inProgress, false);

  await assert.rejects(fetchCommunityRoom(room, "fixture-token", "999"), /不匹配/);
  payload = { code: 404, msg: "unused", data: null };
  await assert.rejects(fetchCommunityRoom(room, "fixture-token", "10002"), /错误码 404/);
  status = 401;
  await assert.rejects(fetchCommunityRoom(room, "fixture-token", "10002"), /HTTP 401/);
});

test("community apply and start requests send form data and surface server errors", async (t) => {
  const requests = [];
  let status = 200;
  let payload = { code: 0, msg: "操作成功", data: null };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      params: Object.fromEntries(new URLSearchParams(body)),
    });
    response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");

  const origin = `http://127.0.0.1:${server.address().port}`;
  const room = readCommunityRoom(`${origin}/?group_id=10001&game_id=12&id=G_123456`);

  const playerId = "9007199254740993";
  await applyCommunityRoom(room, "fixture-token", { index: 2, status: 1, playerId });
  assert.deepEqual(requests[0], {
    method: "POST",
    path: "/games/room/apply",
    authorization: "Bearer fixture-token",
    params: {
      group_id: "10001", game_id: "12", chat_room_id: "G_123456", index: "2", status: "1", is_npc: "false",
      user_id: playerId,
    },
  });

  await applyCommunityRoom(room, "fixture-token", { index: 2, status: 0, playerId });
  assert.equal(requests[1].params.status, "0");
  assert.equal(requests[1].params.user_id, playerId);

  payload = { code: 0, msg: "游戏正式开启", data: {} };
  await startCommunityRoom(room, "fixture-token");
  assert.deepEqual(requests[2], {
    method: "POST",
    path: "/games/room/start",
    authorization: "Bearer fixture-token",
    params: { group_id: "10001", game_id: "12", chat_room_id: "G_123456" },
  });

  status = 400;
  payload = { code: 400, msg: "同一用户不能同时参加多局游戏", data: null };
  await assert.rejects(
    applyCommunityRoom(room, "fixture-token", { index: 2, status: 1, playerId }),
    /同一用户不能同时参加多局游戏/,
  );

  await assert.rejects(
    applyCommunityRoom(room, "fixture-token", { index: 0, status: 1, playerId }),
    /positive seat index/,
  );
  await assert.rejects(
    applyCommunityRoom(room, "fixture-token", { index: 2, status: 1 }),
    /缺少有效的 App 用户 ID/,
  );
  assert.equal(requests.length, 4);
});
