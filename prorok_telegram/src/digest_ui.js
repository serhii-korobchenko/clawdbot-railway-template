import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const modes = { daily: "Щодня", "3d": "Кожні 3 дні", "7d": "Кожні 7 днів", off: "Вимкнено" };
const jobs = { cases: "OpenClaw Automation Cases", science: "Daily Science Publications Digest" };
const hours = { cases: "07:00", science: "09:00" };
const chat = "-1003804919781";
const topics = { cases: "74", science: "276" };
const topicKey = (chatId, threadId) => String(chatId) === chat
  ? Object.keys(topics).find((key) => topics[key] === String(threadId)) : undefined;
const clock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Kyiv", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const button = (label, payload, style, reusable = true) => ({
  label, value: "digests:" + payload, ...(style ? { style } : {}), reusable,
});
const row = (...buttons) => ({ type: "buttons", buttons });
const txt = (text) => ({ type: "text", text });
const panel = (title, ...blocks) => ({ title, tone: "neutral", blocks });

async function runCli(...args) {
  const { stdout } = await execFileAsync("python3", ["/app/scripts/digest_schedule_cli.py", ...args], {
    timeout: 90000, maxBuffer: 128 * 1024, env: process.env,
  });
  return JSON.parse(stdout);
}

function summary(job) {
  const next = job.next_due ? job.next_due.slice(0, 16).replace("T", " ") + " (Київ)" : "не заплановано";
  return [
    jobs[job.key],
    "Режим: " + modes[job.mode],
    "Час: " + hours[job.key] + " (Київ)",
    "Наступна розсилка: " + next,
    ...(job.consistent ? [] : ["⚠️ Стан не узгоджений. Оберіть режим повторно."]),
  ].join("\n");
}

export function registerDigestControls(api, { cli = runCli, now = () => new Date() } = {}) {
  // Confirmation is short-lived, single-use, and never accepts job IDs or shell arguments.
  const confirmations = new Map();
  const keyValid = (key) => Object.hasOwn(jobs, key);
  const modeValid = (mode) => Object.hasOwn(modes, mode);

  async function settings(key, notice = "") {
    if (!keyValid(key)) throw new Error("Unknown job");
    const state = await cli("status", key);
    const job = state.jobs.find((item) => item.key === key);
    if (!job) throw new Error("Missing job");
    return panel("⚙️ Розклад розсилки",
      txt((notice ? notice + "\n\n" : "") + summary(job)),
      ...Object.entries(modes).map(([mode, label]) => row(button(
        (mode === job.mode ? "✅ " : "") + label, "confirm:" + key + ":" + mode))),
      row(button("🔄 Оновити стан", "home:" + key)));
  }

  function confirm(key, mode) {
    if (!keyValid(key) || !modeValid(mode)) throw new Error("Invalid mode");
    const timestamp = now().getTime();
    for (const [token, item] of confirmations) {
      if (item.expires <= timestamp) confirmations.delete(token);
    }
    if (confirmations.size >= 100) confirmations.delete(confirmations.keys().next().value);
    const token = randomBytes(12).toString("hex");
    confirmations.set(token, { key, mode, expires: timestamp + 5 * 60 * 1000 });
    return panel("Підтвердження",
      txt(jobs[key] + "\nРежим: " + modes[mode] + "\nЧас залишається " + hours[key] + " за Києвом."),
      row(button("✅ Підтвердити", "apply:" + key + ":" + token, "primary", false)),
      row(button("◀️ Скасувати", "cancel:" + key + ":" + token)));
  }

  async function route(payload, key) {
    const parts = String(payload).split(":");
    if (parts[1] !== key) throw new Error("Wrong topic");
    if (parts.length === 2 && parts[0] === "home") return settings(key);
    if (parts.length === 3 && parts[0] === "confirm") return confirm(key, parts[2]);
    if (parts.length === 3 && (parts[0] === "apply" || parts[0] === "cancel")) {
      const token = parts[2];
      const item = confirmations.get(token);
      if (!item || item.key !== key || item.expires <= now().getTime())
        return panel("Підтвердження недійсне", txt("Відкрийте меню повторно."), row(button("⚙️ Розклад", "home:" + key)));
      confirmations.delete(token);
      if (parts[0] === "cancel") return settings(key);
      await cli("set", key, item.mode);
      return settings(key, "✅ Розклад збережено.");
    }
    throw new Error("Invalid callback");
  }

  api.registerCommand({
    name: "digests", description: "Керування розкладом двох розсилок.", acceptsArgs: false,
    requireAuth: true, channels: ["telegram"],
    handler: async (ctx) => {
      if (ctx?.channel !== "telegram" || !ctx.isAuthorizedSender || ctx.to !== "telegram:" + chat)
        return { text: "Керування доступне лише у призначеному топіку розсилки." };
      const key = topicKey(chat, ctx.messageThreadId);
      if (!key) return { text: "Керування доступне лише у призначеному топіку розсилки." };
      try {
        return { text: "Розсилка", presentation: await settings(key) };
      } catch {
        return { text: "Розсилки: не вдалося перевірити стан. Спробуйте пізніше." };
      }
    },
  });
  api.registerInteractiveHandler({
    channel: "telegram", namespace: "digests",
    handler: async (ctx) => {
      if (!ctx?.auth?.isAuthorizedSender) {
        await ctx.respond.reply({ text: "Доступ заборонено." });
        return { handled: true };
      }
      const key = topicKey(ctx?.callback?.chatId, ctx?.threadId);
      if (!key) {
        await ctx.respond.reply({ text: "Керування доступне лише у призначеному топіку розсилки." });
        return { handled: true };
      }
      try {
        const view = await route(ctx.callback.payload, key);
        const body = view.blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n\n");
        const buttons = view.blocks.filter((b) => b.type === "buttons").map((b) =>
          b.buttons.map((item) => ({
            text: item.label, callback_data: item.value, ...(item.style ? { style: item.style } : {}),
          })));
        await ctx.respond.editMessage({ text: view.title + "\n\n" + body, buttons });
      } catch (error) {
        if (!String(error).includes("message is not modified"))
          await ctx.respond.reply({ text: "Не вдалося виконати дію. Перевірте актуальний стан через /digests перед повтором." });
      }
      return { handled: true };
    },
  });

  let timer;
  let busy = false;
  async function tick(ctx) {
    // The Python controller makes the authoritative calendar and deduplication checks.
    if (busy || !["07:00", "07:01", "09:00", "09:01"].includes(clock.format(now()))) return;
    busy = true;
    try {
      const result = await cli("tick");
      for (const { key, result: outcome } of result.dispatches) {
        const line = "Digest schedule: " + key + " " + outcome;
        if (outcome === "queued" || outcome === "already-running-or-ran-today") ctx.logger.info(line);
        else ctx.logger.warn(line);
      }
    } catch {
      ctx.logger.warn("Digest schedule tick failed; no blind dispatch retry.");
    } finally {
      busy = false;
    }
  }
  api.registerService({
    id: "digest-schedule",
    start(ctx) {
      if (timer) return;
      timer = setInterval(() => { void tick(ctx); }, 15000);
      timer.unref?.();
      void tick(ctx);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      confirmations.clear();
    },
  });
}
