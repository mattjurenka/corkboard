// The bridge started again: the desktop app's (app/bridge.js) exits with
// RESTART, which app/main.js takes as asked for and starts another on the
// same port, and the page reloads once it answers (web/src/reconnect.ts).
// A bridge of the user's own isn't stopped: false, for them to restart.

export const RESTART = 75;

export function restart(delay = 500): boolean {
  if (!process.env.CORKBOARD_PARENT_PID) return false;
  // After the answer that says so has gone.
  setTimeout(() => process.exit(RESTART), delay);
  return true;
}
