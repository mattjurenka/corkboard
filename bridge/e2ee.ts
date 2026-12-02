// End-to-end encrypted boards from the command line, for now the only
// client (see .agent/plans/e2ee.md):
//
//   corkboard-bridge e2ee init [--invite CODE | --local] [--name NAME] [--passphrase]
//                              a new account, this machine its first device; prints
//                              the recovery phrase, once. --local: on this machine
//                              only, with no relay, until publish
//   corkboard-bridge e2ee publish [--invite CODE]
//                              an account made --local, onto the relay, and every change
//                              it kept meanwhile pushed
//   corkboard-bridge e2ee recover [--name NAME] [--passphrase]
//                              this machine into the account whose phrase is on stdin
//   corkboard-bridge e2ee pair [--name NAME] [--passphrase]
//                              this machine into an account another device approves
//   corkboard-bridge e2ee approve CODE
//                              let a pairing device in, on a device that's in
//   corkboard-bridge e2ee push-board KEY --local
//                              a board's card files, encrypted into its log on the relay
//   corkboard-bridge e2ee pull-board KEY
//                              the board from its log, decrypted and merged, as JSON
//   corkboard-bridge e2ee share KIND NAME ACCOUNT [read|write] | unshare KIND NAME ACCOUNT
//                              an object of this account's (a board, brain or memory)
//                              shared with another account, or no longer
//   corkboard-bridge e2ee shared
//                              what's shared with this account, and what it shares
//   corkboard-bridge e2ee compact [KIND NAME]
//                              the account's logs (or one) sealed into a snapshot, where
//                              they've grown enough (or that one regardless)
//   corkboard-bridge e2ee rotate
//                              the account onto a new root and key, this machine its only
//                              device (the others pair again); prints the new phrase
//   corkboard-bridge e2ee rotated
//                              this machine onto the new root another device rotated to
//   corkboard-bridge e2ee status | phrase | revoke DEVICE
//   corkboard-bridge e2ee relay-device DEVICE BOX [--name NAME]
//                              a relay-only device's cert (fleetd's: `corkboard-fleet device` prints
//                              its keys), as JSON: it opens channels to the account's nodes
//                              and is their owner there, but never has the root; revoke
//                              ends it as any device's
//   corkboard-bridge e2ee nodes | leader [this|DEVICE|none]
//                              the account's nodes connected to the relay, and the leader,
//                              the one its tunnel (<relay>/n/<handle>) goes to first
//   corkboard-bridge e2ee approve-connector
//                              a one-time code (ten minutes) for approving a connector
//                              at this machine's node's /authorize (bridge/node/)
//
// The relay is the server the bridge uses (cloud.ts). The passphrase, when there is
// one, is CORKBOARD_E2EE_PASSPHRASE or asked for.

import { existsSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { CLOUD } from "./cloud";
import { DATA_DIR } from "./dirs";
import { Keystore } from "./keystore";
import { own } from "../lib/dict";
import { type PlainCard, changesFor } from "./node/board";
import { type ObjectKind, accountKeys, newRoot, objectId, objectKey } from "../lib/e2ee/keys";
import { certify, checkCert, creation, newDevice, revoke, type Device } from "../lib/e2ee/device";
import { type Chain, type GrantTerms, type Permission, FORGE_BIND_SSH, PERMISSIONS, bindForgeAsDevice, forgeBindBytes, forgeGrantHash, grantForge, revokeForgeGrant, scopeOf } from "../lib/e2ee/forge";
import { sendRevocationToGate } from "../lib/e2ee/forge-client";
import type { RelayState } from "./publish";
import { approve, pairNew } from "../lib/e2ee/pairing";
import { fromPhrase, toPhrase } from "../lib/e2ee/phrase";
import { type Nodes, Relay } from "../lib/e2ee/relay";
import { type IndexEntry, checkRotated, entries, indexId, indexKey, keyOf, remember, rotate, share, sharedWithMe, unshare } from "../lib/e2ee/sharing";
import { Replica, memoryStore } from "../lib/e2ee/sync";
import { type DeviceCert, type Role, type Signed, KEY, ROLES, fromB64url, normalizeCode, showCode } from "../lib/e2ee/wire";

const USAGE =
  "usage: corkboard-bridge e2ee init|publish|recover|pair|approve CODE|push-board KEY --local|pull-board KEY|share KIND NAME ACCOUNT [ROLE]|unshare KIND NAME ACCOUNT|shared|compact [KIND NAME]|rotate|rotated|status|phrase|revoke DEVICE|relay-device DEVICE BOX [--name NAME]|nodes|leader [this|DEVICE|none]|approve-connector";

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const store = new Keystore();

function passphrase(args: string[], making: boolean): string | undefined {
  if (process.env.CORKBOARD_E2EE_PASSPHRASE) return process.env.CORKBOARD_E2EE_PASSPHRASE;
  if (making ? !args.includes("--passphrase") : !store.needsPassphrase()) return;
  const p = prompt("Passphrase for this machine's copy of the account key:") ?? "";
  if (!p) throw new Error("no passphrase given");
  return p;
}

const yes = (q: string) => /^y(es)?$/i.test((prompt(`${q} [y/N]`) ?? "").trim());

function relayFor(device?: Device, cert?: Signed<DeviceCert>) {
  return new Relay({ origin: CLOUD, device, cert, token: device ? store.token() : undefined, onToken: (t) => store.saveToken(t) });
}

// This machine as a device of its account, and the root, unlocked.
async function signedIn(args: string[]) {
  const d = store.device();
  if (!d || !store.exists()) throw new Error("this machine isn't in an encrypted account: corkboard-bridge e2ee init, recover or pair");
  if (d.relay === null) throw new Error(`this machine's account is only on this machine; corkboard-bridge e2ee publish puts it on ${CLOUD}`);
  if (d.relay !== CLOUD) throw new Error(`this machine's account is on ${d.relay}, not ${CLOUD} (CORKBOARD_CLOUD)`);
  const pass = passphrase(args, false);
  const root = await store.root(pass);
  return { ...d, root, pass, relay: relayFor(d.device, d.cert) };
}

function refuseTwice() {
  if (store.exists()) throw new Error(`this machine is already in an account (${store.dir}); it has one at a time`);
  if (store.started()) throw new Error(`this machine has half an account (${store.dir}: root.json or device.json without the other); nothing's made over it`);
}

// An account on this machine only, its key in the keychain: what init
// --local makes, and the first start's page when it's asked to (onboarding.ts).
export async function localAccount(name = hostname(), pass?: string) {
  refuseTwice();
  const root = newRoot();
  const keys = accountKeys(root);
  const device = newDevice();
  await store.saveRoot(root, pass);
  store.saveDevice(null, name, device, certify(keys, device, name));
  return { root, account: keys.id };
}

// An account made at the relay, this machine its first device: init, and
// the first start's page (onboarding.ts). invite: the relay's, where it
// wants one (the hosted one doesn't).
export async function cloudAccount(name = hostname(), pass?: string, invite: string | null = null) {
  refuseTwice();
  const root = newRoot();
  const keys = accountKeys(root);
  const device = newDevice();
  const cert = certify(keys, device, name);
  const relay = relayFor(device, cert);
  await relay.createAccount(creation(keys, CLOUD, invite), cert);
  await store.saveRoot(root, pass);
  store.saveDevice(CLOUD, name, device, cert);
  await relay.signIn();
  return { root, account: keys.id };
}

// Whether this machine's account is on a relay: false for one only here.
export const accountOnline = () => {
  const d = store.device();
  return !!d && store.exists() && d.relay !== null;
};

async function init(args: string[]) {
  refuseTwice();
  const name = option(args, "--name") ?? hostname();
  if (args.includes("--local")) {
    const { root, account } = await localAccount(name, passphrase(args, true));
    console.log(`Made the account ${account} on this machine (${name}) only; corkboard-bridge e2ee publish puts it on ${CLOUD}.\n`);
    return printPhrase(root, "Its recovery phrase, which is the only way back in with every device gone. Write it down; it isn't shown again:");
  }
  const { root, account } = await cloudAccount(name, passphrase(args, true), option(args, "--invite") ?? null);
  console.log(`Made the account ${account} on ${CLOUD}, with this machine (${name}) as its first device.\n`);
  printPhrase(root, "Its recovery phrase, which is the only way back in with every device gone. Write it down; it isn't shown again:");
}

// An account made only here, made at the relay with the keys it already
// has: publish, and the Fleet tab's setup (boards.ts), whose node then
// starts again online and pushes what it kept meanwhile.
export async function publishAccount(pass?: string, invite: string | null = null) {
  const d = store.device();
  if (!d || !store.exists()) throw new Error("this machine isn't in an account");
  if (d.relay !== null) throw new Error(`this machine's account is on ${d.relay} already`);
  const keys = accountKeys(await store.root(pass));
  const relay = relayFor(d.device, d.cert);
  await relay.createAccount(creation(keys, CLOUD, invite), d.cert);
  store.saveDevice(CLOUD, d.name, d.device, d.cert);
  await relay.signIn();
  return keys.id;
}

// An account made --local, made at the relay with the keys it already has,
// and each object's queue pushed: the index first, then what it lists. The
// replicas on disk don't change; they only have somewhere to sync now.
async function publish(args: string[]) {
  const keys = { id: await publishAccount(passphrase(args, false), option(args, "--invite") ?? null) };
  const me = await signedIn(args);
  const object = indexId(me.root);
  const index = await Replica.open({ transport: me.relay, key: indexKey(me.root), object, device: me.device.id, store: store.replica(object) });
  let ops = await index.push();
  for (const e of entries(index)) {
    const rep = await objectOf(me, index, e.kind, e.name);
    const n = await rep.push();
    ops += n;
    console.log(`${e.kind.padEnd(6)} ${e.name.padEnd(30)} ${n} changes`);
  }
  console.log(`\nThe account ${keys.id} is on ${CLOUD} now, with ${ops} changes pushed.`);
}

function printPhrase(root: Uint8Array, heading: string) {
  console.log(heading + "\n");
  const words = toPhrase(root).split(" ");
  for (let i = 0; i < words.length; i += 6) console.log("  " + words.slice(i, i + 6).map((w, j) => `${String(i + j + 1).padStart(2)}. ${w.padEnd(10)}`).join(" "));
  console.log();
}

// This machine back into the account whose phrase it is: recover, and the
// first start's page (onboarding.ts).
export async function recoverAccount(phrase: string, name = hostname(), pass?: string) {
  refuseTwice();
  const root = fromPhrase(phrase);
  const keys = accountKeys(root);
  const device = newDevice();
  const cert = certify(keys, device, name);
  await relayFor(device, cert).signIn();
  await store.saveRoot(root, pass);
  store.saveDevice(CLOUD, name, device, cert);
  return keys.id;
}

async function recover(args: string[]) {
  refuseTwice();
  const name = option(args, "--name") ?? hostname();
  console.log("The recovery phrase, on one line or several, then an empty line:");
  let phrase = "";
  for await (const line of console) {
    if (!line.trim()) break;
    phrase += " " + line;
  }
  const account = await recoverAccount(phrase, name, passphrase(args, true));
  console.log(`This machine (${name}) is a device of ${account} again.`);
}

// This machine into an account another device approves: pair, and the
// first start's page. The account can't have been made here meanwhile.
// by: the approving device's name, when it said.
export async function joinAccount(ui: Parameters<typeof pairNew>[3], name = hostname(), pass?: string) {
  refuseTwice();
  const device = newDevice();
  const got = await pairNew(relayFor(), device, name, ui);
  refuseTwice();
  await store.saveRoot(got.root, pass);
  store.saveDevice(CLOUD, name, device, got.cert);
  await relayFor(device, got.cert).signIn();
  return { account: got.cert.body.account, by: got.by };
}

async function pair(args: string[]) {
  refuseTwice();
  const name = option(args, "--name") ?? hostname();
  const pass = passphrase(args, true);
  const { account } = await joinAccount(
    {
      show: (code, qr) => console.log(`On a device that's in the account, run Pair a device (:AgentPair) in corkboard and type:\n\n  ${showCode(code)}\n\n(or scan: ${qr})\nWaiting...`),
      confirm: async (sas) => yes(`The other device shows a six-digit code. Is it ${sas}?`),
    },
    name,
    pass,
  );
  console.log(`This machine (${name}) is a device of ${account}.`);
}

async function approveCode(args: string[]) {
  const code = normalizeCode(args[1] ?? "");
  if (!code) throw new Error("approve takes the code the new device shows, XXXXX-XXXXX");
  const me = await signedIn(args);
  const cert = await approve(me.relay, me.root, code, {
    name: me.name,
    confirm: async (sas, join) => {
      console.log(`"${join.name}" (${join.device}) wants in.`);
      return yes(`Does it show ${sas}?`);
    },
  });
  console.log(`Let ${cert.body.name} in.`);
}

// Approving from the editor (cloud-session.ts's pair_*, :AgentPair): what it
// needs first, then the code until the device joins, then the answer.
export function pairStatus() {
  const d = store.device();
  return { account: !!d && store.exists() && d.relay === CLOUD, passphrase: store.needsPassphrase() };
}

// What Settings and the Fleet tab show of putting the account on the relay.
export function relayState(): RelayState {
  const d = store.device();
  return { account: !!d && store.exists(), online: accountOnline(), host: new URL(CLOUD).host, passphrase: store.needsPassphrase() };
}

const approving = new Map<string, { answer: (ok: boolean) => void; done: Promise<Signed<DeviceCert>> }>();

// at: the keystore and relay (a test's), else this machine's.
export async function pairApprove(typed: string, pass?: string, at: { store: Keystore; relay: string } = { store, relay: CLOUD }): Promise<{ id: string; sas: string; name: string; device: string }> {
  const code = normalizeCode(typed);
  if (!code) throw new Error("that isn't a code: it's the ten letters and digits the new device shows");
  const d = at.store.device();
  if (!d || !at.store.exists() || d.relay !== at.relay) throw new Error("this machine isn't in an account the phone can join");
  const root = await at.store.root(pass || process.env.CORKBOARD_E2EE_PASSPHRASE);
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    let joined = false;
    // The device joins as soon as it sees the commit; unanswered, it's turned away.
    const done = approve(
      new Relay({ origin: at.relay, device: d.device, cert: d.cert, token: at.store.token(), onToken: (t) => at.store.saveToken(t) }),
      root,
      code,
      {
        name: d.name,
        confirm: (sas, join) =>
          new Promise<boolean>((answer) => {
            joined = true;
            approving.set(id, { answer, done });
            setTimeout(() => answer(false), 5 * 60_000).unref();
            resolve({ id, sas, ...join });
          }),
      },
      { until: Date.now() + 20_000 },
    );
    done
      .catch((e) => {
        const m = (e as Error).message;
        if (!joined) reject(new Error(/no such pairing/.test(m) ? "no device is showing that code; check it, or start again on the device" : /timed out/.test(m) ? "the device didn't answer; start again on it" : m));
      })
      .finally(() => setTimeout(() => approving.delete(id), 60_000).unref());
  });
}

export async function pairConfirm(id: string, ok: boolean): Promise<{ name: string }> {
  const p = approving.get(id);
  if (!p) throw new Error("that pairing is over; start again");
  approving.delete(id);
  p.answer(ok);
  return { name: (await p.done).body.name };
}

// Git through the forge gate (.agent/plans/forge-keys.md), from the editor
// (boards.ts's forge_*, corkboard/forge.lua). A full device is the account
// there; the account is bound to its Forgejo user by the first of its
// devices to start with an SSH key Forgejo has (forgeBound), and grants from
// this device (Give git access) are for agents.
export const FORGE_GATE = process.env.CORKBOARD_FORGE_GATE || "https://git.corkboard.fyi";

// The account's id, as accountId; no root needed.
async function accountOf(device: Device, cert: Signed<DeviceCert>) {
  const relay = relayFor(device, cert);
  await relay.token();
  return relay.account!;
}

export function forgeStatus() {
  const f = store.forge();
  return { ...pairStatus(), gate: FORGE_GATE, user: f?.gate === FORGE_GATE ? (f.user ?? null) : null, grants: f?.grants.length ?? 0 };
}

const run = async (cmd: string[], stdin?: Uint8Array) => {
  const p = Bun.spawn(cmd, { stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, SSH_ASKPASS_REQUIRE: "never" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
};

// Who this machine's SSH key is on the forge, as Forgejo greets it.
async function sshUser(host: string): Promise<string | null> {
  const hello = await run(["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", `git@${host}`]);
  return /Hi there,? ([\w.-]+)!/.exec(hello.out + hello.err)?.[1] ?? null;
}

// Signatures over bytes by each key ssh would try for host, through the
// agent or unencrypted on disk.
async function sshSigs(host: string, bytes: Uint8Array): Promise<string[]> {
  const files = (await run(["ssh", "-G", host])).out
    .split("\n")
    .filter((l) => l.startsWith("identityfile "))
    .map((l) => l.slice(13).replace(/^~/, process.env.HOME ?? "~"))
    .filter((p) => existsSync(p));
  const sigs: string[] = [];
  for (const key of files) {
    for (const f of existsSync(key + ".pub") ? [key + ".pub", key] : [key]) {
      const r = await run(["ssh-keygen", "-Y", "sign", "-q", "-n", FORGE_BIND_SSH, "-f", f], bytes);
      if (r.code === 0 && r.out.includes("BEGIN SSH SIGNATURE")) {
        sigs.push(r.out);
        break;
      }
    }
  }
  return sigs;
}

// The account bound to its Forgejo user at the gate, if it isn't yet: by a
// full device of this machine's, shown by its SSH key. Null where it can't be.
export async function forgeBound(): Promise<string | null> {
  const d = store.device();
  if (!d || !store.exists() || d.relay !== CLOUD || d.cert.body.role === "relay") return null;
  const f = store.forge();
  if (f?.gate === FORGE_GATE && f.user) return f.user;
  const relay = relayFor(d.device, d.cert);
  await relay.token();
  const account = relay.account!;
  const view = await relay.accountView(account);
  const origin = new URL(FORGE_GATE).origin;
  const host = new URL(FORGE_GATE).host;
  const user = await sshUser(host);
  if (!user) return null;
  const bind = bindForgeAsDevice(d.device, view.id, view.key, origin, user);
  const sigs = await sshSigs(host, forgeBindBytes(bind.body));
  if (!sigs.length) return null;
  const res = await fetch(new URL("/gate/bind", FORGE_GATE), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ view, bind, cert: d.cert, ssh: sigs }) });
  const got = (await res.json().catch(() => ({}))) as { user?: string; error?: string };
  if (!res.ok || !got.user) throw new Error(`forge gate: ${got.error ?? res.status}`);
  store.saveForge({ v: 1, gate: FORGE_GATE, account, user: got.user, grants: f?.gate === FORGE_GATE ? f.grants : [] });
  return got.user;
}

export type ForgeAsk = { holder: string; name: string; repos: string; perms: string; refs: string; days: number };

// A grant from this device to holder's key: what the holder shows the gate
// (its chain), kept here too so it can be taken back.
export async function forgeGrant(a: ForgeAsk): Promise<{ hash: string; name: string; expires: number; chain: Chain; account: string }> {
  const holder = a.holder.trim();
  if (!KEY.test(holder)) throw new Error("the holder is a key: a device's id");
  const d = store.device();
  if (!d || !store.exists() || d.relay !== CLOUD) throw new Error("this machine isn't in an encrypted account");
  if (d.cert.body.role === "relay") throw new Error("this machine holds grants; it can't give them");
  // What the grant is for needs the account bound; it is by now, where it can be.
  await forgeBound().catch(() => null);
  const account = store.forge()?.account ?? (await accountOf(d.device, d.cert));
  const perms: GrantTerms["perms"] = {};
  for (const p of a.perms.split(/[\s,]+/).filter(Boolean)) {
    const [name, level = "read"] = p.split(":");
    if (!PERMISSIONS.includes(name as Permission) || (level !== "read" && level !== "write")) throw new Error(`not a permission: ${p}`);
    perms[name as Permission] = level;
  }
  const refs = a.refs.split(/[\s,]+/).filter(Boolean);
  const days = Number(a.days);
  if (!(days > 0 && days <= 366)) throw new Error("expires in 1 to 366 days");
  const terms: GrantTerms = { name: a.name.trim() || "git", repos: a.repos.split(/[\s,]+/).filter(Boolean), perms, refs: refs.length ? refs : null, expires: Date.now() + days * 86400_000 };
  const grant = grantForge(d.device, account, holder, terms);
  const scope = scopeOf(grant.body);
  if (typeof scope === "string") throw new Error(scope);
  const out = { hash: forgeGrantHash(grant.body), name: grant.body.name, expires: grant.body.expires, chain: { cert: d.cert, grants: [grant] }, account };
  const f = store.forge();
  const kept = f?.gate === FORGE_GATE ? f : { v: 1 as const, gate: FORGE_GATE, account, grants: [] };
  kept.grants = [...kept.grants.filter((g) => g.expires > Date.now()), { hash: out.hash, name: out.name, holder, expires: out.expires, chain: out.chain }];
  store.saveForge(kept);
  return out;
}

// The grants given from here that haven't run out, for Take back git access.
export function forgeGrants() {
  const f = store.forge();
  if (f?.gate !== FORGE_GATE) return [];
  return f.grants.filter((g) => g.expires > Date.now()).map(({ hash, name, holder, expires }) => ({ hash, name, holder, expires }));
}

// A grant taken back at the gate: its sessions end, and any grant under it.
export async function forgeRevoke(hash: string) {
  const d = store.device();
  const f = store.forge();
  const g = f?.gate === FORGE_GATE ? f.grants.find((x) => x.hash === hash) : undefined;
  if (!d || !f || !g) throw new Error("no such grant from this machine");
  await sendRevocationToGate(FORGE_GATE, f.account, { grant: revokeForgeGrant(d.device, f.account, hash) });
  store.saveForge({ ...f, grants: f.grants.filter((x) => x.hash !== hash) });
  return { name: g.name };
}

// A board as the card files have it, as cards with their logs.
async function plainBoard(key: string): Promise<PlainCard[]> {
  const dir = join(DATA_DIR, "boards", key);
  if (!existsSync(join(dir, "tasks"))) throw new Error(`no board ${key} in ${join(DATA_DIR, "boards")}`);
  // Only now: mcp/cards.ts asks git where it is when it loads.
  const { cardsOf } = await import("./card-files");
  return cardsOf(dir);
}

type Me = Awaited<ReturnType<typeof signedIn>>;

// The account's id: its first key, which a rotation doesn't change. The
// relay's token says it; a cert names the key it was signed by.
async function accountId(me: Me) {
  await me.relay.token();
  return me.relay.account!;
}

// The account's index: every object it has, and the key of each on one of its own.
async function indexOf(me: Me) {
  const object = indexId(me.root);
  const index = await Replica.open({ transport: me.relay, key: indexKey(me.root), object, device: me.device.id, store: store.replica(object) });
  await index.sync();
  return index;
}

type Kind = IndexEntry["kind"];

function kindOf(kind: string | undefined): Kind {
  if (kind !== "board" && kind !== "brain" && kind !== "memory") throw new Error(`a kind is board, brain or memory, not ${kind ?? "nothing"}`);
  return kind;
}

const entryOf = (index: Replica, kind: ObjectKind, name: string) => entries(index).find((e) => e.kind === kind && e.name === name);

// One of the account's objects, under the key and epoch its index entry
// gives (a shared one keeps its id and has a key of its own), else its derived one.
async function objectOf(me: Me, index: Replica, kind: Kind, name: string) {
  const e = entryOf(index, kind, name);
  const object = e?.object ?? objectId(me.root, kind, name);
  const keyAt = async (epoch: number) => {
    await index.pull();
    const now = entryOf(index, kind, name);
    return now?.epoch === epoch ? keyOf(me.root, now) : undefined;
  };
  return Replica.open({ transport: me.relay, key: e ? keyOf(me.root, e) : objectKey(me.root, kind, name), epoch: e?.epoch ?? 0, keyOf: keyAt, object, device: me.device.id, store: store.replica(object) });
}

// Into the index the first time it's pushed, and compacted when it's grown.
async function pushed(index: Replica, rep: Replica, kind: Kind, name: string) {
  if (!entries(index).some((e) => e.object === rep.object)) {
    await remember(index, { object: rep.object, kind, name, epoch: rep.currentEpoch });
    await index.push();
  }
  if (rep.worthCompacting && (await rep.compact())) console.error(`${kind} ${name}: compacted`);
}

async function pushBoard(args: string[]) {
  const key = args[1];
  if (!key || !args.includes("--local")) throw new Error("push-board takes a board's key and --local (the card files')");
  const me = await signedIn(args);
  const index = await indexOf(me);
  const rep = await objectOf(me, index, "board", key);
  await rep.pull();
  const had = new Map(rep.cards().map((c) => [c.id, c]));
  const changes = (await plainBoard(key)).flatMap((c) => changesFor(c, had.get(c.id)));
  if (changes.length) await rep.change(...changes);
  const n = await rep.push();
  await pushed(index, rep, "board", key);
  console.error(`${key}: ${n} ops pushed (${rep.cards().length} cards), as ${rep.object}`);
}

async function pullBoard(args: string[]) {
  const key = args[1];
  if (!key) throw new Error("pull-board takes a board's key");
  const me = await signedIn(args);
  const rep = await objectOf(me, await indexOf(me), "board", key);
  await rep.sync();
  if (rep.rejected.length) console.error(`${rep.rejected.length} ops didn't open and were skipped: ${rep.rejected.slice(0, 5).join(", ")}`);
  console.log(JSON.stringify(rep.cards(), null, 2));
}

// The recovery phrase again, for an account the bridge made with no one
// there to write it down.
async function phrase(args: string[]) {
  if (!store.exists()) throw new Error("this machine isn't in an encrypted account");
  printPhrase(await store.root(passphrase(args, false)), "This account's recovery phrase, the only way back in with every device gone:");
}

async function status(args: string[]) {
  const d = store.device();
  if (!d) return console.log("This machine isn't in an encrypted account.");
  const id = store.token()?.account ?? d.cert.body.account;
  console.log(`account  ${id}\ndevice   ${d.device.id} (${d.name})\nrelay    ${d.relay ?? "none: only on this machine (e2ee publish)"}\nkey      ${store.needsPassphrase() ? "under a passphrase" : "in the keychain (a file)"}`);
  if (id !== d.cert.body.account) console.log(`signs as ${d.cert.body.account} (rotated)`);
  if (d.relay !== CLOUD) return;
  const me = await signedIn(args);
  const revoked = await me.relay.revoked();
  const problem = checkCert(d.cert.body.account, d.cert, revoked as never);
  console.log(`state    ${problem ?? "signed in"}`);
}

function showNodes(n: Nodes, me: string) {
  // A device by the name it connected with, when the relay keeps names.
  const named = (d: string) => {
    const k = n.known?.find((x) => x.device === d);
    return `${k ? `${k.name} ` : ""}${d}${d === me ? " (this machine)" : ""}`;
  };
  console.log(`tunnel   ${n.url}`);
  console.log(`leader   ${n.leader ? `${named(n.leader)}${n.connected.some((c) => c.device === n.leader) ? "" : ", not connected"}` : "none: the newest connected node answers"}`);
  for (const c of n.connected) console.log(`connected ${named(c.device)} since ${new Date(c.since).toISOString()}`);
  if (!n.connected.length) console.log("connected none");
  for (const k of n.known ?? []) if (!n.connected.some((c) => c.device === k.device)) console.log(`away     ${named(k.device)}, seen ${new Date(k.seen).toISOString()}`);
}

async function listNodes(args: string[]) {
  const me = await signedIn(args);
  showNodes(await me.relay.nodes(), me.device.id);
}

async function setLeader(args: string[]) {
  const which = args[1];
  if (!which) throw new Error("leader takes this, a device's id (e2ee nodes lists them), or none");
  const me = await signedIn(args);
  showNodes(await me.relay.setLeader(which === "none" ? null : which === "this" ? me.device.id : which), me.device.id);
}

async function shareObject(args: string[]) {
  const [, k, name, member, role = "write"] = args;
  if (!name || !member) throw new Error("share takes a kind, a name and the account to share with");
  if (!ROLES.includes(role as Role)) throw new Error(`a role is ${ROLES.join(" or ")}`);
  const kind = kindOf(k);
  const me = await signedIn(args);
  const id = await accountId(me);
  const index = await indexOf(me);
  const rep = await objectOf(me, index, kind, name);
  await rep.sync();
  await share(me.relay, me.root, id, index, rep, { kind, name, member: await me.relay.accountView(member), role: role as Role });
  console.log(`Shared ${kind} ${name} with ${member} (${role}).`);
}

async function unshareObject(args: string[]) {
  const [, k, name, member] = args;
  if (!name || !member) throw new Error("unshare takes a kind, a name and the account to stop sharing with");
  const kind = kindOf(k);
  const me = await signedIn(args);
  const index = await indexOf(me);
  const rep = await objectOf(me, index, kind, name);
  await rep.sync();
  await unshare(me.relay, me.root, await accountId(me), index, rep, member);
  console.log(`${member} no longer has ${kind} ${name}; it's on a new key, which they don't get.`);
}

async function listShared(args: string[]) {
  const me = await signedIn(args);
  const id = await accountId(me);
  const { objects, bad } = await sharedWithMe(me.relay, accountKeys(me.root), id);
  console.log("Shared with this account:");
  for (const o of objects) console.log(`  ${o.kind} ${o.name}  from ${o.owner} (${o.role})`);
  if (!objects.length) console.log("  nothing");
  for (const b of bad) console.log(`  (skipped ${b})`);
  console.log("Shared by this account:");
  let any = false;
  for (const e of entries(await indexOf(me)).filter((e) => e.key)) {
    const members = [...new Map((await me.relay.grants(e.object)).map(({ grant }) => [grant.body.member, grant.body.role])).entries()];
    for (const [m, role] of members) console.log(`  ${e.kind} ${e.name}  with ${m} (${role})`);
    any ||= members.length > 0;
  }
  if (!any) console.log("  nothing");
}

async function compact(args: string[]) {
  const [, k, name] = args;
  const me = await signedIn(args);
  const index = await indexOf(me);
  const only = k ? entryOf(index, kindOf(k), name ?? "") : undefined;
  if (k && !only) throw new Error(`${k} ${name ?? ""} isn't in this account's index`);
  for (const e of only ? [only] : entries(index)) {
    const rep = await objectOf(me, index, e.kind, e.name);
    await rep.sync();
    if (!only && !rep.worthCompacting) continue;
    console.log(`${e.kind} ${e.name}: ${(await rep.compact()) ? "compacted" : "nothing to compact"}`);
  }
}

// This machine's half of a rotation: the new root kept before anything is
// sent, so a crash midway doesn't lose it; then the relay told, and kept as
// the root. Other devices' certs aren't known here, so only this one stays.
async function rotateAccount(args: string[]) {
  const me = await signedIn(args);
  const id = await accountId(me);
  if (!yes("Rotate this account onto a new root? Every other device will have to pair again, and the recovery phrase changes.")) return;
  const pass = me.pass;
  const r = await rotate(me.relay, me.root, id, me.device, [me.cert.body], {
    replica: (_root, object, key, epoch) => Replica.open({ transport: me.relay, key, epoch, object, device: me.device.id, store: memoryStore() }),
    keepRoot: (root) => store.saveRoot(root, pass, "rotating.json"),
  });
  await store.saveRoot(r.root, pass);
  store.saveDevice(CLOUD, me.name, me.device, r.cert);
  rmSync(join(store.dir, "rotating.json"), { force: true });
  await me.relay.signIn();
  console.log(`Rotated ${id} onto ${accountKeys(r.root).id}. Pair the other devices again.\n`);
  printPhrase(r.root, "The new recovery phrase; the old one no longer opens anything new. Write it down; it isn't shown again:");
}

// A device another one kept in its rotation: the new root and cert it left
// for this one, checked against the key this machine knew.
async function rotatedOnto(args: string[]) {
  const me = await signedIn(args);
  const id = store.token()?.account ?? me.cert.body.account;
  const got = checkRotated(await me.relay.rotated(id, me.device.id), me.cert.body.account, me.device);
  await store.saveRoot(got.root, me.pass);
  store.saveDevice(CLOUD, me.name, me.device, got.cert);
  await relayFor(me.device, got.cert).signIn();
  console.log(`This machine (${me.name}) is on ${id}'s new key, ${got.cert.body.account}.`);
}

async function revokeDevice(args: string[]) {
  const device = args[1];
  if (!device) throw new Error("revoke takes a device's id (status shows this one's)");
  const me = await signedIn(args);
  if (device === me.device.id && !yes("That's this machine. Revoke it anyway?")) return;
  const r = revoke(accountKeys(me.root), device);
  await me.relay.revoke(r);
  // The gate keeps its own list: the device's sessions and grants end there too.
  await sendRevocationToGate(FORGE_GATE, me.relay.account!, { revocation: r }).catch((e) => console.error(`The forge gate didn't take it: ${e instanceof Error ? e.message : e}`));
  console.log(`Revoked ${device}.`);
}

// Signed here, where the root is; the device's keys never leave its machine.
async function relayDevice(args: string[]) {
  const [, device, box] = args;
  if (!device || !KEY.test(device) || !box || !KEY.test(box)) throw new Error("relay-device takes the device's id and box key (corkboard-fleet device prints them)");
  const me = await signedIn(args);
  const cert = certify(accountKeys(me.root), { id: device, box: fromB64url(box) }, option(args, "--name") ?? "fleetd", Date.now(), "relay");
  console.log(JSON.stringify(cert));
}

// The same from the editor: a fleet host's relay-only device, signed here
// for the account this machine is in. Add a fleet host pastes what the host
// printed (fleetCertify); the Fleet tab's setup of fleet in WSL (wsl.ts) has
// the id and box key from the distro's fleetd.
export async function fleetCert(device: string, box: string, name: string, pass?: string, at: { store: Keystore; relay: string } = { store, relay: CLOUD }): Promise<Signed<DeviceCert>> {
  if (!KEY.test(device) || !KEY.test(box)) throw new Error("that isn't a device's id and box key");
  const d = at.store.device();
  if (!d || !at.store.exists() || d.relay !== at.relay) throw new Error("this machine isn't in an account a fleet host can join");
  const root = await at.store.root(pass || process.env.CORKBOARD_E2EE_PASSPHRASE);
  return certify(accountKeys(root), { id: device, box: fromB64url(box) }, name, Date.now(), "relay");
}

// The same as `revoke` from the editor (Settings' devices): another of the
// account's devices revoked, at the relay and the forge's gate. Not this
// machine's own, which the command alone does, asking first.
export async function deviceRevoke(device: string, pass?: string, at: { store: Keystore; relay: string; gate?: string } = { store, relay: CLOUD, gate: FORGE_GATE }): Promise<void> {
  if (!KEY.test(String(device))) throw new Error("that isn't a device's id");
  const d = at.store.device();
  if (!d || !at.store.exists() || d.relay !== at.relay) throw new Error("this machine isn't in an account on the relay");
  if (device === d.device.id) throw new Error("that's this machine");
  const root = await at.store.root(pass || process.env.CORKBOARD_E2EE_PASSPHRASE);
  const r = revoke(accountKeys(root), device);
  const relay = new Relay({ origin: at.relay, device: d.device, cert: d.cert, token: at.store.token(), onToken: (t) => at.store.saveToken(t) });
  await relay.revoke(r);
  if (at.gate) await sendRevocationToGate(at.gate, relay.account!, { revocation: r }).catch((e) => console.error(`The forge gate didn't take it: ${e instanceof Error ? e.message : e}`));
}

// boards.ts's fleet_certify: said is what `corkboard-fleet device` printed
// on the host, or just its id and box key: the first key in it, and the
// first after that isn't the id again. The cert is handed back to be pasted
// there, as the command that keeps it (in the file the host named, if it
// named one); nothing's published.
export async function fleetCertify(said: string, pass?: string, at: { store: Keystore; relay: string } = { store, relay: CLOUD }): Promise<{ device: string; name: string; cert: string; command: string }> {
  said = String(said ?? "");
  const keys = said.split(/[^A-Za-z0-9_-]+/).filter((w) => KEY.test(w));
  const device = keys[0];
  const box = keys.find((k) => k !== device);
  if (!device || !box) throw new Error("that has no device in it: paste what corkboard-fleet device printed on the host");
  const name = /--name\s+([\w.-]{1,64})/.exec(said)?.[1] ?? "fleetd";
  const cert = JSON.stringify(await fleetCert(device, box, name, pass, at));
  const file = /device cert ([\w./-]+) </.exec(said)?.[1];
  return { device, name, cert, command: `corkboard-fleet device cert${file ? ` ${file}` : ""} <<'EOF'\n${cert}\nEOF` };
}

export async function cli(args: string[]) {
  const commands: Record<string, (a: string[]) => Promise<void>> = {
    init,
    publish,
    recover,
    pair,
    approve: approveCode,
    "push-board": pushBoard,
    "pull-board": pullBoard,
    share: shareObject,
    unshare: unshareObject,
    shared: listShared,
    compact,
    rotate: rotateAccount,
    rotated: rotatedOnto,
    status,
    phrase,
    revoke: revokeDevice,
    "relay-device": relayDevice,
    nodes: listNodes,
    leader: setLeader,
    "approve-connector": async () => console.log((await import("./node/serve")).approvalCode()),
  };
  const run = own(commands, args[0]);
  if (!run) {
    console.error(USAGE);
    process.exit(2);
  }
  try {
    await run(args);
    process.exit(0);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

if (import.meta.main) await cli(process.argv.slice(2));
