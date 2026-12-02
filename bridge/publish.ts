// Putting an account that's only on this machine on the relay, as the
// Settings tab and the Fleet tab's banner ask (boards.ts's account_relay
// and account_publish): what the page shows of it, and what it's told of
// an attempt. The same as `corkboard-bridge e2ee publish`, which is for a
// terminal and so needs nothing of this.

import { RelayError } from "../lib/e2ee/relay";

// What the page shows: whether this machine has an account, whether it's on
// a relay (host is the one it would go to), and whether its key is under a
// passphrase the page must ask for.
export type RelayState = { account: boolean; online: boolean; host: string; passphrase: boolean };

// The attempt: done (the bridge restarts to sync, or is the user's to
// restart), or the relay wanting an invite. A wrong passphrase or a relay
// not reached come as errors.
export type Published = { done: true; restarting: boolean } | { invite: true; error: string };

export type PublishDeps = {
  publish: (invite: string | null, pass?: string) => Promise<unknown>;
  restart: () => boolean;
};

export async function publishToRelay(d: PublishDeps, invite?: unknown, pass?: unknown): Promise<Published> {
  const code = typeof invite === "string" && invite.trim() ? invite.trim() : null;
  try {
    await d.publish(code, typeof pass === "string" && pass ? pass : undefined);
  } catch (e) {
    if (e instanceof RelayError && e.status === 403) return { invite: true, error: e.message };
    throw e;
  }
  return { done: true, restarting: d.restart() };
}

// Where the Fleet tab's errors send the user, for an account only here.
export const ONLY_HERE = (host: string) => `this machine's account is only on this machine: Settings → "Put this account on ${host}", or the banner on the Fleet tab, puts it there`;
