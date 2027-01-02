const { Module } = require("../main");
const config = require("../config");
const { setVar } = require("./manage");

const DEFAULT_BIO_TEMPLATE =
  "⚡ {bot} | 🕐 {time} | 📅 {date} | ⏱️ {uptime}";
const DEFAULT_INTERVAL_MIN = 5;
const MIN_INTERVAL_MIN = 1;
const MAX_INTERVAL_MIN = 1440;
const MAX_BIO_LENGTH = 139;
const TIME_ZONE = "Asia/Kolkata";
const RATE_LIMIT_BACKOFF_MS = 10 * 60 * 1000;

const state =
  global.__oggyAutoBioState ||
  (global.__oggyAutoBioState = {
    timer: null,
    client: null,
    updating: false,
    lastBio: "",
    lastUpdatedAt: null,
    lastError: null,
    cooldownUntil: 0,
    startedAt: Date.now(),
  });

function isAutoBioEnabled() {
  const val = config.AUTO_BIO;
  if (val === true) return true;
  const s = String(val ?? "").trim().toLowerCase();
  return s === "true" || s === "on" || s === "1";
}

function getBioTemplate() {
  const raw = String(config.AUTO_BIO_TEXT ?? "").trim();
  return raw || DEFAULT_BIO_TEMPLATE;
}

function getIntervalMinutes() {
  const parsed = parseInt(String(config.AUTO_BIO_INTERVAL ?? ""), 10);
  if (Number.isNaN(parsed)) return DEFAULT_INTERVAL_MIN;
  return Math.min(MAX_INTERVAL_MIN, Math.max(MIN_INTERVAL_MIN, parsed));
}

function formatUptime(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function formatTimestamp(date) {
  if (!date) return "Never";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).format(date);
}

function buildBioText(template = getBioTemplate()) {
  const now = new Date();
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(now);
  const time24 = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(now);
  const date = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(now);
  const day = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    weekday: "long",
  }).format(now);
  const uptime = formatUptime(process.uptime());
  const bot = String(config.BOT_NAME || "OGGY-MD").trim();

  const rendered = String(template)
    .replace(/\{time24\}/gi, time24)
    .replace(/\{time\}/gi, time)
    .replace(/\{date\}/gi, date)
    .replace(/\{day\}/gi, day)
    .replace(/\{uptime\}/gi, uptime)
    .replace(/\{bot\}/gi, bot)
    .trim();

  return Array.from(rendered).slice(0, MAX_BIO_LENGTH).join("");
}

function extractClient(obj) {
  if (!obj) return null;
  if (typeof obj.updateProfileStatus === "function") return obj;
  if (obj.client && typeof obj.client.updateProfileStatus === "function") {
    return obj.client;
  }
  if (obj.sock && typeof obj.sock.updateProfileStatus === "function") {
    return obj.sock;
  }
  return null;
}

function isRateLimitError(err) {
  const status = err?.output?.statusCode || err?.data || err?.status;
  const msg = String(err?.message || "").toLowerCase();
  return (
    status === 429 ||
    msg.includes("rate-overlimit") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests")
  );
}

async function applyBioUpdate(force = false) {
  if (!state.client || typeof state.client.updateProfileStatus !== "function") {
    return { ok: false, reason: "no_client" };
  }
  if (state.updating) {
    return { ok: false, reason: "busy" };
  }
  if (!force && Date.now() < state.cooldownUntil) {
    return { ok: false, reason: "cooldown" };
  }

  const nextBio = buildBioText();
  if (!nextBio) {
    return { ok: false, reason: "empty" };
  }
  if (!force && nextBio === state.lastBio) {
    return { ok: true, skipped: true, bio: nextBio };
  }

  state.updating = true;
  try {
    await state.client.updateProfileStatus(nextBio);
    state.lastBio = nextBio;
    state.lastUpdatedAt = new Date();
    state.lastError = null;
    if (force) state.cooldownUntil = 0;
    return { ok: true, skipped: false, bio: nextBio };
  } catch (err) {
    const errMsg = err?.message || String(err);
    state.lastError = errMsg;
    if (isRateLimitError(err)) {
      state.cooldownUntil = Date.now() + RATE_LIMIT_BACKOFF_MS;
      console.warn(
        `[AUTOBIO] Rate limit hit, pausing updates for 10m: ${errMsg}`
      );
    } else {
      console.error(`[AUTOBIO] Failed to update bio: ${errMsg}`);
    }
    return { ok: false, reason: "error", error: errMsg };
  } finally {
    state.updating = false;
  }
}

function stopTimer() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

function startTimer(client = null, updateNow = false) {
  if (client) state.client = client;
  stopTimer();
  if (!isAutoBioEnabled() || !state.client) return;

  const intervalMs = getIntervalMinutes() * 60 * 1000;
  state.timer = setInterval(() => {
    if (!isAutoBioEnabled()) {
      stopTimer();
      return;
    }
    applyBioUpdate(false).catch(() => {});
  }, intervalMs);

  if (typeof state.timer.unref === "function") {
    state.timer.unref();
  }

  if (updateNow) {
    applyBioUpdate(true).catch(() => {});
  }
}

function attachClient(obj) {
  const client = extractClient(obj);
  if (!client) return;
  const changed = state.client !== client;
  state.client = client;
  if (isAutoBioEnabled() && (changed || !state.timer)) {
    startTimer(client, !state.lastUpdatedAt);
  }
}

function buildStatusText() {
  const enabled = isAutoBioEnabled();
  const interval = getIntervalMinutes();
  const template = getBioTemplate();
  const preview = buildBioText(template);
  const lastUpdate = formatTimestamp(state.lastUpdatedAt);
  const cooling =
    Date.now() < state.cooldownUntil
      ? `\n⏳ *Cooldown:* ${Math.ceil(
          (state.cooldownUntil - Date.now()) / 60000
        )}m remaining`
      : "";
  const errLine = state.lastError ? `\n⚠️ *Last Error:* ${state.lastError}` : "";

  return (
    `*OGGY-MD AUTO BIO*\n\n` +
    `• *Status:* ${enabled ? "ON ✅" : "OFF ❌"}\n` +
    `• *Interval:* Every ${interval} min\n` +
    `• *Last Updated:* ${lastUpdate}${cooling}${errLine}\n\n` +
    `*Template:*\n\`${template}\`\n\n` +
    `*Preview:*\n${preview}\n\n` +
    `*Commands:*\n` +
    `• \`autobio on\` — Turn ON\n` +
    `• \`autobio off\` — Turn OFF\n` +
    `• \`autobio set <text>\` — Custom bio\n` +
    `• \`autobio interval <1-1440>\` — Minutes\n` +
    `• \`autobio now\` — Update right now\n` +
    `• \`autobio reset\` — Default bio & interval\n\n` +
    `*Placeholders:*\n` +
    `\`{time}\` \`{time24}\` \`{date}\` \`{day}\` \`{uptime}\` \`{bot}\``
  );
}

Module(
  {
    on: "start",
    fromMe: false,
    excludeFromCommands: true,
  },
  async (clientOrMsg) => {
    try {
      attachClient(clientOrMsg);
    } catch (err) {
      console.error("[AUTOBIO] Start hook error:", err?.message || err);
    }
  }
);

Module(
  {
    on: "message",
    fromMe: false,
    excludeFromCommands: true,
  },
  async (message) => {
    try {
      const client = extractClient(message);
      if (client && (client !== state.client || (isAutoBioEnabled() && !state.timer))) {
        attachClient(client);
      }
    } catch (err) {
      console.error("[AUTOBIO] Message hook error:", err?.message || err);
    }
  }
);

Module(
  {
    pattern: "[Aa][Uu][Tt][Oo][Bb][Ii][Oo](?:\\s+([\\s\\S]*))?$",
    fromMe: true,
    use: "owner",
    desc: "Automatically update WhatsApp About/Bio status",
    usage: "autobio on | off | set <text> | interval <min> | now | reset",
  },
  async (message, match) => {
    const client = extractClient(message);
    if (client) state.client = client;

    const rawInput = (match[1] || "").trim();
    if (!rawInput) {
      return await message.sendReply(buildStatusText());
    }

    const firstSpace = rawInput.search(/\s/);
    const sub = (
      firstSpace === -1 ? rawInput : rawInput.slice(0, firstSpace)
    ).toLowerCase();
    const rest = firstSpace === -1 ? "" : rawInput.slice(firstSpace).trim();

    if (sub === "on" || sub === "enable") {
      await setVar("AUTO_BIO", "true", false);
      if (!config.AUTO_BIO_TEXT) {
        await setVar("AUTO_BIO_TEXT", DEFAULT_BIO_TEMPLATE, false);
      }
      if (!config.AUTO_BIO_INTERVAL) {
        await setVar("AUTO_BIO_INTERVAL", String(DEFAULT_INTERVAL_MIN), false);
      }
      startTimer(client, false);
      const res = await applyBioUpdate(true);
      const interval = getIntervalMinutes();
      if (res.ok) {
        return await message.sendReply(
          `_Auto Bio turned ON ✅_\n\n*Interval:* Every ${interval} min\n*Bio:* ${res.bio}`
        );
      }
      return await message.sendReply(
        `_Auto Bio turned ON ✅_\n\n*Interval:* Every ${interval} min\n_Note: Immediate update failed (${res.error || res.reason}). Will retry on schedule._`
      );
    }

    if (sub === "off" || sub === "disable") {
      await setVar("AUTO_BIO", "false", false);
      stopTimer();
      return await message.sendReply("_Auto Bio turned OFF ❌_");
    }

    if (sub === "set") {
      if (!rest) {
        return await message.sendReply(
          "_Please provide bio text._\n\n*Example:*\n`autobio set ⚡ OGGY-MD | {time} | {date}`\n\n*Placeholders:* `{time}` `{time24}` `{date}` `{day}` `{uptime}` `{bot}`"
        );
      }
      await setVar("AUTO_BIO_TEXT", rest, false);
      const preview = buildBioText(rest);
      const wasLong = Array.from(rest).length > MAX_BIO_LENGTH;
      let extra = "";
      if (isAutoBioEnabled()) {
        const res = await applyBioUpdate(true);
        extra = res.ok
          ? "\n_Bio updated now!_"
          : `\n_Saved, but immediate update failed (${res.error || res.reason})._`;
      } else {
        extra = "\n_Use `autobio on` to start updating automatically._";
      }
      const warn = wasLong
        ? `\n_Note: WhatsApp caps bio length at ${MAX_BIO_LENGTH} characters._`
        : "";
      return await message.sendReply(
        `_Auto Bio template saved ✅_\n\n*Preview:*\n${preview}${warn}${extra}`
      );
    }

    if (sub === "interval" || sub === "time") {
      const minutes = parseInt(rest, 10);
      if (
        !/^\d+$/.test(rest) ||
        Number.isNaN(minutes) ||
        minutes < MIN_INTERVAL_MIN ||
        minutes > MAX_INTERVAL_MIN
      ) {
        return await message.sendReply(
          `_Please enter a valid interval in minutes (${MIN_INTERVAL_MIN}–${MAX_INTERVAL_MIN})._\n\n*Example:* \`autobio interval 5\``
        );
      }
      await setVar("AUTO_BIO_INTERVAL", String(minutes), false);
      if (isAutoBioEnabled()) {
        startTimer(client, false);
      }
      const tip =
        minutes === 1
          ? "\n_Tip: If WhatsApp rate-limits 1 min updates, switch to 5 min._"
          : "";
      return await message.sendReply(
        `_Auto Bio interval set to every *${minutes} min* ✅_${tip}`
      );
    }

    if (sub === "now" || sub === "update") {
      const res = await applyBioUpdate(true);
      if (res.ok) {
        return await message.sendReply(
          `_Bio updated ✅_\n\n${res.bio}`
        );
      }
      return await message.sendReply(
        `_Failed to update bio (${res.error || res.reason})._`
      );
    }

    if (sub === "reset") {
      await setVar("AUTO_BIO_TEXT", DEFAULT_BIO_TEMPLATE, false);
      await setVar("AUTO_BIO_INTERVAL", String(DEFAULT_INTERVAL_MIN), false);
      if (isAutoBioEnabled()) {
        startTimer(client, true);
      }
      return await message.sendReply(
        `_Auto Bio reset to default ✅_\n\n*Interval:* Every ${DEFAULT_INTERVAL_MIN} min\n*Preview:*\n${buildBioText(DEFAULT_BIO_TEMPLATE)}`
      );
    }

    return await message.sendReply(buildStatusText());
  }
);
