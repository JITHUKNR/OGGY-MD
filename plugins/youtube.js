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

// --- Engine 3: yt-dlp (safe execFile, no shell interpolation) ---
const downloadWithYtDlpAudio = async (targetOrQuery) => {
  const isUrl = /^https?:\/\//i.test(targetOrQuery);
  const target = isUrl ? targetOrQuery : `ytsearch1:${targetOrQuery}`;
  const outTemplate = getTempPath(`ytdlp_a_${Date.now()}.%(ext)s`);

  const metaArgs = [
    "--no-playlist",
    "--no-warnings",
    "--print",
    "%(title)s\t%(uploader)s\t%(thumbnail)s\t%(webpage_url)s",
    target,
  ];
  let title = "YouTube Song";
  let author = "🎧 OGGY-MD MUSIC ENGINE";
  let thumbnail = "";
  let resolvedTarget = target;

  try {
    const { stdout } = await runExecFile("yt-dlp", metaArgs, 25000);
    const firstLine = stdout.split(/\r?\n/).find(Boolean);
    if (firstLine) {
      const parts = firstLine.split("\t");
      if (parts[0]) title = parts[0].trim();
      if (parts[1]) author = parts[1].trim();
      if (parts[2] && /^https?:\/\//.test(parts[2])) thumbnail = parts[2].trim();
      if (parts[3] && /^https?:\/\//.test(parts[3])) resolvedTarget = parts[3].trim();
    }
  } catch (metaErr) {
    console.error("[yt-dlp meta]", metaErr?.stderr?.slice?.(0, 200) || metaErr?.message);
  }

  const dlArgs = [
    "--no-playlist",
    "--no-warnings",
    "--max-filesize",
    "25M",
    "-f",
    "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio",
    "--print",
    "after_move:filepath",
    "-o",
    outTemplate,
    resolvedTarget,
  ];
  const { stdout } = await runExecFile("yt-dlp", dlArgs, 55000);
  const filePath = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && fs.existsSync(l))
    .pop();

  if (!filePath) throw new Error("yt-dlp did not produce an audio file");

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
};

const downloadWithYtDlpVideo = async (targetOrQuery) => {
  const isUrl = /^https?:\/\//i.test(targetOrQuery);
  const target = isUrl ? targetOrQuery : `ytsearch1:${targetOrQuery}`;
  const outTemplate = getTempPath(`ytdlp_v_${Date.now()}.%(ext)s`);

  const dlArgs = [
    "--no-playlist",
    "--no-warnings",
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
  const { stdout } = await runExecFile("yt-dlp", dlArgs, 65000);
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const filePath = lines.reverse().find((l) => fs.existsSync(l));
  const title = lines.find((l) => l !== filePath) || "YouTube Video";

  if (!filePath) throw new Error("yt-dlp did not produce a video file");
  return { filePath, title };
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

    const waitMsg = await message.sendReply("🎶 *Downloading high-quality audio...*");
    const directUrl = normalizeShortUrl(extractUrl(query));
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

      // Engine 3: yt-dlp (handles YouTube links, English pop, covers, remixes)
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
          console.error("[Play yt-dlp]", dlErr?.stderr?.slice?.(0, 250) || dlErr?.message || dlErr);
        }
      }

      if (!sent) {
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
