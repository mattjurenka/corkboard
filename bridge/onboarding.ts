// The first start's question, asked by the page (web/src/components/Welcome.tsx)
// before it starts Neovim: this machine's account made new here, joined from
// a device already in one (pairNew, approved from that device's Pair a
// device), or recovered from its phrase. Until one of them, the bridge has
// no account and so no node (server.ts); ready starts it.
//
//   GET  /account               { account, join }
//   POST /account/create        { invite?, local? } -> { account, phrase }: the phrase
//                               is shown once. On the relay (cloud.ts), unless local:
//                               { error, invite: true } when it wants an invite,
//                               { error, offline: true } when it wasn't reached
//   POST /account/recover       { phrase } -> { account }
//   POST /account/join          { join }, once its code is there
//   POST /account/join/confirm  { ok }: the six digits match, or don't
//   POST /account/join/cancel

import { hostname } from "node:os";
import { CLOUD } from "./cloud";
import { cloudAccount, joinAccount, localAccount, recoverAccount } from "./e2ee";
import { Keystore } from "./keystore";
import { RelayError } from "../lib/e2ee/relay";
import { toPhrase } from "../lib/e2ee/phrase";
import { showCode } from "../lib/e2ee/wire";

// What the page shows of a join: its code to type on the other device and
// when it expires (ms), then the six digits to check, then the account
// (with this machine's name in it, and the approving device's) or why not.
// Accepted once the digits are said to match: from then it's on its way to
// being this machine's account, and isn't ended for another.
export type JoinView = { code?: string; qr?: string; expires?: number; sas?: string; accepted?: boolean; account?: string; name?: string; by?: string; error?: string };

type Join = { view: JoinView; answer?: (ok: boolean) => void; shown: Promise<void>; ended?: boolean };
let join: Join | undefined;

const store = new Keystore();
const pass = () => process.env.CORKBOARD_E2EE_PASSPHRASE || undefined;

export const hasAccount = () => store.exists();

// The account being made or recovered, until its node is up (ready): one at
// a time, and the page isn't told there's an account before then, or a
// second tab would start Neovim without the node's memory.
let making: Promise<Response> | undefined;
async function alone(make: () => Promise<Response>): Promise<Response> {
  if (making) return json({ error: "an account is being made already" }, 409);
  making = make();
  try {
    return await making;
  } finally {
    making = undefined;
  }
}
const joining = () => !!join && !join.view.account && !join.view.error;
const committed = () => !!join?.view.accepted && joining();
const settled = () => hasAccount() && !making && !joining();

// The node started, one start at a time, waited for at most limits.nodeMs.
// Its failure is logged rather than hiding the account made, and it's
// started again when the page next asks (GET /account); if that fails too,
// or the start is still going, the page goes on without the node, as a
// bridge whose node fails at boot does. A start that comes up late is used.
export const limits = { nodeMs: 60_000 };
let down = false;
let starting: Promise<void> | undefined;
async function start(ready: () => Promise<void>) {
  starting ??= ready()
    .then(
      () => void (down = false),
      (e) => {
        down = true;
        console.error(`node: ${(e as Error).message}`);
      },
    )
    .finally(() => (starting = undefined));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((r) => {
    timer = setTimeout(() => {
      down = true;
      console.error(`node: still starting after ${limits.nodeMs / 1000} s; going on without it`);
      r();
    }, limits.nodeMs);
  });
  await Promise.race([starting, late]).finally(() => clearTimeout(timer));
}

// The code's end, as the page is told it (Welcome.tsx takes this for a new
// code of its own): the pairing's wait that ran out (not any "timed out", a relay that can't be reached among them), or the relay's "no such pairing
// (or it has ended)" for a code it no longer has.
export const EXPIRED = "that code expired";
export function joinError(message: string): string {
  return /pairing timed out|no such pairing|has ended|expired/i.test(message) ? EXPIRED : message;
}

function startJoin(ready: () => Promise<void>): Join {
  let shown!: () => void;
  const j: Join = { view: {}, shown: new Promise((r) => (shown = r)) };
  const ui = {
    show: (code: string, qr: string, expires: number) => {
      j.view = { code: showCode(code), qr, expires };
      shown();
    },
    confirm: (sas: string) =>
      new Promise<boolean>((resolve) => {
        if (j.ended) return resolve(false);
        j.view = { ...j.view, sas };
        j.answer = resolve;
      }),
  };
  joinAccount(ui, hostname(), pass())
    .then(async ({ account, by }) => {
      await start(ready);
      j.view = { account, name: hostname(), ...(by && { by }) };
    })
    .catch((e) => (j.view = { error: joinError((e as Error).message) }))
    .finally(() => {
      j.answer = undefined;
      shown();
    });
  return j;
}

// False for a join that's committed, which goes on.
function endJoin() {
  if (committed()) return false;
  if (join) join.ended = true;
  join?.answer?.(false);
  join = undefined;
  return true;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

// The page's calls, already let in (server.ts checks its origin and token).
export async function account(req: Request, path: string, ready: () => Promise<void>): Promise<Response> {
  if (path === "/account" && req.method === "GET") {
    if (down && settled() && !starting) await start(ready);
    return json({ account: settled(), join: join?.view ?? null });
  }
  if (req.method !== "POST") return json({ error: "POST" }, 405);
  const body = (await req.json().catch(() => ({}))) as { phrase?: unknown; ok?: unknown; invite?: unknown; local?: unknown };
  if (committed() && path !== "/account/join" && path !== "/account/join/confirm") return json({ error: "an account is being joined already" }, 409);
  try {
    switch (path) {
      case "/account/create": {
        const invite = typeof body.invite === "string" && body.invite.trim() ? body.invite.trim() : null;
        return await alone(async () => {
          endJoin();
          let made: { root: Uint8Array; account: string };
          try {
            made = body.local === true ? await localAccount(hostname(), pass()) : await cloudAccount(hostname(), pass(), invite);
          } catch (e) {
            // The relay wants an invite (one of your own), or wasn't reached:
            // the page asks for the one, and offers this machine only for the other.
            if (e instanceof RelayError && e.status === 403) return json({ error: e.message, invite: true }, 403);
            if (!(e instanceof RelayError) && !hasAccount()) return json({ error: `${CLOUD} didn't answer: ${(e as Error).message}`, offline: true }, 502);
            throw e;
          }
          await start(ready);
          return json({ account: made.account, phrase: toPhrase(made.root) });
        });
      }
      case "/account/recover": {
        const phrase = body.phrase;
        if (typeof phrase !== "string") return json({ error: "phrase" }, 400);
        return await alone(async () => {
          endJoin();
          const account = await recoverAccount(phrase, hostname(), pass());
          await start(ready);
          return json({ account });
        });
      }
      case "/account/join": {
        if (making) return json({ error: "an account is being made already" }, 409);
        if (hasAccount() && !joining()) return json({ error: "this machine is already in an account" }, 409);
        if (!join || join.view.error) join = startJoin(ready);
        await join.shown;
        return json({ join: join.view });
      }
      case "/account/join/confirm": {
        if (!join?.answer) return json({ error: "nothing to confirm" }, 409);
        const accepted = body.ok === true;
        join.answer(accepted);
        join.answer = undefined;
        // Answered: the code again, waiting, until joinAccount says how it went.
        const { sas: _, ...waiting } = join.view;
        join.view = { ...waiting, accepted };
        return json({ join: join.view });
      }
      case "/account/join/cancel":
        endJoin();
        return json({ join: null });
    }
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
  return json({ error: "not found" }, 404);
}
