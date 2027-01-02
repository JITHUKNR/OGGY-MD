const { Module } = require("../main");
const botConfig = require("../config");
const axios = require("axios");
const fs = require("fs");
const ffmpeg = require("fluent-ffmpeg");
const { execFile } = require("child_process");
const { getTempPath } = require("../core/helpers");
const { downloadAudio, convertM4aToMp3, searchYoutube } = require("./utils/yt");

const isFromMe = botConfig.MODE === "public" ? false : true;

const YT_REGEX = /(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube(?:-nocookie)?\.com\/(?:watch\?v=|shorts\/|live\/|embed\/)|youtu\.be\/)[\w-]+(?:\S+)?/i;
const OTHER_PLATFORM_REGEX = /(?:https?:\/\/)?(?:www\.|m\.)?(?:instagram\.com|instagr\.am|facebook\.com|fb\.watch|fb\.com|tiktok\.com|twitter\.com|x\.com|snapchat\.com|spotify\.com|pinterest\.com|pin\.it|threads\.net|mediafire\.com|mega\.nz|sfile\.mobi)/i;

const SKIP_VARIANT_REGEX = /\b(karaoke|instrumental|8d audio|sped up|slowed|reverb|cover|tribute|lo-?fi|ringtone)\b/i;

const decodeEntities = (str) =>
  String(str || "")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

const sanitizeFileName = (name) =>
  String(name || "audio")
    .replace(/[\\/:*?"<>|]+/g, "")
    .trim()
    .slice(0, 80) || "audio";

const extractUrl = (text) => {
  if (!text) return null;
  const match = text.match(YT_REGEX);
  return match ? match[0] : null;
};

const normalizeShortUrl = (url) => {
  if (!url) return url;
  if (url.includes("youtube.com/shorts/")) {
    const shortId = url.match(/youtube\.com\/shorts\/([A-Za-z0-9_-]+)/)?.[1];
    if (shortId) return `https://www.youtube.com/watch?v=${shortId}`;
  }
  return url;
};

const getReplyText = (message) => {
  if (!message.reply_message) return "";
  return (
    message.reply_message.text ||
    message.reply_message.message ||
    message.reply_message.caption ||
    message.reply_message?.data?.message?.conversation ||
    message.reply_message?.data?.message?.extendedTextMessage?.text ||
    ""
  );
};

const safeDeleteFile = (filePath) => {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (e) {}
};

const safeDeleteMsg = async (message, waitMsg) => {
  try {
    if (waitMsg && waitMsg.key) {
      await message.client.sendMessage(message.jid, { delete: waitMsg.key });
    }
  } catch (e) {}
};

const runExecFile = (bin, args, timeoutMs = 45000) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });

const convertToMp3File = (inputPath) =>
  new Promise((resolve, reject) => {
    const outPath = getTempPath(`play_${Date.now()}_${Math.floor(Math.random() * 1000)}.mp3`);
    ffmpeg(inputPath)
      .noVideo()
      .outputOptions([
        "-y",
        "-acodec", "libmp3lame",
        "-b:a", "128k",
        "-ar", "44100",
        "-ac", "2",
      ])
      .format("mp3")
      .save(outPath)
      .on("end", () => resolve(outPath))
      .on("error", reject);
  });

const sendPlayableAudio = async ({ message, inputPath, buffer, mimetype, title, author, engineName, tempFiles }) => {
  let finalPath = inputPath || null;
  let finalMime = mimetype || "audio/mpeg";
  let sourcePath = inputPath || null;

  if (!sourcePath && buffer) {
    sourcePath = getTempPath(`play_src_${Date.now()}_${Math.floor(Math.random() * 1000)}.m4a`);
    fs.writeFileSync(sourcePath, buffer);
    tempFiles.push(sourcePath);
  }

  if (sourcePath && !sourcePath.toLowerCase().endsWith(".mp3")) {
    try {
      const mp3Path = await convertToMp3File(sourcePath);
      tempFiles.push(mp3Path);
      finalPath = mp3Path;
      finalMime = "audio/mpeg";
    } catch (convErr) {
      console.error(`[Play MP3 Convert:${engineName}]`, convErr?.message || convErr);
      finalPath = sourcePath;
    }
  } else if (sourcePath) {
    finalPath = sourcePath;
    finalMime = "audio/mpeg";
  }

  const audioBuf = finalPath ? fs.readFileSync(finalPath) : buffer;
  const infoText = `🎧 *${title || "Song"}*${author ? `\n👤 _${author}_` : ""}`;
  await message.client.sendMessage(
    message.jid,
    { text: infoText },
    { quoted: message.data }
  ).catch(() => {});

  const sentMsg = await message.client.sendMessage(
    message.jid,
    {
      audio: audioBuf,
      mimetype: finalMime,
      ptt: false,
    },
    { quoted: message.data }
  );

  console.log(
    `[Play] Sent via ${engineName}: ${title} | mime=${finalMime} | size=${Math.round(audioBuf.length / 1024)}KB | msgId=${sentMsg?.key?.id || "none"}`
  );
  return sentMsg;
};

// --- Engine 1: JioSaavn (saavn.sumit.co) - fast direct CDN, zero YouTube bot blocks ---
const searchAndFetchSaavn = async (query) => {
  const apiUrl = `https://saavn.sumit.co/api/search/songs?query=${encodeURIComponent(query)}&limit=6`;
  const res = await axios.get(apiUrl, {
    timeout: 12000,
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  const results = res.data?.data?.results;
  if (!res.data?.success || !Array.isArray(results) || results.length === 0) {
    return null;
  }

  const userAskedVariant = SKIP_VARIANT_REGEX.test(query);
  const pick =
    (!userAskedVariant &&
      results.find((s) => {
        const title = decodeEntities(s.name);
        const lang = String(s.language || "").toLowerCase();
        return !SKIP_VARIANT_REGEX.test(title) && lang !== "instrumental";
      })) ||
    null;

  if (!pick) return null;

  const dls = Array.isArray(pick.downloadUrl) ? pick.downloadUrl : [];
  const chosen =
    dls.find((d) => String(d.quality || "").includes("160")) ||
    dls[dls.length - 1];
  if (!chosen?.url) return null;

  const audioRes = await axios.get(chosen.url, {
    responseType: "arraybuffer",
    timeout: 25000,
    maxContentLength: 25 * 1024 * 1024,
    headers: { "User-Agent": "Mozilla/5.0" },
  });

  const title = decodeEntities(pick.name) || "Song";
  const artists = (pick.artists?.primary || [])
    .map((a) => decodeEntities(a.name))
    .filter(Boolean)
    .join(", ");
  const imgs = Array.isArray(pick.image) ? pick.image : [];
  const thumbnail = imgs[imgs.length - 1]?.url || "";

  return {
    buffer: Buffer.from(audioRes.data),
    mimetype: "audio/mp4",
    ext: "m4a",
    title,
    author: artists || "🎧 OGGY-MD MUSIC ENGINE",
    thumbnail,
  };
};

// --- Song Search List Cache (10 min TTL) ---
const SONG_LIST_TTL_MS = 10 * 60 * 1000;
const SONG_LIST_NO_REPLY_TTL_MS = 90 * 1000;
const songListByMsgId = new Map();
const latestSongListByChat = new Map();

const pruneSongCache = () => {
  const now = Date.now();
  for (const [k, v] of songListByMsgId.entries()) {
    if (now - v.createdAt > SONG_LIST_TTL_MS) songListByMsgId.delete(k);
  }
  for (const [k, v] of latestSongListByChat.entries()) {
    if (now - v.createdAt > SONG_LIST_NO_REPLY_TTL_MS) latestSongListByChat.delete(k);
  }
};

const formatDuration = (sec) => {
  const n = Math.floor(Number(sec) || 0);
  if (!n || n <= 0) return "";
  const m = Math.floor(n / 60);
  const s = n % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
};

const searchSaavnList = async (query, maxItems = 6) => {
  const apiUrl = `https://saavn.sumit.co/api/search/songs?query=${encodeURIComponent(query)}&limit=10`;
  const res = await axios.get(apiUrl, {
    timeout: 12000,
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  const results = res.data?.data?.results;
  if (!res.data?.success || !Array.isArray(results)) return [];

  const userAskedVariant = SKIP_VARIANT_REGEX.test(query);
  const seen = new Set();
  const mapped = [];
  for (const s of results) {
    const title = decodeEntities(s.name).trim();
    const artists = (s.artists?.primary || [])
      .map((a) => decodeEntities(a.name).trim())
      .filter(Boolean)
      .join(", ");
    const dls = Array.isArray(s.downloadUrl) ? s.downloadUrl : [];
    const chosen =
      dls.find((d) => String(d.quality || "").includes("160")) ||
      dls[dls.length - 1];
    if (!title || !chosen?.url) continue;
    const dedup = `${title.toLowerCase()}|${artists.toLowerCase()}|${s.duration || 0}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    const lang = String(s.language || "").toLowerCase();
    const isVariant = SKIP_VARIANT_REGEX.test(title) || lang === "instrumental";
    mapped.push({
      source: "saavn",
      title,
      author: artists,
      duration: formatDuration(s.duration),
      url: chosen.url,
      isVariant,
    });
  }

  if (!userAskedVariant) {
    const clean = mapped.filter((x) => !x.isVariant);
    const rest = mapped.filter((x) => x.isVariant);
    return [...clean, ...rest].slice(0, maxItems);
  }
  return mapped.slice(0, maxItems);
};

const searchYtList = async (query, maxItems = 5) => {
  try {
    const results = await searchYoutube(query, maxItems);
    if (Array.isArray(results) && results.length > 0) {
      return results.slice(0, maxItems).map((v) => ({
        source: "yt",
        title: String(v.title || "YouTube Audio").trim(),
        author: String(v.channel?.name || v.author?.name || "").trim(),
        duration: v.durationFormatted || formatDuration(v.duration),
        url: v.url,
      }));
    }
  } catch (e) {
    console.error("[SongList searchYoutube]", e?.message || e);
  }

  try {
    const { stdout } = await runExecFile(
      "yt-dlp",
      [
        "--flat-playlist",
        "--no-warnings",
        "--print",
        "%(title)s\t%(uploader)s\t%(duration)s\t%(url)s",
        `ytsearch${maxItems}:${query}`,
      ],
      20000
    );
    return stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [title, author, dur, url] = line.split("\t");
        const fullUrl =
          url && /^https?:\/\//.test(url)
            ? url
            : url
              ? `https://www.youtube.com/watch?v=${url}`
              : "";
        return {
          source: "yt",
          title: (title || "YouTube Audio").trim(),
          author: (author || "").trim(),
          duration: formatDuration(dur),
          url: fullUrl,
        };
      })
      .filter((x) => x.url)
      .slice(0, maxItems);
  } catch (e) {
    console.error("[SongList yt-dlp]", e?.message || e);
    return [];
  }
};

const downloadSongItem = async ({ message, item, tempFiles }) => {
  if (item.source === "saavn") {
    const audioRes = await axios.get(item.url, {
      responseType: "arraybuffer",
      timeout: 25000,
      maxContentLength: 25 * 1024 * 1024,
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    await sendPlayableAudio({
      message,
      buffer: Buffer.from(audioRes.data),
      mimetype: "audio/mp4",
      title: item.title,
      author: item.author,
      engineName: "JioSaavn-List",
      tempFiles,
    });
    return;
  }

  // YouTube item
  let sent = false;
  try {
    const result = await downloadAudio(item.url);
    if (result?.path) tempFiles.push(result.path);
    await sendPlayableAudio({
      message,
      inputPath: result.path,
      mimetype: "audio/mp4",
      title: result.title || item.title,
      author: result?.info?.channel?.name || item.author,
      engineName: "utils/yt.js-List",
      tempFiles,
    });
    sent = true;
  } catch (ytErr) {
    console.error("[SongList utils/yt.js]", ytErr?.message || ytErr);
  }

  if (!sent) {
    const ytdlp = await downloadWithYtDlpAudio(item.url);
    tempFiles.push(ytdlp.filePath);
    await sendPlayableAudio({
      message,
      inputPath: ytdlp.filePath,
      mimetype: ytdlp.mimetype,
      title: ytdlp.title || item.title,
      author: ytdlp.author || item.author,
      engineName: "yt-dlp-List",
      tempFiles,
    });
  }
};

// --- Engine 3: yt-dlp (safe execFile, no shell interpolation) ---
const writeTempCookies = () => {
  const raw = process.env.YT_COOKIES;
  if (!raw || !raw.trim()) return null;
  let content = raw.trim();
  if (!content.includes("# Netscape") && !content.includes("\t")) {
    try {
      const decoded = Buffer.from(content, "base64").toString("utf8");
      if (decoded.includes("\t") || decoded.includes("youtube")) {
        content = decoded;
      }
    } catch (_) {}
  }
  const cookiePath = getTempPath(`yt_cookies_${Date.now()}_${Math.floor(Math.random() * 1000)}.txt`);
  fs.writeFileSync(cookiePath, content, { mode: 0o600 });
  return cookiePath;
};

const fetchYouTubeOEmbed = async (url) => {
  try {
    const cleanUrl = url.split("?")[0].includes("youtu.be/")
      ? url.split("?")[0]
      : url;
    const res = await axios.get(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(cleanUrl)}&format=json`,
      { timeout: 8000, headers: { "User-Agent": "Mozilla/5.0" } }
    );
    const rawTitle = String(res.data?.title || "").trim();
    const rawAuthor = String(res.data?.author_name || "")
      .replace(/\s*-\s*Topic$/i, "")
      .replace(/\b(official|music|records|studios|vevo)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!rawTitle) return null;
    return { title: rawTitle, author: rawAuthor };
  } catch (e) {
    return null;
  }
};

const searchAndFetchSaavnStrict = async (title, author) => {
  const queries = [
    author ? `${title} ${author}` : title,
    title,
  ].filter(Boolean);
  const titleNorm = title.toLowerCase().replace(/[^a-z0-9]/g, "");
  const authorTokens = String(author || "")
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 3);

  for (const q of queries) {
    try {
      const apiUrl = `https://saavn.sumit.co/api/search/songs?query=${encodeURIComponent(q)}&limit=8`;
      const res = await axios.get(apiUrl, {
        timeout: 12000,
        headers: { "User-Agent": "Mozilla/5.0" },
      });
      const results = res.data?.data?.results;
      if (!res.data?.success || !Array.isArray(results) || !results.length) continue;

      const match = results.find((s) => {
        const sTitle = decodeEntities(s.name).toLowerCase();
        const sTitleNorm = sTitle.replace(/[^a-z0-9]/g, "");
        const sArtists = (s.artists?.primary || [])
          .map((a) => decodeEntities(a.name).toLowerCase())
          .join(" ");
        const titleOk =
          sTitleNorm.includes(titleNorm) || titleNorm.includes(sTitleNorm);
        if (!titleOk) return false;
        if (authorTokens.length === 0) return true;
        return authorTokens.some((tok) => sArtists.includes(tok));
      });
      if (!match) continue;

      const dls = Array.isArray(match.downloadUrl) ? match.downloadUrl : [];
      const chosen =
        dls.find((d) => String(d.quality || "").includes("160")) ||
        dls[dls.length - 1];
      if (!chosen?.url) continue;

      const audioRes = await axios.get(chosen.url, {
        responseType: "arraybuffer",
        timeout: 25000,
        maxContentLength: 25 * 1024 * 1024,
        headers: { "User-Agent": "Mozilla/5.0" },
      });
      return {
        buffer: Buffer.from(audioRes.data),
        mimetype: "audio/mp4",
        title: decodeEntities(match.name) || title,
        author: (match.artists?.primary || [])
          .map((a) => decodeEntities(a.name))
          .filter(Boolean)
          .join(", "),
      };
    } catch (_) {}
  }
  return null;
};

const downloadFromSoundCloud = async (query, expectedTitle = "") => {
  const outTemplate = getTempPath(`sc_${Date.now()}.%(ext)s`);
  const target = `scsearch1:${query}`;
  const { stdout } = await runExecFile(
    "yt-dlp",
    [
      "--no-playlist",
      "--no-warnings",
      "--max-filesize",
      "25M",
      "-f",
      "bestaudio/best",
      "--print",
      "%(title)s\t%(uploader)s",
      "--print",
      "after_move:filepath",
      "-o",
      outTemplate,
      target,
    ],
    45000
  );
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const filePath = [...lines].reverse().find((l) => fs.existsSync(l));
  if (!filePath) throw new Error("SoundCloud did not produce an audio file");

  const metaLine = lines.find((l) => l.includes("\t")) || "";
  const [scTitle = expectedTitle || query, scAuthor = "SoundCloud"] = metaLine.split("\t");
  if (expectedTitle) {
    const expWords = expectedTitle
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4);
    const got = scTitle.toLowerCase();
    if (expWords.length > 0 && !expWords.some((w) => got.includes(w))) {
      safeDeleteFile(filePath);
      throw new Error(`SoundCloud result mismatch: ${scTitle}`);
    }
  }
  const isMp3 = filePath.toLowerCase().endsWith(".mp3");
  return {
    filePath,
    mimetype: isMp3 ? "audio/mpeg" : "audio/mp4",
    title: scTitle.trim(),
    author: scAuthor.trim(),
  };
};

const downloadWithYtDlpAudio = async (targetOrQuery) => {
  const isUrl = /^https?:\/\//i.test(targetOrQuery);
  const target = isUrl ? targetOrQuery : `ytsearch1:${targetOrQuery}`;
  const outTemplate = getTempPath(`ytdlp_a_${Date.now()}.%(ext)s`);
  const cookiePath = writeTempCookies();

  try {
    const baseArgs = [
      "--no-playlist",
      "--js-runtimes",
      "node",
      "--remote-components",
      "ejs:github",
      ...(cookiePath
        ? ["--cookies", cookiePath]
        : ["--extractor-args", "youtube:player_client=android_vr,web_safari"]),
    ];

    const { stdout } = await runExecFile(
      "yt-dlp",
      [
        ...baseArgs,
        "--max-filesize",
        "25M",
        "-f",
        "bestaudio/best",
        "--print",
        "%(title)s\t%(uploader)s\t%(thumbnail)s",
        "--print",
        "after_move:filepath",
        "-o",
        outTemplate,
        target,
      ],
      70000
    );

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const filePath = [...lines].reverse().find((l) => fs.existsSync(l));
    if (!filePath) throw new Error("yt-dlp did not produce an audio file");

    let title = "YouTube Song";
    let author = "🎧 OGGY-MD MUSIC ENGINE";
    let thumbnail = "";
    const metaLine = lines.find((l) => l !== filePath && l.includes("\t"));
    if (metaLine) {
      const parts = metaLine.split("\t");
      if (parts[0]) title = parts[0].trim();
      if (parts[1]) author = parts[1].trim();
      if (parts[2] && /^https?:\/\//.test(parts[2])) thumbnail = parts[2].trim();
    }

    const isMp3 = filePath.toLowerCase().endsWith(".mp3");
    const isM4a = filePath.toLowerCase().endsWith(".m4a");
    return {
      filePath,
      mimetype: isMp3 ? "audio/mpeg" : isM4a ? "audio/mp4" : "audio/webm",
      ext: isMp3 ? "mp3" : isM4a ? "m4a" : "webm",
      title,
      author,
      thumbnail,
    };
  } finally {
    safeDeleteFile(cookiePath);
  }
};

const downloadWithYtDlpVideo = async (targetOrQuery) => {
  const isUrl = /^https?:\/\//i.test(targetOrQuery);
  const target = isUrl ? targetOrQuery : `ytsearch1:${targetOrQuery}`;
  const outTemplate = getTempPath(`ytdlp_v_${Date.now()}.%(ext)s`);
  const cookiePath = writeTempCookies();

  try {
    const dlArgs = [
      "--no-playlist",
      "--js-runtimes",
      "node",
      "--remote-components",
      "ejs:github",
      ...(cookiePath
        ? ["--cookies", cookiePath]
        : ["--extractor-args", "youtube:player_client=android_vr,web_safari"]),
      "--max-filesize",
      "45M",
      "-f",
      "best[height<=720][ext=mp4]/best[ext=mp4]/best",
      "--print",
      "title",
      "--print",
      "after_move:filepath",
      "-o",
      outTemplate,
      target,
    ];
    const { stdout } = await runExecFile("yt-dlp", dlArgs, 75000);
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const filePath = [...lines].reverse().find((l) => fs.existsSync(l));
    const title = lines.find((l) => l !== filePath) || "YouTube Video";

    if (!filePath) throw new Error("yt-dlp did not produce a video file");
    return { filePath, title };
  } finally {
    safeDeleteFile(cookiePath);
  }
};

// --- UNIVERSAL MENU GENERATOR ---
const sendUniversalMenu = async (message) => {
  return await message.sendReply(
    `╭━━━〔 📥 *OGGY-MD DOWNLOADER* 〕━━━╮\n` +
    `┃ 📌 *Supported Platforms:*\n` +
    `┃ YouTube, Instagram, Facebook, TikTok,\n` +
    `┃ Twitter/X, Snapchat, Spotify, Pinterest.\n` +
    `┃\n` +
    `┃ 💡 *How to use:*\n` +
    `┃ • \`play <song name>\` - For Audio/Music\n` +
    `┃ • \`song <song name>\` - For Audio/Music\n` +
    `┃ • \`video <name/link>\` - For Video\n` +
    `┃ Or reply to any platform's link with:\n` +
    `┃ • \`song\` | \`video\` | \`photo\`\n` +
    `╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯`
  );
};

// --- 1. AUDIO / SONG DOWNLOADER (song, play, mp3, ytmp3, yta, yt) ---
Module(
  {
    pattern: "([Ss][Oo][Nn][Gg]|[Pp][Ll][Aa][Yy]|[Yy][Tt]|[Yy][Tt][Mm][Pp]3|[Mm][Pp]3|[Yy][Tt][Aa])(?:\\s+(.*))?$",
    fromMe: isFromMe,
    desc: "Download high quality Audio / Songs",
    usage: "play <song name or link>",
    use: "download",
  },
  async (message, match) => {
    const cmd = match[1].toLowerCase();
    let query = match[2] ? match[2].trim() : "";
    if (!query) {
      query = getReplyText(message).trim();
    }

    if (OTHER_PLATFORM_REGEX.test(query)) {
      return;
    }

    if (!query) {
      if (["yt", "yta", "ytmp3"].includes(cmd)) {
        return await message.sendReply(
          `🎧 *OGGY-MD MUSIC*\n\n📌 *Usage:*\n• \`play <song name>\`\n• \`yt <link>\``
        );
      }
      return await sendUniversalMenu(message);
    }

    const directUrl = normalizeShortUrl(extractUrl(query));

    // --- Interactive numbered search list for `song <song name>` ---
    if (cmd === "song" && !directUrl) {
      const searchMsg = await message.sendReply(`🔍 *Searching songs for:* _${query}_...`);
      try {
        pruneSongCache();
        let saavnItems = [];
        try {
          saavnItems = await searchSaavnList(query, 6);
        } catch (sErr) {
          console.error("[SongList JioSaavn]", sErr?.message || sErr);
        }

        const cleanSaavnCount = saavnItems.filter((x) => !x.isVariant).length;
        let ytItems = [];
        if (cleanSaavnCount < 3) {
          ytItems = await searchYtList(query, 4);
        }

        const items = [...saavnItems.slice(0, 6), ...ytItems].slice(0, 8);
        if (items.length === 0) {
          await safeDeleteMsg(message, searchMsg);
          return await message.sendReply(`❌ *No songs found for:* _${query}_`);
        }

        const lines = items.map((item, idx) => {
          const icon = item.source === "saavn" ? "🎵" : "▶️";
          const artistPart = item.author ? ` — _${item.author}_` : "";
          const durPart = item.duration ? ` \`(${item.duration})\`` : "";
          return `┃ *${idx + 1}.* ${icon} ${item.title}${artistPart}${durPart}`;
        });

        const listText =
          `🎶 *OGGY-MD SONG LIST*\n` +
          `🔍 *Search:* ${query}\n` +
          `━━━━━━━━━━━━━━━\n` +
          `${lines.map((l) => l.replace(/^┃\s*/, "")).join("\n")}\n` +
          `━━━━━━━━━━━━━━━\n` +
          `💡 _Reply with a number (1–${items.length}) to download!_`;

        const sentList = await message.sendReply(listText);
        await safeDeleteMsg(message, searchMsg);

        const entry = {
          items,
          createdAt: Date.now(),
          chatJid: message.jid,
        };
        if (sentList?.key?.id) {
          songListByMsgId.set(sentList.key.id, entry);
        }
        latestSongListByChat.set(message.jid, entry);
        console.log(`[SongList] Sent ${items.length} results for "${query}" | msgId=${sentList?.key?.id || "none"}`);
        return;
      } catch (listErr) {
        console.error("[SongList Error]", listErr?.message || listErr);
        await safeDeleteMsg(message, searchMsg);
        return await message.sendReply(`❌ *Song search failed.* Please try again.`);
      }
    }

    const waitMsg = await message.sendReply("🎶 *Downloading high-quality audio...*");
    let tempFiles = [];

    try {
      let sent = false;

      // Engine 1: JioSaavn (for song-name queries — fast direct CDN, avoids YT blocks)
      if (!directUrl) {
        try {
          const saavn = await searchAndFetchSaavn(query);
          if (saavn && saavn.buffer?.length > 0) {
            await sendPlayableAudio({
              message,
              buffer: saavn.buffer,
              mimetype: saavn.mimetype,
              title: saavn.title,
              author: saavn.author,
              engineName: "JioSaavn",
              tempFiles,
            });
            sent = true;
          }
        } catch (saavnErr) {
          console.error("[Play JioSaavn]", saavnErr?.message || saavnErr);
        }
      }

      // Engine 2: Built-in utils/yt.js
      if (!sent) {
        try {
          let targetUrl = directUrl;
          let title = "YouTube Song";
          let author = "";

          if (!targetUrl) {
            const results = await searchYoutube(query, 1);
            if (results && results.length > 0) {
              targetUrl = results[0].url;
              title = results[0].title || title;
            }
          }

          if (targetUrl) {
            const result = await downloadAudio(targetUrl);
            if (result?.path) tempFiles.push(result.path);
            title = result.title || title;
            author = result?.info?.channel?.name || author;

            await sendPlayableAudio({
              message,
              inputPath: result.path,
              mimetype: "audio/mp4",
              title,
              author,
              engineName: "utils/yt.js",
              tempFiles,
            });
            sent = true;
          }
        } catch (ytErr) {
          console.error("[Play utils/yt.js]", ytErr?.message || ytErr);
        }
      }

      // Engine 3: yt-dlp (with alternate player clients / optional YT_COOKIES)
      if (!sent) {
        try {
          const ytdlp = await downloadWithYtDlpAudio(directUrl || query);
          tempFiles.push(ytdlp.filePath);

          await sendPlayableAudio({
            message,
            inputPath: ytdlp.filePath,
            mimetype: ytdlp.mimetype,
            title: ytdlp.title,
            author: ytdlp.author,
            engineName: "yt-dlp",
            tempFiles,
          });
          sent = true;
        } catch (dlErr) {
          console.error("[Play yt-dlp]", dlErr?.stderr?.slice?.(0, 700) || dlErr?.message || dlErr);
        }
      }

      // Engine 4 (for YouTube links blocked by bot check): oEmbed -> strict JioSaavn / SoundCloud
      let detectedTrack = null;
      if (!sent && directUrl) {
        detectedTrack = await fetchYouTubeOEmbed(directUrl);
        if (detectedTrack) {
          console.log(`[Play oEmbed] ${detectedTrack.title} | ${detectedTrack.author}`);

          try {
            const strictSaavn = await searchAndFetchSaavnStrict(
              detectedTrack.title,
              detectedTrack.author
            );
            if (strictSaavn?.buffer?.length > 0) {
              await sendPlayableAudio({
                message,
                buffer: strictSaavn.buffer,
                mimetype: strictSaavn.mimetype,
                title: strictSaavn.title,
                author: strictSaavn.author,
                engineName: "JioSaavn-oEmbed",
                tempFiles,
              });
              sent = true;
            }
          } catch (sErr) {
            console.error("[Play JioSaavn-oEmbed]", sErr?.message || sErr);
          }

          if (!sent) {
            try {
              const scQuery = `${detectedTrack.title} ${detectedTrack.author}`.trim();
              const sc = await downloadFromSoundCloud(scQuery, detectedTrack.title);
              tempFiles.push(sc.filePath);
              await sendPlayableAudio({
                message,
                inputPath: sc.filePath,
                mimetype: sc.mimetype,
                title: sc.title,
                author: sc.author,
                engineName: "SoundCloud-oEmbed",
                tempFiles,
              });
              sent = true;
            } catch (scErr) {
              console.error("[Play SoundCloud-oEmbed]", scErr?.message || scErr);
            }
          }
        }
      }

      if (!sent) {
        if (detectedTrack) {
          await message.sendReply(
            `❌ *YouTube blocked this link from the server.*\n` +
            `🎵 *Detected:* ${detectedTrack.title}${detectedTrack.author ? ` — _${detectedTrack.author}_` : ""}\n` +
            `💡 _This track wasn't found on JioSaavn/SoundCloud yet. Try \`song ${detectedTrack.title}\` or set \`YT_COOKIES\` on Railway._`
          );
          await safeDeleteMsg(message, waitMsg);
          return;
        }
        throw new Error("All audio engines failed");
      }

      await safeDeleteMsg(message, waitMsg);
    } catch (err) {
      console.error("[YT Audio Error]", err?.message || err);
      await message.sendReply(`❌ *Audio Download Failed:* Please check the song name/link or try again.`);
      await safeDeleteMsg(message, waitMsg);
    } finally {
      for (const f of tempFiles) safeDeleteFile(f);
    }
  }
);

// --- 2. VIDEO / SHORTS DOWNLOADER (video, mp4, ytmp4, ytv) ---
Module(
  {
    pattern: "([Vv][Ii][Dd][Ee][Oo]|[Mm][Pp]4|[Yy][Tt][Mm][Pp]4|[Yy][Tt][Vv])(?:\\s+(.*))?$",
    fromMe: isFromMe,
    desc: "Download high quality YouTube Video & Shorts",
    usage: "video <video name or link>",
    use: "download",
  },
  async (message, match) => {
    const cmd = match[1].toLowerCase();
    let query = match[2] ? match[2].trim() : "";
    if (!query) {
      query = getReplyText(message).trim();
    }

    if (OTHER_PLATFORM_REGEX.test(query)) {
      return;
    }

    if (!query) {
      if (["ytv", "ytmp4", "mp4"].includes(cmd)) {
        return await message.sendReply(
          `🎬 *OGGY-MD YOUTUBE VIDEO*\n\n📌 *Usage:*\n• \`ytv <video name>\`\n• \`ytv <link>\``
        );
      }
      return await sendUniversalMenu(message);
    }

    const waitMsg = await message.sendReply("🎥 *Downloading high-quality video...*");
    let tempFile = null;

    try {
      const videoUrl = normalizeShortUrl(extractUrl(query));
      const ytdlp = await downloadWithYtDlpVideo(videoUrl || query);
      tempFile = ytdlp.filePath;

      await message.client.sendMessage(
        message.jid,
        {
          video: fs.readFileSync(tempFile),
          mimetype: "video/mp4",
          caption: `🎬 *${ytdlp.title}*\n\n⚡ *Powered by OGGY-MD*`,
        },
        { quoted: message.data }
      );

      console.log(`[Video] Sent via yt-dlp: ${ytdlp.title}`);
      await safeDeleteMsg(message, waitMsg);
    } catch (err) {
      console.error("[YT Video Error]", err?.stderr?.slice?.(0, 250) || err?.message || err);
      await message.sendReply(`❌ *Video Download Failed:* Please check the link or try again.`);
      await safeDeleteMsg(message, waitMsg);
    } finally {
      safeDeleteFile(tempFile);
    }
  }
);

// --- 3. SONG LIST NUMBER SELECTION LISTENER ---
Module(
  {
    on: "text",
    fromMe: isFromMe,
  },
  async (message) => {
    try {
      if (message.fromBot) return;
      const rawText = (message.message || "").trim();
      if (!/^\d{1,2}$/.test(rawText)) return;

      pruneSongCache();
      const index = parseInt(rawText, 10) - 1;
      if (index < 0) return;

      const replyId = message.reply_message?.id;
      let entry = null;
      let matchedByChatOnly = false;

      if (replyId && songListByMsgId.has(replyId)) {
        entry = songListByMsgId.get(replyId);
      } else if (replyId && message.reply_message?.text?.includes("OGGY-MD SONG LIST")) {
        return;
      } else if (!replyId && latestSongListByChat.has(message.jid)) {
        entry = latestSongListByChat.get(message.jid);
        matchedByChatOnly = true;
      }

      if (!entry || index >= entry.items.length) return;
      if (matchedByChatOnly) {
        latestSongListByChat.delete(message.jid);
      }

      const item = entry.items[index];
      const waitMsg = await message.sendReply(`🎶 *Downloading:* _${item.title}_...`);
      const tempFiles = [];

      try {
        await downloadSongItem({ message, item, tempFiles });
        await safeDeleteMsg(message, waitMsg);
      } catch (dlErr) {
        console.error("[SongList Download]", dlErr?.message || dlErr);
        await message.sendReply(`❌ *Download failed for:* _${item.title}_. Please try another number.`);
        await safeDeleteMsg(message, waitMsg);
      } finally {
        for (const f of tempFiles) safeDeleteFile(f);
      }
    } catch (err) {
      console.error("[SongList Listener]", err?.message || err);
    }
  }
);
