import test from "node:test";
import assert from "node:assert/strict";
import { registerDigestControls } from "../src/digest_ui.js";

const CHAT = "-1003804919781";
const at = new Date("2027-01-02T04:00:00Z");
function harness() {
  const calls = [];
  const commands = {};
  const handlers = {};
  const services = {};
  const modes = { cases: "daily", science: "daily" };
  let clock = at;
  const job = (key) => ({
    key, mode: modes[key], next_due: null, consistent: true,
  });
  const api = {
    registerCommand: (c) => { commands[c.name] = c; },
    registerInteractiveHandler: (h) => { handlers[h.namespace] = h; },
    registerService: (s) => { services[s.id] = s; },
  };
  const cli = async (...args) => {
    calls.push(args);
    if (args[0] === "status") return { jobs: [job(args[1])] };
    if (args[0] === "set") {
      modes[args[1]] = args[2];
      return job(args[1]);
    }
    if (args[0] === "tick") return { dispatches: [] };
    throw new Error("Unexpected CLI call");
  };
  registerDigestControls(api, { cli, now: () => clock });

  const command = (topic, patch = {}) => commands.digests.handler({
    channel: "telegram", to: "telegram:" + CHAT, messageThreadId: topic, isAuthorizedSender: true, ...patch,
  });
  async function callback(topic, payload, patch = {}) {
    const output = {};
    const ctx = {
      auth: { isAuthorizedSender: true },
      callback: { chatId: CHAT, payload },
      threadId: topic,
      respond: {
        reply: async (data) => { output.reply = data; },
        editMessage: async (data) => { output.edit = data; },
      },
      ...patch,
    };
    assert.deepEqual(await handlers.digests.handler(ctx), { handled: true });
    return output;
  }

  function confirmToken(output) {
    const data = output.edit.buttons[0][0].callback_data;
    assert.ok(data.startsWith("digests:apply:"));
    return data.slice("digests:".length);
  }

  return { calls, commands, handlers, services, command, callback, confirmToken,
    setClock: (when) => { clock = when; } };
}

test("command is native, authorized and scoped to the current topic", async () => {
  const h = harness();
  assert.equal(h.commands.digests.requireAuth, true);
  assert.deepEqual(h.commands.digests.channels, ["telegram"]);
  const cases = await h.command(74);
  assert.match(cases.presentation.blocks[0].text, /OpenClaw Automation Cases/);
  assert.doesNotMatch(JSON.stringify(cases), /Daily Science Publications Digest/);
  const science = await h.command(276);
  assert.match(science.presentation.blocks[0].text, /Daily Science Publications Digest/);
  assert.doesNotMatch(JSON.stringify(science), /OpenClaw Automation Cases/);
  assert.deepEqual(h.calls, [["status", "cases"], ["status", "science"]]);
});

test("command rejects unapproved group, topic and unauthorized sender", async () => {
  const h = harness();
  for (const [topic, patch] of [[99, {}], [undefined, {}], [74, { to: "telegram:-999" }], [74, { isAuthorizedSender: false }]]) {
    assert.equal((await h.command(topic, patch)).presentation, undefined);
  }
  assert.deepEqual(h.calls, []);
});

test("callbacks reject wrong topic, chat and unauthorized senders", async () => {
  const h = harness();
  assert.ok((await h.callback(276, "confirm:cases:off")).reply);
  assert.ok((await h.callback(74, "confirm:cases:off", {
    callback: { chatId: "-999", payload: "confirm:cases:off" },
  })).reply);
  assert.ok((await h.callback(74, "confirm:cases:off", { auth: { isAuthorizedSender: false } })).reply);
  assert.deepEqual(h.calls, []);
});

test("only an unexpired confirmation can mutate its own job exactly once", async () => {
  const h = harness();
  const token = h.confirmToken(await h.callback(74, "confirm:cases:3d"));
  assert.deepEqual(h.calls, []);
  assert.ok((await h.callback(276, token)).reply);
  assert.deepEqual(h.calls, []);
  const applied = await h.callback(74, token);
  assert.match(applied.edit.text, /Розклад збережено/);
  assert.deepEqual(h.calls, [["set", "cases", "3d"], ["status", "cases"]]);
  assert.match((await h.callback(74, token)).edit.text, /недійсне/);
  assert.equal(h.calls.length, 2);
});

test("cancel and expired confirmations do not change a job", async () => {
  const h = harness();
  const confirmed = await h.callback(276, "confirm:science:off");
  const cancel = confirmed.edit.buttons[1][0].callback_data.slice("digests:".length);
  await h.callback(276, cancel);
  assert.deepEqual(h.calls, [["status", "science"]]);
  assert.match((await h.callback(276, h.confirmToken(confirmed))).edit.text, /недійсне/);
  const token = h.confirmToken(await h.callback(276, "confirm:science:7d"));
  h.setClock(new Date(at.getTime() + 6 * 60 * 1000));
  assert.match((await h.callback(276, token)).edit.text, /недійсне/);
  assert.deepEqual(h.calls, [["status", "science"]]);
});

test("scheduler service starts only inside configured Kyiv minute window", async () => {
  const h = harness();
  const service = h.services["digest-schedule"];
  const logger = { info() {}, warn() {} };
  service.start({ logger });
  service.stop();
  assert.deepEqual(h.calls, []);
  h.setClock(new Date("2027-01-02T05:00:00Z"));
  service.start({ logger });
  service.stop();
  assert.deepEqual(h.calls, [["tick"]]);
});
