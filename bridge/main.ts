// The bridge as one executable (scripts/build-bridge.ts): the server, or
// one of the scripts that otherwise run with bun, so a machine with the
// app needs no bun.
//
//   corkboard-bridge [--dev] [--resources DIR]   the bridge (server.ts)
//   corkboard-bridge mcp                         the board's MCP server (mcp/board.ts)
//   corkboard-bridge memory-sync ...             bridge/memory-sync.ts
//   corkboard-bridge token|server                bridge/cloud.ts
//   corkboard-bridge e2ee ...                    bridge/e2ee.ts
//   corkboard-bridge serve ...                   the node, headless (bridge/node/serve.ts)
//   corkboard-bridge record start|stop|status   a meeting, recorded (bridge/record.ts)
//   corkboard-bridge --help                      this, as USAGE says it
//
// Each reads its arguments from process.argv as if run on its own, so the
// subcommand comes out of it first.

import "../lib/harden";
const command = process.argv[2];
const own = () => process.argv.splice(2, 1);

const USAGE = `usage: corkboard-bridge [command]

  (none) [--dev] [--resources DIR]   the bridge
  mcp                                the board's MCP server
  memory-sync ...                    memory, synced
  token | server                     the cloud's token, or its address
  e2ee ...                           the account's keys and devices
  serve ...                          the node, headless
  record start|stop|status           a meeting, recorded
`;

// The bridge asked for help says so and stops, rather than starting; a
// subcommand's own arguments are its.
const SUBCOMMANDS = ["mcp", "memory-sync", "token", "server", "e2ee", "record", "serve"];
if (!SUBCOMMANDS.includes(command) && process.argv.slice(2).some((a) => a === "--help" || a === "-h" || a === "help")) {
  process.stdout.write(USAGE);
  process.exit(0);
} else if (command === "mcp") {
  own();
  await import("../mcp/board");
} else if (command === "memory-sync") {
  own();
  await import("./memory-sync");
} else if (command === "token" || command === "server") {
  const { cli } = await import("./cloud");
  await cli(process.argv.slice(2));
} else if (command === "e2ee") {
  const { cli } = await import("./e2ee");
  await cli(process.argv.slice(3));
} else if (command === "record") {
  const { cli } = await import("./record");
  await cli(process.argv.slice(3));
} else if (command === "serve") {
  const { cli } = await import("./node/serve");
  await cli(process.argv.slice(3));
} else {
  await import("./server");
}

export {};
