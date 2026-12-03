import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

const files = new Map([
  ["/", "demo/index.html"],
  ["/sdk.config.json", "demo/sdk.config.json"],
  ["/demo/main.js", "demo/main.js"],
  ["/demo/styles.css", "demo/styles.css"],
  ["/src/app-bridge.js", "src/app-bridge.js"],
  ["/src/bridge-diagnostics.js", "src/bridge-diagnostics.js"],
  ["/src/community-room.js", "src/community-room.js"],
  ["/src/community-wim.js", "src/community-wim.js"],
  ["/src/traffic-log.js", "src/traffic-log.js"],
  ["/src/duel-lobby.css", "src/duel-lobby.css"],
  ["/src/duel-lobby.js", "src/duel-lobby.js"],
  ["/src/duel-brand.js", "src/duel-brand.js"],
  ["/src/duel-state.js", "src/duel-state.js"],
  ["/src/duel-settlement.css", "src/duel-settlement.css"],
  ["/src/duel-settlement.js", "src/duel-settlement.js"],
  ["/src/index.js", "src/index.js"],
  ["/src/session.js", "src/session.js"],
  ["/src/styles.css", "src/styles.css"],
  ["/src/view.js", "src/view.js"],
  ["/src/websocket.js", "src/websocket.js"],
]);
for (const name of ["background.jpg", "exit.png", "game-icon.png", "icon-frame.png", "minimize.png", "seats.png", "versus.png"]) {
  const asset = `src/assets/duel/${name}`;
  files.set(`/${asset}`, asset);
}
for (const name of ["avatar.png", "closed-elements.png", "waiting-card.png", "winner-card.png"]) {
  const asset = `src/assets/settlement/${name}`;
  files.set(`/${asset}`, asset);
}
const contentTypes = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
};
const port = Number(process.argv[2] ?? 4173);

const server = createServer(async (request, response) => {
  const file = files.get(request.url.split("?")[0]);
  if (!file) {
    response.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(new URL(`../${file}`, import.meta.url));
    const mimeType = contentTypes[file.split(".").at(-1)];
    response.writeHead(200, { "Content-Type": mimeType }).end(data);
  } catch (error) {
    console.error(error);
    response.writeHead(500).end();
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Demo: http://127.0.0.1:${server.address().port}`);
});
