// Settings' devices' revoke (e2ee.ts's deviceRevoke), against a relay
// (lib/testing/relay.ts): another device of the account is out, this
// machine's own isn't revoked from here.

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { certify, creation, newDevice } from "../lib/e2ee/device";
import { accountKeys, newRoot } from "../lib/e2ee/keys";
import { Relay } from "../lib/e2ee/relay";
import { serveRelay } from "../lib/testing/relay";
import { deviceRevoke } from "./e2ee";
import { Keystore } from "./keystore";

const relay = await serveRelay();
const dir = mkdtempSync(join(tmpdir(), "corkboard-device-revoke-"));
afterAll(() => {
  relay.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("revokes another of the account's devices, not this machine's, and not with a wrong passphrase", async () => {
  const store = new Keystore(join(dir, "laptop"));
  const root = newRoot();
  const keys = accountKeys(root);
  const d = newDevice();
  const cert = certify(keys, d, "laptop");
  await store.saveRoot(root, "pass");
  store.saveDevice(relay.origin, "laptop", d, cert);
  await new Relay({ origin: relay.origin, device: d, cert }).createAccount(creation(keys, relay.origin, relay.invite), cert);
  const at = { store, relay: relay.origin };

  const phone = newDevice();
  const phoneCert = certify(keys, phone, "phone");
  await new Relay({ origin: relay.origin, device: phone, cert: phoneCert }).signIn();

  await expect(deviceRevoke(phone.id, "wrong", at)).rejects.toThrow();
  await expect(deviceRevoke(d.id, "pass", at)).rejects.toThrow("that's this machine");
  await expect(deviceRevoke("../x", "pass", at)).rejects.toThrow("that isn't a device's id");
  await deviceRevoke(phone.id, "pass", at);
  await expect(new Relay({ origin: relay.origin, device: phone, cert: phoneCert }).signIn()).rejects.toThrow();
  const list = await new Relay({ origin: relay.origin, device: d, cert }).revoked();
  expect(list.map((r) => r.body.device)).toEqual([phone.id]);
  // This machine is still in.
  expect((await new Relay({ origin: relay.origin, device: d, cert }).signIn()).account).toBe(keys.id);
});
