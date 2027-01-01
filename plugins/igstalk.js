const { Module } = require("../main");
const botConfig = require("../config");
const axios = require("axios");

const isFromMe = botConfig.MODE === "public" ? false : true;
const IG_MEDIA_PATH_RE = /\/(?:p|reel|tv|stories|s|audio|highlights)\//i;
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function formatCount(value) {
  if (value === null || value === undefined || value === "") return "0";
  if (typeof value === "number" && Number.isFinite(value)) {
    return value.toLocaleString();
  }
  const str = String(value).trim();
  const numeric = Number(str.replace(/,/g, ""));
  if (str !== "" && Number.isFinite(numeric)) {
    return numeric.toLocaleString();
  }
  return str;
}

function normalizeProfile(raw, fallbackUsername) {
  if (!raw || typeof raw !== "object") return null;
  const u = raw.data?.user || raw.data || raw.result || raw.user || raw;
  const uname = u.username || u.handle || fallbackUsername;
  const followers =
    u.edge_followed_by?.count ??
    u.followers ??
    u.follower_count ??
    u.followers_count;
  const following =
    u.edge_follow?.count ??
    u.following ??
    u.following_count;
  const posts =
    u.edge_owner_to_timeline_media?.count ??
    u.posts ??
    u.post ??
    u.media_count ??
    u.posts_count;

  if (!uname || (followers === undefined && following === undefined && posts === undefined)) {
    return null;
  }

  return {
    name: u.full_name || u.fullName || u.fullname || u.displayName || u.name || uname,
    username: uname,
    bio: (u.biography || u.bio || "No Bio").trim() || "No Bio",
    followers: followers ?? 0,
    following: following ?? 0,
    posts: posts ?? 0,
    isPrivate: Boolean(u.is_private ?? u.private) ? "🔒 പ്രൈവറ്റ്" : "🌐 പബ്ലിക്",
    isVerified: Boolean(u.is_verified ?? u.verified) ? "✅ ഉണ്ട് (Blue Tick)" : "❌ ഇല്ല",
    photo:
      u.profile_pic_url_hd ||
      u.profile_pic_url ||
      u.profilePicUrl ||
      u.profilePic ||
      u.photo_profile ||
      u.avatarUrl ||
      u.avatar ||
      u.photo ||
      null,
  };
}

// Return { status: "ok", data } | { status: "not_found" } | { status: "error", reason }
async function fetchInstagramProfile(username) {
  let sawNetworkOrBlock = false;
  let sawNotFound = false;

  // 1. Optional custom API endpoint via env: IGSTALK_API_URL (supports {username} placeholder)
  const customApi = (process.env.IGSTALK_API_URL || "").trim();
  if (customApi) {
    try {
      const apiUrl = customApi.includes("{username}")
        ? customApi.replace(/\{username\}/g, encodeURIComponent(username))
        : `${customApi}${customApi.includes("?") ? "&" : "?"}username=${encodeURIComponent(username)}`;
      const headers = { "User-Agent": DEFAULT_UA };
      if (process.env.IGSTALK_API_KEY) {
        headers["x-api-key"] = process.env.IGSTALK_API_KEY;
        headers["Authorization"] = `Bearer ${process.env.IGSTALK_API_KEY}`;
      }
      const res = await axios.get(apiUrl, { timeout: 12000, headers });
      const profile = normalizeProfile(res.data, username);
      if (profile) return { status: "ok", data: profile };
      sawNetworkOrBlock = true;
    } catch (e) {
      if (e.response?.status === 404) sawNotFound = true;
      else sawNetworkOrBlock = true;
    }
  }

  // 2. Direct Instagram web profile endpoint (works on non-blocked IPs or with IG_SESSION_ID env)
  try {
    const headers = {
      "User-Agent": DEFAULT_UA,
      "x-ig-app-id": "936619743392459",
      Accept: "application/json, text/plain, */*",
      Referer: `https://www.instagram.com/${encodeURIComponent(username)}/`,
    };
    const sessionId = (process.env.IG_SESSION_ID || "").trim();
    if (sessionId) {
      headers.Cookie = `sessionid=${sessionId};`;
    }
    const res = await axios.get(
      `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
      { timeout: 10000, headers }
    );
    const contentType = String(res.headers?.["content-type"] || "");
    if (contentType.includes("json") && res.data?.data?.user) {
      const profile = normalizeProfile(res.data, username);
      if (profile) return { status: "ok", data: profile };
    } else if (contentType.includes("json") && res.data?.data && res.data.data.user === null) {
      sawNotFound = true;
    } else {
      sawNetworkOrBlock = true;
    }
  } catch (e) {
    if (e.response?.status === 404) sawNotFound = true;
    else sawNetworkOrBlock = true;
  }

  if (sawNotFound && !sawNetworkOrBlock) {
    return { status: "not_found" };
  }
  return { status: "error", reason: "api_unavailable" };
}

async function deleteWaitMessage(message, waitMsg) {
  try {
    if (waitMsg && waitMsg.key) {
      await message.client.sendMessage(message.jid, { delete: waitMsg.key });
    }
  } catch (e) {}
}

// കമാൻഡ്: .ig അല്ലെങ്കിൽ .igstalk (case-insensitive)
Module(
  {
    pattern: "(?:[iI][gG]|[iI][gG][sS][tT][aA][lL][kK])(?:\\s+(.*))?$",
    fromMe: isFromMe,
    desc: "Fetches Instagram Profile Details and DP",
    usage: ".ig <username>",
    use: "search",
  },
  async (message, match) => {
    const raw = match[1] ? match[1].trim() : "";

    // പോസ്റ്റ്/റീൽ/സ്റ്റോറി ലിങ്ക് ആണെങ്കിൽ ശരിയായ ഡൗൺലോഡ് കമാൻഡ് നിർദ്ദേശിക്കുക
    if (IG_MEDIA_PATH_RE.test(raw)) {
      return await message.sendReply(
        "ℹ️ പോസ്റ്റ് / റീൽ / സ്റ്റോറി ഡൗൺലോഡ് ചെയ്യാൻ `.reel <link>` അല്ലെങ്കിൽ `.insta <link>` ഉപയോഗിക്കുക!"
      );
    }

    // ലിങ്ക് ആയോ @ ചേർത്തോ അയച്ചാൽ യൂസർനെയിം മാത്രം ഫിൽട്ടർ ചെയ്യുന്നു
    const username = raw
      .replace(/^https?:\/\/(www\.)?instagram\.com\//i, "")
      .replace(/^@+/, "")
      .replace(/[/?#].*$/, "")
      .trim();

    if (!username) {
      return await message.sendReply(
        `╭━━━〔 📸 *INSTAGRAM PROFILE* 〕━━━╮\n` +
        `┃ ⚠️ ഒരു യൂസർനെയിം നൽകുക!\n` +
        `┃\n` +
        `┃ 💡 *ഉദാഹരണം:*\n` +
        `┃ • \`.ig cristiano\`\n` +
        `┃ • \`.igstalk messi\`\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━╯`
      );
    }

    if (!/^[a-zA-Z0-9._]{1,30}$/.test(username)) {
      return await message.sendReply(
        `_❌ '${username}' എന്നത് ശരിയായ Instagram യൂസർനെയിം അല്ല!_`
      );
    }

    const waitMsg = await message.sendReply("_⏳ വിവരങ്ങൾ ശേഖരിക്കുന്നു..._");

    try {
      const result = await fetchInstagramProfile(username);

      if (result.status === "not_found") {
        await deleteWaitMessage(message, waitMsg);
        return await message.sendReply(
          `_❌ @${username} എന്ന പ്രൊഫൈൽ കണ്ടെത്താൻ കഴിഞ്ഞില്ല! യൂസർനെയിം ശരിയാണോ എന്ന് പരിശോധിക്കുക._`
        );
      }

      if (result.status !== "ok" || !result.data) {
        await deleteWaitMessage(message, waitMsg);
        return await message.sendReply(
          `⚠️ _ഇൻസ്റ്റാഗ്രാം API ഇപ്പോൾ ലഭ്യമല്ല / ബ്ലോക്ക് ചെയ്തിരിക്കുകയാണ്._\n\n` +
          `🔧 *പരിഹാരം:* Host environment-ൽ \`IGSTALK_API_URL\` (ഒപ്പം ആവശ്യമെങ്കിൽ \`IGSTALK_API_KEY\`) അല്ലെങ്കിൽ \`IG_SESSION_ID\` സെറ്റ് ചെയ്യുക.`
        );
      }

      const data = result.data;
      const captionText =
        `╭━━━〔 📸 *INSTAGRAM PROFILE* 〕━━━╮\n` +
        `┃\n` +
        `┃ 👤 *പേര്:* ${data.name}\n` +
        `┃ 🆔 *യൂസർനെയിം:* @${data.username}\n` +
        `┃ 👥 *ഫോളോവേഴ്സ്:* ${formatCount(data.followers)}\n` +
        `┃ 🫂 *ഫോളോവിംഗ്:* ${formatCount(data.following)}\n` +
        `┃ 📸 *പോസ്റ്റുകൾ:* ${formatCount(data.posts)}\n` +
        `┃ 🛡️ *അക്കൗണ്ട്:* ${data.isPrivate}\n` +
        `┃ 🌟 *ബ്ലൂ ടിക്ക്:* ${data.isVerified}\n` +
        `┃\n` +
        `┃ 📝 *ബയോ:*\n` +
        `┃ ${data.bio}\n` +
        `┃\n` +
        `┃ 🔗 *ലിങ്ക്:* https://instagram.com/${data.username}\n` +
        `╰━━━━━━━━━━━━━━━━━━━━━╯`;

      let sentPhoto = false;
      if (data.photo) {
        try {
          const imgRes = await axios.get(data.photo, {
            responseType: "arraybuffer",
            timeout: 10000,
            headers: { "User-Agent": DEFAULT_UA },
          });
          await message.client.sendMessage(
            message.jid,
            {
              image: Buffer.from(imgRes.data),
              caption: captionText,
            },
            { quoted: message.data }
          );
          sentPhoto = true;
        } catch (imgErr) {
          sentPhoto = false;
        }
      }

      if (!sentPhoto) {
        await message.sendReply(captionText);
      }

      await deleteWaitMessage(message, waitMsg);
    } catch (err) {
      await deleteWaitMessage(message, waitMsg);
      await message.sendReply(
        "_⚠️ പ്രൊഫൈൽ എടുക്കുന്നതിൽ തടസ്സം നേരിട്ടു! അല്പം കഴിഞ്ഞ് വീണ്ടും ശ്രമിക്കുക._"
      );
    }
  }
);
