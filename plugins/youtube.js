const { Module } = require("../main");
const botConfig = require("../config");
const axios = require("axios");
const fs = require("fs");
const { downloadAudio, convertM4aToMp3, searchYoutube } = require("./utils/yt");

const isFromMe = botConfig.MODE === "public" ? false : true;

// Supports Standard links, Mobile links, Music, Shorts, and Live URLs anywhere in text
const YT_REGEX = /(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube(?:-nocookie)?\.com\/(?:watch\?v=|shorts\/|live\/|embed\/)|youtu\.be\/)[\w-]+(?:\S+)?/i;
const OTHER_PLATFORM_REGEX = /(?:https?:\/\/)?(?:www\.|m\.)?(?:instagram\.com|instagr\.am|facebook\.com|fb\.watch|fb\.com|tiktok\.com|twitter\.com|x\.com|snapchat\.com|spotify\.com|pinterest\.com|pin\.it|threads\.net|mediafire\.com|mega\.nz|sfile\.mobi)/i;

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
    desc: "Download high quality YouTube Audio",
    usage: "play <song name or link>",
    use: "download",
  },
  async (message, match) => {
    const cmd = match[1].toLowerCase();
    let query = match[2] ? match[2].trim() : "";
    if (!query) {
      query = getReplyText(message).trim();
    }

    // CLASH PREVENTION: Ignore links from other platforms!
    if (OTHER_PLATFORM_REGEX.test(query)) {
      return;
    }

    if (!query) {
      if (["yt", "yta", "ytmp3"].includes(cmd)) {
        return await message.sendReply(
          `🎧 *OGGY-MD YOUTUBE AUDIO*\n\n📌 *Usage:*\n• \`play <song name>\`\n• \`yt <link>\``
        );
      }
      return await sendUniversalMenu(message);
    }

    const waitMsg = await message.sendReply("🎶 *Downloading high-quality audio...*");
    let rawAudioPath = null;
    let mp3Path = null;

    try {
      let targetUrl = normalizeShortUrl(extractUrl(query));
      let title = "YouTube Song";
      let author = "🎧 OGGY-MD MUSIC ENGINE";
      let thumbnail = "";

      // Engine 1: Built-in utils/yt.js (same engine as autodl.js)
      let sent = false;
      try {
        if (!targetUrl) {
          const results = await searchYoutube(query, 1);
          if (results && results.length > 0) {
            targetUrl = results[0].url;
            title = results[0].title || title;
          }
        }

        if (targetUrl) {
          const result = await downloadAudio(targetUrl);
          rawAudioPath = result.path;
          title = result.title || title;
          author = result?.info?.channel?.name || author;
          thumbnail = result?.info?.thumbnail || "";

          try {
            mp3Path = await convertM4aToMp3(rawAudioPath, {
              title,
              artist: author,
              thumbnail,
            });
          } catch (convErr) {
            console.error("[YT Audio Convert]", convErr?.message || convErr);
            mp3Path = null;
          }

          if (mp3Path && mp3Path !== rawAudioPath) {
            safeDeleteFile(rawAudioPath);
            rawAudioPath = null;
          }
          const finalPath = mp3Path || rawAudioPath;
          const isMp3 = finalPath.toLowerCase().endsWith(".mp3");

          await message.client.sendMessage(
            message.jid,
            {
              audio: fs.readFileSync(finalPath),
              mimetype: isMp3 ? "audio/mpeg" : "audio/mp4",
              fileName: `${title}.${isMp3 ? "mp3" : "m4a"}`,
              contextInfo: {
                externalAdReply: {
                  title,
                  body: author,
                  thumbnailUrl: thumbnail,
                  mediaType: 2,
                  renderLargerThumbnail: true,
                },
              },
            },
            { quoted: message.data }
          );
          sent = true;
        } else {
          console.error("[YT Audio Primary] No search results for:", query);
        }
      } catch (primaryErr) {
        console.error("[YT Audio Primary]", primaryErr?.message || primaryErr);
      } finally {
        safeDeleteFile(rawAudioPath);
        safeDeleteFile(mp3Path);
        rawAudioPath = null;
        mp3Path = null;
      }

      // Engine 2 (Backup): api-faa.my.id
      if (!sent) {
        const directUrl = normalizeShortUrl(extractUrl(query));
        const apiEndpoint = directUrl
          ? `https://api-faa.my.id/faa/ytmp3?url=${encodeURIComponent(directUrl)}`
          : `https://api-faa.my.id/faa/ytplay?query=${encodeURIComponent(query)}`;

        const apiRes = await axios.get(apiEndpoint, { timeout: 12000 });
        const apiData = apiRes.data;

        if (!apiData || !apiData.status || !apiData.result?.mp3) {
          throw new Error("All audio engines failed");
        }

        const {
          title: apiTitle,
          author: apiAuthor,
          thumbnail: apiThumb,
          mp3: apiMp3,
        } = apiData.result;

        await message.client.sendMessage(
          message.jid,
          {
            audio: { url: apiMp3 },
            mimetype: "audio/mpeg",
            fileName: `${apiTitle || "Song"}.mp3`,
            contextInfo: {
              externalAdReply: {
                title: apiTitle || "YouTube Song",
                body: apiAuthor || "⚡ OGGY-MD SYSTEM",
                thumbnailUrl: apiThumb || "",
                mediaType: 2,
                renderLargerThumbnail: true,
              },
            },
          },
          { quoted: message.data }
        );
      }

      await safeDeleteMsg(message, waitMsg);
    } catch (err) {
      console.error("[YT Audio Error]", err?.message || err);
      safeDeleteFile(rawAudioPath);
      safeDeleteFile(mp3Path);
      await message.sendReply(`❌ *Audio Download Failed:* Please check the song name/link or try again.`);
      await safeDeleteMsg(message, waitMsg);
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

    // CLASH PREVENTION: Ignore links from other platforms!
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

    try {
      let videoUrl = normalizeShortUrl(extractUrl(query));
      let videoTitle = "YouTube Video";

      if (!videoUrl) {
        try {
          const results = await searchYoutube(query, 1);
          if (results && results.length > 0) {
            videoUrl = results[0].url;
            videoTitle = results[0].title || videoTitle;
          }
        } catch (searchErr) {
          console.error("[YT Video Search]", searchErr?.message || searchErr);
        }
      }

      if (!videoUrl) {
        const search = await axios.get(
          `https://api-faa.my.id/faa/youtube?q=${encodeURIComponent(query)}`,
          { timeout: 12000 }
        );
        if (!search.data || !search.data.status || !search.data.result?.length) {
          await safeDeleteMsg(message, waitMsg);
          return await message.sendReply("❌ No video found for your query.");
        }

        videoUrl = search.data.result[0].link;
        videoTitle = search.data.result[0].title || videoTitle;
      }

      const videoRes = await axios.get(
        `https://api-faa.my.id/faa/ytmp4?url=${encodeURIComponent(videoUrl)}`,
        { timeout: 20000 }
      );
      const videoData = videoRes.data;

      if (!videoData || !videoData.status || !videoData.result?.download_url) {
        throw new Error("Video API failed");
      }

      if (videoData.result.title) {
        videoTitle = videoData.result.title;
      }

      await message.client.sendMessage(
        message.jid,
        {
          video: { url: videoData.result.download_url },
          mimetype: "video/mp4",
          caption: `🎬 *${videoTitle}*\n\n⚡ *Powered by OGGY-MD*`,
        },
        { quoted: message.data }
      );

      await safeDeleteMsg(message, waitMsg);
    } catch (err) {
      console.error("[YT Video Error]", err?.message || err);
      await message.sendReply(`❌ *Video Download Failed:* Please check the link or try again.`);
      await safeDeleteMsg(message, waitMsg);
    }
  }
);
