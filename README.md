# 网页游戏 SDK 接入指南

适用版本 0.1.46。SDK 提供服务器通信入口、游戏大厅和结算页。每个游戏实现进入玩法与停止玩法两个回调。社群 PK 的游戏 ID 由开局链接提供。

## 新游戏接入清单

1. 从原游戏的核心玩法中提炼出**一局独立、能在约定时限内结束的双人 PK**。按[游戏端 PK 玩法](#游戏端-pk-玩法)定义玩法目标、双方条件、计时、结束条件和成绩规则。
2. 按[安装和初始化](#安装和初始化)接入 SDK 并配置 `sdk.config.json`，通过[游戏生命周期](#游戏生命周期)接入 PK 局，验证两端开局、正常完成、到时结束和成绩提交。
3. **统一打包是必做项，静态游戏也要接入。** 将 SDK 自带的 [打包游戏.cmd](./打包游戏.cmd) 复制到游戏项目根目录，随项目源码保留。按[统一打包与游戏版本](#统一打包与游戏版本)准备发布目录。
4. 在游戏项目运行 `打包游戏.cmd --no-pause`。验收时确认同时生成 `release/Game-test.zip` 和 `release/Game.zip`，两包包含完整的游戏运行文件和 SDK 资源，版本号正确，API、WIM 和调试入口分别对应测试与正式环境。正式包的 `index.html` 须包含下文的统计脚本标签，测试包须移除该标签。

## 游戏端 PK 玩法

游戏端可复用原游戏的操作和关卡，单独定义一局 PK 的流程。玩家进入 PK 局后可以直接开始该局挑战，双方在相同的规则和时限下产生可比较的成绩。

- **玩法目标与共同条件。** 明确玩家本局要完成什么，以及双方使用的关卡、难度和初始状态。如果需要随机选关，社群 PK 可以用 `context.payload.chatRoomId` 作为共同种子，双方按同一套算法从同一关卡池抽取。
- **计时与结束。** 明确玩家何时可以操作、何时正式计时，以及单局最长时限。SDK 的 `3 → 2 → 1` 是开局倒计时，游戏端在 `game.start(context)` 之后按玩法规则开启本局计时。定义达到目标和时间耗尽时各自的结束条件，以及超时未完成如何计入结果。
- **成绩与提交。** 明确比较哪项成绩、采用什么单位、哪个方向更优。可以比固定时间内获得的分数或跑出的距离，也可以比时限内完成同一目标的用时。游戏达到本地结束条件时调用一次 `context.finish(...)` 自动提交。社群 PK 按[成绩规则](#社群-pk-成绩规则)提供 `scores`。

## 本地体验

在 SDK 项目目录运行 `npm run demo`，打开[本地演示](http://127.0.0.1:4173)。点击蓝方和红方席位，确认头像和玩家 ID 出现，再点「准备」和「开始对战」。演示在同一页面模拟两个玩家和服务端。命中目标三次可结束本局，也可以在进行中由模拟服务器强制结束。

也可以直接预览[等待结果](http://127.0.0.1:4173/?settlement=waiting)、[对战结束](http://127.0.0.1:4173/?settlement=finished)和[服务器关闭](http://127.0.0.1:4173/?settlement=closed)。完整演示里，命中三次后先显示自己的得分，六秒后由模拟服务器下发双方成绩。

打开[横屏演示](http://127.0.0.1:4173/?orientation=landscape)可体验横版大厅和完整流程。`orientation=landscape` 也可和 `settlement` 预览参数一起使用。

运行 `npm test` 可验证局生命周期和断线恢复。演示和测试需要 Node.js 22 或更新版本。SDK 本身运行在支持 ES 模块、WebSocket 和 AbortController 的现代浏览器中。

## 安装和初始化

在 SDK 项目目录执行 `npm pack` 生成 `whack-game-sdk-0.1.46.tgz`。游戏项目可以执行 `npm install <压缩包路径>`，再通过现有前端构建工具引入 SDK。原生浏览器项目也可以将 `src/` 发布为静态资源，通过相对路径引入 `index.js` 和 `styles.css`。

### 从配置文件初始化

把包中的 `sdk.config.example.json` 复制到游戏的静态目录并命名为 `sdk.config.json`，填写默认标题、规则和图标。将 JSON 文件与游戏网页一起部署。独立模式使用配置中的 `gameId`，参见 `demo/sdk.config.json`。

```json
{
  "version": "1.00",
  "title": "巅峰对决",
  "orientation": "portrait",
  "lobby": {
    "mode": "duel",
    "rules": "双方准备后开始对战。\n率先达成目标者获胜。",
    "iconUrl": "./assets/game-icon.png"
  }
}
```

调用 `createGameSdkFromConfig()` 加载配置，再启动 SDK。 `game`、`transport`、大厅操作和结算回调继续使用游戏提供的实现。

```js
import { createGameSdkFromConfig } from "whack-game-sdk";
import "whack-game-sdk/styles.css";

const sdk = await createGameSdkFromConfig({
  root: document.querySelector("#game-root"),
  configUrl: "./sdk.config.json",
  game,
  transport,
  lobby: { onAction: handleLobbyAction },
  onMessage: handleServerMessage,
  settlement: { onUpload: uploadScore },
});

sdk.start();
```

`configUrl` 默认为页面同目录的 `./sdk.config.json`。相对的 `iconUrl` 以配置文件所在目录为基准，原游戏包里可从浏览器访问的图片可以直接复用。更新已部署的 JSON 后刷新网页即可应用。找不到文件、JSON 格式有误或配置字段非法时，初始化 Promise 会拒绝，宿主可以显示错误并停止启动。

### 手机横屏

在 `sdk.config.json` 顶层设置 `"orientation": "landscape"`，玩家进入游戏时就会看到横版大厅。开局倒计时、游戏容器、等待结果、最终结算和服务器关闭页沿用同一方向。竖屏游戏用 `"portrait"` 或省略该字段。直接调用 `createGameSdk()` 也可传入 `orientation: "landscape"`，`createGameSdkFromConfig()` 的显式 `orientation` 参数优先于配置文件。

宿主窗口已经横屏时，SDK 直接使用横向视口。宿主窗口还是竖屏时，SDK 在网页内旋转显示区域。横屏游戏应将画面挂载到 `game.prepare()` 或 `game.start()` 收到的 `container`，按容器尺寸适配。使用 Canvas 且自行处理触摸坐标时，需要把屏幕坐标换算到旋转后的 Canvas 坐标系。系统级横屏锁定由原生 App 宿主控制。

### 社群 PK 房间信息

社群 PK 页面链接示例为 `https://game.example.com/index.html?chat_room_id=G_123456&group_id=0&game_id=31`。SDK 支持开局卡片的 `chat_room_id` 和既有链接的 `id`，并以 `chat_room_id` 写入 HTTP 表单。链接中的 `game_id` 同时用作 SDK 的游戏 ID。群 ID `0` 表示外部场次。

只提供社群 PK 的游戏可以在初始化时传入 `requireCommunityRoom: true`。缺少房间参数、参数无效或大厅配置加载失败时，SDK 仍显示大厅，并弹出「服务器连接失败」。大厅收到 WIM 的 `room.released` 事件时会弹出「房间已经被释放」。如果已经入房后 WIM 断开，SDK 会查询一次房间信息。确认房间已经释放、解散或原房间已不存在时，显示释放提示。点击释放提示中的「确定」会执行大厅关闭操作。其他查房或 WIM 连接失败仍显示「服务器连接失败」。开启调试入口时，可在关闭弹窗后通过大厅右上角的「调试」定位失败环节，登录凭证会隐藏。

SDK 在取得 App 用户资料后，用原生返回的 `auth_token` 作为 Bearer JWT，向 `/games/room/info` 发送表单 POST 请求。表单携带 `group_id`、`game_id` 和 `chat_room_id`。统一打包脚本会将对应环境的 `roomApiBaseUrl` 写入 ZIP 内的 `sdk.config.json`。直接运行 SDK 时，`roomApiBaseUrl` 省略则使用网页同源地址。跨域 API 服务需允许游戏网页来源和 `Authorization` 请求头。社群 PK 模式可独立运行，此时初始化可省略 `transport`。

获取房间信息成功后，SDK 会将 `/games/room/info` 响应的 `data.user.wim.token` 放进 WebSocket URL 的 `token` 查询参数。每次重连会先重新查询房间信息获取凭证。统一打包脚本会写入对应环境的 `roomWsUrl`。省略 `roomWsUrl` 时，`api-test.whackgroup.com` 使用 `/im/ws`，其他 API 主机使用 `/ws`。收到 `connection.ready` 后自动发送 `room.join`，收到 `room.joined` 后实时处理 `game_room_apply`、`game_room_unapply`、`game_start`、`whackgroup:game_pk_result` 及 `room.released` 事件。重新加入聊天室后会再次同步房间状态。销毁 SDK 时会自动发送 `room.leave` 并断开连接。

成功后，SDK 更新大厅的游戏名称、图标、规则和玩家席位，并按服务器的 `players[].status` 显示准备状态，同时根据 `creator.user_id` 区分房主与非房主：

- 房主座位会标记「房主」（一般默认坐在左侧 1 号位），已报名后不可取消报名，不显示取消报名按钮，点击自己头像也不会取消。
- 只有房主显示「开始对战」按钮；双人模式（`duel`）必须两个位置都坐满后才允许点击开始。
- 非房主点击空座位的「＋」调用 `POST /games/room/apply` 报名。报名后可点击自己头像或底部「取消报名」按钮取消报名。
- 房主点击「开始对战」时，若宿主未自定义 `lobby.onAction`，SDK 自动调用 `POST /games/room/start`；收到 WIM 聊天室的 `game_start` 广播后，全体已报名玩家共同调用 `game.start(...)` 进入 PK 玩法。
- 未入席的用户收到开局广播时留在大厅并看到「游戏已开始」弹窗。点击弹窗外侧或「知道了」即可关闭，房间处于比赛中时大厅持续显示「游戏已开始」。中途打开房间时也会从服务器房间状态显示该提示。

可以用 `sdk.getRoomInfo()` 读取已加载的房间数据，其中包含 `creator` 与 `result_rules`。WIM 凭证仅供连接逻辑使用，HTTP 日志会脱敏。请求失败会显示大厅提示，并通过 `onError(error, "fetchRoomInfo")` 或 `onError(error, "lobbyAction")` 上报。页面销毁会取消未完成的请求并清除房间登录凭证。

社群 PK 的玩法按本局 `result_rules` 计算并提交成绩。提交单位、结算格式和滑雪示例见[社群 PK 成绩规则](#社群-pk-成绩规则)。

大厅和三种结算页右上角的「调试」共用同一个面板，显示 SDK 房间 HTTP 请求与响应、传输层连接状态以及收发消息。WIM 日志按连接尝试编号，记录地址、握手、入房阶段、耗时、失败信息和浏览器提供的关闭码、关闭原因及是否正常关闭。「重新连接」在连接支持重试时显示在这个面板。日志保存在当前页面内存中，最多保留 100 条，可用面板底部的按钮复制全部当前日志或清空。连接地址只显示主机和路径，登录令牌和密码等字段会隐藏。`sdk.config.json` 的 `debugEnabled` 控制入口，省略时默认开启，配置加载失败时入口关闭。

房间 HTTP 日志包含请求编号、地址、方法、请求头、表单参数、编码后的请求体，以及对应的响应状态、响应头和响应内容。网络错误和取消也会记录。请求编号用于配对并发请求和响应；单条内容超过 100,000 个字符时会标记截断。

在调试面板里点击「调用 JSQueryInitInfo」，SDK 会即时调用当前 WebView 的原生桥。成功时日志记录用户 ID、昵称、是否有头像，以及是否有房间 HTTP 登录凭证。失败时日志指出桥、方法或返回数据的具体问题。

「检查 close」会记录 SDK 选中的桥、各桥暴露的 `close` 类型，以及关闭时会传的 `gameId` 和类型。它只读取信息，不会调用关闭方法。日志里的 `jsFunctionLength` 仅代表 JS 函数的 `length`。

点游戏的关闭或退出按钮时，调试面板会记录实际调用、宿主的布尔返回值或异常消息。关闭失败后重新打开调试面板即可查看记录。

点击「扫描原生桥」可在日志里对照当前页面来源、`window` 上的桥对象以及 `webkit.messageHandlers`、`chrome.webview`。结果只显示对象路径、类型和可识别的方法名，访问器会标为 `accessor`。

### 从代码初始化

页面提供一个专用容器，例如 `<div id="game-root"></div>`。以下示例默认进入固定的「点击挑战」玩法，第三次命中时申请结束。示例使用 JSON 直传，运行前需填写自己的服务器地址并匹配其协议。

```js
import { createGameSdk, createWebSocketTransport } from "whack-game-sdk";
import "whack-game-sdk/styles.css";

let removeHitListener;
const sdk = createGameSdk({
  root: document.querySelector("#game-root"),
  gameId: "your-game-id",
  title: "游戏大厅",
  transport: createWebSocketTransport({
    url: "wss://game.example.com/ws",
    protocol: {
      encode: (message) => JSON.stringify(message),
      decode: (data) => JSON.parse(data),
    },
  }),
  game: {
    start({ container, finish }) {
      const button = document.createElement("button");
      button.textContent = "击中目标";
      let hits = 0;
      function hit() {
        hits += 1;
        button.textContent = `命中 ${hits} / 3`;
        if (hits === 3) finish({ hits });
      }
      button.addEventListener("click", hit);
      removeHitListener = () => button.removeEventListener("click", hit);
      container.append(button);
    },
    stop() {
      removeHitListener?.();
      removeHitListener = undefined;
    },
  },
  onError(error, operation) {
    console.error(operation, error);
  },
});

sdk.start();
// 宿主页面卸载时调用 sdk.destroy()。
```

## 统一打包与游戏版本

1. 将 SDK 根目录的 [打包游戏.cmd](./打包游戏.cmd) 复制到游戏项目根目录。文件使用 Windows 自带的 PowerShell 和 .NET 压缩功能，单独复制这一个文件即可运行。
2. 在游戏自己的 `sdk.config.json` 中维护版本，省略 `version` 时使用 `"1.00"`。脚本默认读取项目根目录的 `sdk.config.json`，并使用 `dist` 作为发布目录。构建游戏后，确认发布目录中有 `index.html` 以及页面用到的游戏脚本、样式、资源和 SDK 文件。静态游戏可在打包脚本的构建步骤中直接将这些运行文件复制到发布目录。
3. 双击复制过来的 `打包游戏.cmd`，一次生成两个 ZIP。测试包 `release/Game-test.zip` 的 HTTP 和 WIM 地址分别是 `https://api-test.whackgroup.com` 和 `wss://api-test.whackgroup.com/im/ws`，大厅调试入口开启。正式包 `release/Game.zip` 的地址分别是 `https://api.whackgroup.com` 和 `wss://api.whackgroup.com/ws`，大厅调试入口关闭。两包的 `sdk.config.json`、`version.json` 与 `index.html` 同级。上传对应环境的 ZIP 并解压到静态站点目录。

统一打包脚本会在正式包的 `index.html` 中加入以下统计标签，并从测试包入口移除已有的同一统计脚本标签。已接入的游戏可将 SDK 中的 `打包游戏.cmd` 更新到各自项目中，保留项目自己的构建命令和路径配置。使用自定义打包流程时，在正式包的 `index.html` 中加入以下标签。

```html
<script src="https://h5-app.whackgroup.com/games/baidu.total.js"></script>
```

游戏使用其他目录时，修改复制件顶部的 `WHACK_PACK_CONFIG`、`WHACK_PACK_SOURCE`、`WHACK_PACK_TEST_ARCHIVE` 或 `WHACK_PACK_ARCHIVE`。这些路径以复制件所在目录为基准，两个 ZIP 放在发布目录外。配置在 `public/sdk.config.json` 的游戏，将 `WHACK_PACK_CONFIG` 改成该路径即可。环境 API 和 WIM 地址随 ZIP 内的配置文件发布，源配置和构建目录的配置可继续用于本地开发。游戏调用 SDK 时显式传入的 `roomApiBaseUrl` 或 `roomWsUrl` 会覆盖包内对应配置。

需要双击时一并构建的游戏，可以取消脚本顶部 `call npm.cmd run build || goto done` 那一行的注释，或换成游戏实际的构建命令。自动化中可执行 `打包游戏.cmd --no-pause`。配置有误、发布目录缺少入口或压缩失败时，脚本会报错并保留已有 ZIP。

每次发版前更新游戏配置里的 `version` 即可。SDK npm 包的版本由 SDK 自己的 `package.json` 管理。

## 双人对战大厅

在 `createGameSdk` 中传入 `lobby` 配置。当前模式为 `duel`，省略 `mode` 时也显示双人大厅。通过 SDK 顶层的 `title` 配置游戏标题，例如 `title: "点击挑战"`。标题显示在图标下方。

大厅铺满当前浏览器视口。双人席位与 VS 位于视口中线略上方，规则框为正文预留四行，内容较长时可在框内滚动。矮窗口采用紧凑间距并支持滚动。为支持手机刘海和底部手势区，请在宿主 HTML 添加 `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">`。建议将 SDK 容器直接放在页面级布局中，避免放入带 `transform` 或 `contain: paint` 的祖先元素。

宿主已将 WebView 放在系统栏下方时，可以在 SDK 容器上设置 `--whack-lobby-top-inset: 0px`，去除大厅网页额外的顶部安全区留白。

```js
lobby: {
  mode: "duel",
  iconUrl: "/assets/my-game.png",
  rules: "双方入席并准备后开始对战。\n率先达成目标者获胜。",
  onAction(action) {
    return roomAdapter.handle(action);
  },
}
```

省略 `iconUrl` 时显示 SDK 的默认游戏图标。`rules` 支持换行，以纯文本显示，较长的规则可在规则栏内滚动。大厅左上角显示最小化，右上角显示关闭，调试入口位于关闭按钮下方。点击大厅关闭按钮后会先弹出确认弹窗（点击弹窗外部或「取消」关闭弹窗，点击「确认」才调用关闭；社群 PK 中已报名的非房主确认退出时，会先调用 `POST /games/room/apply` 取消报名，成功后再调用关闭）。游戏可用 `onMinimize` 和 `onExit` 覆盖窗口操作。SDK 按钮支持按压回弹和简短点击音，包括大厅座位加号、弹窗、结算及调试按钮。暂不可执行的操作会通过提示说明原因。

大厅通过 `onAction` 抛出本地操作意图。 `{ type: "join", slot: 0 }` 表示加入蓝方，`slot: 1` 表示加入红方。 `{ type: "ready" }` 表示切换准备状态，`{ type: "start" }` 表示申请开局。适配层取得房间状态后调用 `sdk.updateLobby(state)`。 `onAction` 可返回 Promise，等待期间会禁用席位和准备、开局按钮。开局仍由现有的 `round.start` 消息触发。

```js
sdk.updateLobby({
  players: [
    { id: "player-01", avatarUrl: "/avatars/player-01.png", ready: false },
    null,
  ],
  canReady: true,
  ready: false,
  canStart: false,
});
```

每次更新传入包含两个席位的 `players`。空席使用 `null`，已占用席位使用带字符串 `id` 的玩家对象。`name`、`avatarUrl`、席位的 `ready` 与 `isHost` 可省略；提供 `name` 时优先展示昵称，头像缺失或加载失败时使用名称或 ID 首字符。大厅状态的 `isHost`（默认为 `true`）控制是否显示「开始对战」按钮，非房主隐藏该按钮；`ready` 决定准备按钮显示「准备/报名」或「取消准备/取消报名」，房主已报名且 `canReady` 为 `false` 时隐藏取消按钮。两席均有人且 `isHost` 与 `canStart` 均为真时可申请开局。这里的操作和状态是 SDK 的本地接口，服务端协议确定后可由适配层进行映射。

## 游戏生命周期

1. 调用 `sdk.start()` 后，SDK 显示大厅并建立连接。每次连接成功后都会发送 `game.join`，携带当前游戏的 `gameId`。
2. 服务器发来匹配的 `round.start`（或社群 PK 的 `game_start` 广播）后，SDK 自动播放统一的 `3 → 2 → 1` 开局倒计时遮罩动效，结束后再调用 `game.start(context)` 正式开始玩法：
   - **推荐（实现了可选的 `game.prepare(context)`）**：SDK 先切到本局专用容器并调用 `await game.prepare(context)` 让游戏渲染初始静止画面，随后在游戏画面正上方叠加 SDK 统一的 `3 → 2 → 1` 半透明倒计时遮罩并拦截输入，倒计时结束后移除遮罩，并在同一个 `container` 上调用 `game.start(context)` 正式开始计时与交互。
   - **默认兼容（未实现 `game.prepare`）**：SDK 直接在大厅上方播放 `3 → 2 → 1` 倒计时动效，倒计时结束后切到游戏容器并调用 `game.start(context)`。
3. 游戏达到本地结束条件时调用 `context.finish(data)`。服务端也可用 `round.forceEnd` 结束当前局。SDK 在两条路径上都会停止游戏并展示等待结算页。使用自定义传输时，本地结束会发送 `round.finish`，其中 `data` 由游戏定义。社群 PK 按[成绩规则](#社群-pk-成绩规则)提交。
4. SDK 收到当前局的双人结算消息后更新页面。最终结果先于结束信号到达时，SDK 会先停止游戏再显示结果。玩家点击「退出游戏」后离开本局，默认回到大厅。

### `game.prepare(context)`（可选）

如果希望玩家先看到游戏初始画面、再在画面上方看到 SDK 统一的 `3 → 2 → 1` 倒计时，请在 `game` 中实现 `prepare(context)`。倒计时的遮罩、数字动效与样式完全由 SDK 统一渲染，游戏端无需自绘倒计时 UI。

- 参数：`{ container, gameId, roundId, payload, signal }`。
- 职责：加载本局所需资源并将初始静止画面挂载到 `container`；**不要**在 `prepare` 中启动游戏计时器、刷怪/物理主循环或响应玩家得分操作。`prepare` 可返回 Promise，SDK 会等它完成后再开始 3-2-1 倒计时，随后向 `game.start(context)` 传入同一个 `container`。
- 中断与失败：如果 `prepare` 抛错或返回的 Promise 拒绝，SDK 会通过 `onError(error, "prepareGame")` 报告错误、调用 `game.stop({ roundId, reason: "game-error" })` 并进入等待页。若在 `prepare` 或倒计时期间收到 `round.forceEnd`、房间释放、最终结算或 `sdk.destroy()`，SDK 会立刻中止 `signal`、关闭倒计时遮罩并调用 `game.stop`（未实现 `prepare` 且尚未进入 `start` 时不会调用 `stop`）。

```js
const game = {
  async prepare({ container, payload, signal }) {
    // 加载资源并绘制第一帧静态游戏场景，但先不开启计时与玩法循环。
    const stage = await mountStaticScene(container, payload, { signal });
    if (signal.aborted) return;
    currentStage = stage;
  },
  start({ container, payload, signal, finish, send }) {
    // 3-2-1 倒计时已结束，直接复用 prepare 挂好的画面正式开始玩法。
    currentStage.beginPlay({ payload, signal, finish, send });
  },
  stop({ roundId, reason }) {
    currentStage?.destroy();
    currentStage = undefined;
  },
};
```

`game.start(context)` 的参数包括 `container`、`gameId`、`roundId`、`payload`、`signal`、`finish(data)` 和 `send(type, payload)`。本局首次调用 `finish` 返回 `true`，结束后的调用返回 `false`。如果玩法初始化抛错或返回的 Promise 拒绝，SDK 会报告错误、停止本局并向服务器发送原因 `game-error`，随后等待结算。

竖版游戏需要全屏时，可用 `.whack-sdk[data-screen="playing"]` 给玩法页外层定高。全屏样式可先写 `height: 100%`，再用 `height: 100dvh` 适配支持动态视口单位的浏览器。游戏画面和触控层按 `container` 的可用高度布局。

`game.stop({ roundId, reason })` 同步释放本局的资源，例如帧循环、计时器、输入监听及引擎实例。原因值有 `game`、`server`、`result`、`game-error` 或 `destroy`。SDK 先中止本局的 `signal` 再调用 `stop`。若 `prepare` 或 `start` 包含异步加载，应将 `signal` 传给支持取消的操作，并在每次异步恢复后检查 `signal.aborted`，防止迟到的加载重新启动旧局。

`sdk.start()` 每个实例可调用一次。 `sdk.destroy()` 清理当前玩法、界面和连接，页面重新挂载时创建新实例。一个 SDK 实例持有一个游戏 ID、一个页面容器和一个独立的传输实例。

## 双人结算

### 社群 PK 成绩规则

服务器在 `POST /games/room/info` 的 `data.result_rules` 中下发本局启用的规则。游戏在 `game.start(context)` 中读取 `context.payload.resultRules`，也可以用 `sdk.getRoomInfo()?.result_rules` 查看。每项规则的 `rule_code` 对应上报成绩中的 `type`，代码区分大小写。

例如，滑雪房间配置了一项 `DISTANCE` 规则。

```json
{
  "result_rules": [
    {
      "rule_code": "DISTANCE",
      "priority_weight": 1,
      "result_direction": 2,
      "rule_config": "{\"unit\":\"centimeter\",\"min_value\":0,\"max_value\":1000000,\"precision\":0}"
    }
  ]
}
```

#### 上报单位和结算显示

SDK 从 `whack-game-sdk` 导出 `RESULT_RULE_CODES`，包含以下三个规则代码。上报的 `score` 使用 JavaScript 安全整数。

- **`DISTANCE`** 提交非负整数厘米。结算除以 100 后显示为米，例如 `42000` 显示为 `420 米`，`12345` 显示为 `123.45 米`。
- **`TIME`** 提交非负整数毫秒。结算向下取整到秒，以 `MM:SS` 显示，例如 `65000` 显示为 `01:05`。毫秒原值用于服务端结算。
- **`SCORE`** 提交整数分，结算直接显示分数，例如 `980` 显示为 `980`。

#### 游戏接入

玩法结束时调用一次 `context.finish({ scores })`，为房间启用的每项规则传入一条 `{ type, score }`。`type` 使用服务器提供的 `rule_code`，`score` 使用上报单位。SDK 会校验规则与数值，再提交原始成绩。

滑雪游戏的本局最远距离为 420 米，按 `DISTANCE` 提交时乘以 100。

```js
import { RESULT_RULE_CODES } from "whack-game-sdk";

function finishDistanceRound(context, bestDistanceMeters) {
  return context.finish({
    scores: [{ type: RESULT_RULE_CODES.DISTANCE, score: bestDistanceMeters * 100 }],
  });
}
```

旧滑雪房间如果仍配置 `MAX_SCORE`，滑雪游戏会继续按米上报。

#### 提交与结算

1. `context.finish` 成功接收成绩后，SDK 进入等待页，按本局规则显示本人分数，并使用当前玩家的 JWT 向 `POST /games/room/result` 提交 `completed=true` 和 `scores`。
2. 提交失败时，等待页显示失败原因及「重试提交」按钮。
3. 收到 WIM 的 `whackgroup:game_pk_result` 广播后，SDK 显示成绩和服务端判定的胜负。首条广播缺少成绩时，结算页会在同一房间的后续广播补齐双方成绩后更新。结算按房间信息的 `result_rules` 显示 `priority_weight` 最小的规则对应的成绩。当前房间结算后，WIM 断开属于正常流程，断开详情仍会写入调试日志。

结算由 WIM 的 `message.created` 消息下发，`payload.message.room_id` 标识本局聊天室。SDK 解码 `message.content` 和其中的 `data` 后读取整数 `status`、`players` 数组和可选的 `winner_user_ids` 数组；`winner_user_ids` 缺省、为 `null`、为空数组或包含双方玩家时，按平局展示（显示「本局平局」状态与双方「平」角标）。

结算按 `players[].user_id` 对应对战席位。`players[].scores` 提供成绩，`players[].user.nick_name` 和 `players[].user.head_img` 提供结算页上的昵称和头像。资料缺失时使用开局时已获取的玩家信息。

### 自定义传输的结算消息

结算沿用顶层的 `title` 和 `lobby.iconUrl`，并在开局时记录 `sdk.updateLobby` 提供的两个席位。用 `localSlot: 0` 或 `localSlot: 1` 指明当前玩家，默认为蓝方 `0`。双方结算中，本人在左，对手在右。各状态均可通过 `payload.players` 补充或纠正本局的头像与 ID，席位顺序为蓝方、红方。

继续使用 `round.result`，将正式协议映射为下面的 SDK 内部数据。

- 等待对手结束时传 `{ status: "waiting", score: "1,280" }`。该消息在本局进入等待结算后生效，确认本人的分数并结束客户端的完成消息重发。
- 双方结束后传 `{ status: "finished", scores: ["1,280", "1,060"], winnerSlot: 0 }`。双方使用同一个结算页面。可选的 `winnerSlot` 为 `0` 或 `1` 时显示胜负角标，为 `null` 或省略时使用普通卡片。分数支持字符串或有限数字，按服务端给出的内容直接展示。
- 服务端确认本局结果不可获取时传 `{ status: "closed" }`。页面显示「服务器已关闭」，保留玩家头像与 ID，只提供退出操作。临时 WebSocket 断开沿用原有重连流程。

结算页默认隐藏「上传排行榜」。创建 SDK 时配置 `settlement.onUpload({ gameId, roundId, playerId, score, status })` 可以接入排行榜并显示按钮。回调可返回 Promise，成功后显示「已上传」，失败后可重试。可选的 `settlement.onExit({ gameId, roundId, status })` 在离开本局后通知宿主。

## 在原生 App 的 WebView 中接入

网页通过 `createAppBridge()` 调用 App 提供的原生方法。传入 `appBridge` 后，SDK 会在检测到可用通道时接通大厅和结算页的退出操作。游戏服务器继续使用现有的 `transport`。在普通浏览器里，结算的「退出游戏」仍默认返回大厅。

```js
import { createAppBridge, createGameSdkFromConfig } from "whack-game-sdk";

const appBridge = createAppBridge();
const sdk = await createGameSdkFromConfig({ root, game, transport, appBridge });
sdk.start();

// 宿主卸载页面时调用 sdk.destroy() 和 appBridge.destroy()。
```

在提供 `JSQueryInitInfo` 的同一个宿主对象上，最小化调用 `hide(gameId, status)`，其中 `gameId` 是字符串，`status` 为 `0` 表示未报名、`1` 表示已报名。大厅关闭和结算退出均调用 `close(gameId)`。这些方法返回 `false` 或不可用时，SDK 会提示操作未完成。普通浏览器环境可把大厅收起到「展开大厅」按钮。只接入通信桥的游戏仍可通过 `closeGame` 关闭，参数为 `{ gameId, source: "lobby" }`，结算退出额外提供 `roundId` 和 `status`，其中 `source` 为 `"settlement"`。显式传入的 `lobby.onMinimize`、`lobby.onExit` 或 `settlement.onExit` 优先生效。

使用 Lision WKWebViewJavascriptBridge 的 iOS 宿主在当前游戏的桥上注册 `hide` 和 `close`。SDK 通过 `callHandler` 发送 `hide` 的参数 `{ gameId, status }` 和 `close` 的参数 `{ gameId }`。宿主通过回调返回布尔值代表操作是否接受，接受后执行原生窗口操作。桥注入或宿主回调超时可在大厅调试日志中查看。

### 原生入口与消息约定

- Android 在加载网页前通过 `WebViewCompat.addWebMessageListener` 注册 `whackGameBridge`，检查 `WEB_MESSAGE_LISTENER` 支持情况，并限定受信任的 HTTPS 来源和主页面。用当前请求的 `JavaScriptReplyProxy.postMessage` 回传 JSON 字符串。[Android WebViewCompat 文档](https://developer.android.com/reference/androidx/webkit/WebViewCompat)
- iOS 在创建 `WKWebView` 时通过 `WKUserContentController` 注册同名的 `WKScriptMessageHandlerWithReply`，网页主环境使用 `WKContentWorld.page`。收到消息时核对 `frameInfo` 的主页面和来源，并通过 `replyHandler` 返回 JSON 字符串。[Apple WebKit 文档](https://developer.apple.com/documentation/webkit/wkscriptmessagehandlerwithreply)

两端都接收 JSON 字符串。原生端按明确支持的方法处理，在应答里原样返回请求的字符串 `id`。

```json
{"id":"whack-1","method":"closeGame","params":{"gameId":"your-game-id","source":"lobby"}}
```

成功应答可以带可选的 `result`。

```json
{"id":"whack-1","ok":true}
```

失败应答包含 `error.message` 和可选的错误码。

```json
{"id":"whack-1","ok":false,"error":{"code":"BUSY","message":"当前无法关闭游戏"}}
```

原生端处理 `closeGame` 时先回应请求，再关闭当前游戏 WebView。App 也可以实现额外的方法，例如在游戏有登录要求时提供 `getLaunchContext`。网页可在 `sdk.start()` 前调用 `await appBridge.call("getLaunchContext")`，再用返回的启动信息初始化游戏通信。

`appBridge.available` 表示当前页面检测到了原生通道，`platform` 为 `android`、`ios` 或 `null`。调用默认等待 5000 毫秒，可以通过 `createAppBridge({ timeoutMs })` 调整。失败时 Promise 拒绝，错误的 `code` 可用于区分未接入、超时、无效回复和原生返回的错误。卸载时调用 `destroy()` 清理监听并结束等待中的请求。

### 读取宿主玩家信息

SDK 支持 `window.WKWebViewJavascriptBridge.JSQueryInitInfo` 和 `window.Android.JSQueryInitInfo`，按上述顺序选择可用方法。在 `sdk.start()` 完成大厅和通信启动后，SDK 无参数调用该方法一次，解析同步返回的 JSON 字符串。若桥在启动时还未注入，SDK 会在页面 `load` 时再检查。调试面板使用同一选择顺序，并显示实际使用的桥。

使用 [Lision WKWebViewJavascriptBridge](https://github.com/Lision/WKWebViewJavascriptBridge) 的 iOS 宿主需要在游戏的 `WKWebView` 对应的桥上注册 `JSQueryInitInfo`，并调用回调返回用户资料。SDK 会在桥尚未就绪时请求注入，然后通过 `callHandler` 异步读取，接受带 `user` 的对象或 JSON 字符串。调试面板会区分等待桥注入超时和等待宿主回调超时。

```js
const sdk = await createGameSdkFromConfig({
  root,
  game,
  transport,
  onAppUser(profile) {
    // profile.id、profile.nickname、profile.avatarUrl 可供入席等逻辑使用。
    updateLocalPlayer(profile);
  },
});

sdk.start();
const profile = sdk.getAppUser();
```

资料中的 `id` 映射自 `user.user_id`，昵称优先使用 `nick_name`，再用 `nickname`。头像优先使用 `head_img`，再用 `avatar`。昵称或头像为空时返回空字符串。`getAppUser()` 在尚未取得资料时返回 `null`，也会检查是否有刚注入的桥。成功时 `onAppUser` 回调一次。SDK 仅保留这三项，并在销毁时清除。社群 PK 查询房间时短暂使用原生响应中的 `auth_token` 进行 HTTP 鉴权。解析失败通过 `onError(error, "queryAppInitInfo")` 报告，游戏大厅仍正常启动。

完整字段名、数据类型和参考含义见 [JSQueryInitInfo 原生用户数据字段](docs/native-app-init-info.md)。

### 普通浏览器与游客登录

普通浏览器没有宿主桥时，`sdk.getAppUser()` 返回 `null`，大厅按默认流程启动。游戏可以传入 `onGuestRequired({ gameId })`，将来在这个回调里接上自己的游客登录页。

```js
const sdk = await createGameSdkFromConfig({
  root,
  game,
  transport,
  onGuestRequired({ gameId }) {
    // 游客登录页上线后，在这里根据 gameId 跳转。
  },
});
sdk.start();
```

SDK 在页面加载完成后检查宿主，每个实例最多触发一次回调。现有 Android 初始化桥、SDK 的 Android 或 iOS 通道，以及接入方传入的可用 `appBridge` 都能识别为宿主。App 应在页面加载完成前注入桥。宿主用户资料读取失败会通过错误回调报告，游客入口只在未检测到宿主时触发。

## 通信与协议适配

SDK 内部使用 `{ type, gameId, roundId?, payload? }` 表示消息。下列消息名和字段用于描述 SDK 的接口。正式服务器协议确定后，在 `protocol.encode(message)` 和 `protocol.decode(data)` 中映射到实际格式。

**客户端发送**

- `game.join` 携带 `gameId`，表示此连接希望接收哪个游戏的消息。
- `round.finish` 携带 `gameId`、`roundId` 和 `payload`。正常结束的 `payload` 为 `{ reason: "game", data }`，启动失败时为 `{ reason: "game-error" }`。

**服务器发送**

- `round.start` 携带 `gameId`、`roundId` 和可选的 `payload`。每个实例生命周期内 `roundId` 唯一，重连时继续使用当前局原有 ID。SDK 在大厅内接受新的开局消息。
- `round.forceEnd` 携带 `gameId` 和 `roundId`，随后由服务器发送该局的 `round.result`。
- `round.result` 携带 `gameId`、`roundId` 和结算内容 `payload`。双人结算使用上面的状态格式。已有游戏仍可传通用结果 `{ title, message?, rows? }`，其中 `rows` 的 `label` 为字符串，`value` 为字符串或有限数字。

以下是使用示例 JSON 适配器时的结算消息。

```json
{
  "type": "round.result",
  "gameId": "your-game-id",
  "roundId": "round-42",
  "payload": {
    "title": "本局完成",
    "message": "成绩已由服务器确认",
    "rows": [{ "label": "得分", "value": 120 }]
  }
}
```

服务端消息必须携带 `gameId`。SDK 按游戏 ID 和当前局 ID 过滤开局、结束与结算事件，同一局的开局和最终结算各生效一次。结算字段以纯文本渲染。

游戏可以用 `sdk.send(type, payload)` 发送游戏级自定义消息，用 `context.send(type, payload)` 发送自动带有当前局 ID 的自定义消息。五个 SDK 控制消息名为保留字。发送前须已连接，局级发送还要求玩法进行中。可选的 `onMessage(message)` 接收匹配当前游戏的自定义消息，带 `roundId` 的消息只会转发给正在进行的匹配局。以上发送方法在连接或编码失败时抛出错误。

WebSocket 适配器的 `encode` 返回浏览器 WebSocket 支持的消息数据。 `decode` 接收文本或 `ArrayBuffer`，返回 SDK 消息，或返回 `null` 跳过由适配层处理的消息。也可以提供自定义传输对象，实现 `connect({ onStatus, onMessage, onError })`、同步 `send(message)` 和 `disconnect()`。连接可发送时上报 `onStatus("open")`，连接关闭时上报 `onStatus("closed")`，收到消息时调用 `onMessage(message)`。发送失败通过抛错报告，连接或解码错误通过 `onError(error)` 报告。

## 断线与重连

断线会在 SDK 界面显示「重新连接」。宿主也可调用 `sdk.reconnect()`，它在断线或结束消息发送失败时发起一次连接尝试，返回是否发起。进行中的玩法继续由游戏控制。等待结算中的本地结束消息会在每次重连并发送 `game.join` 后重发一次，直到收到服务端强制结束或结算。

服务端接入时需按会话和 `roundId` 幂等处理 `round.finish`，并在重连后能补发该局结果。当前版本的等待状态存在页面内存里。正式联调时需确定服务器地址与鉴权方式、消息映射、回合标识和重连补发约定。
