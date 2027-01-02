const { Module } = require("../main");
const fs = require("fs");
const ffmpeg = require("fluent-ffmpeg");
const {
  bass,
  sticker,
  addExif,
  attp,
  gtts,
  gis,
  aiTTS,
  getBuffer,
} = require("./utils");
const config = require("../config");
const axios = require("axios");
const fileType = require("file-type");
const { getTempPath, getTempSubdir } = require("../core/helpers");

const getFileType = async (buffer) => {
  try {
    if (fileType.fileTypeFromBuffer) {
      return await fileType.fileTypeFromBuffer(buffer);
    }

    if (fileType.fromBuffer) {
      return await fileType.fromBuffer(buffer);
    }

    return await fileType(buffer);
  } catch (error) {
    console.log("file-type detection failed:", error);
    return null;
  }
};
let MODE = config.MODE,
  STICKER_DATA = config.STICKER_DATA;
const { getString } = require("./utils/lang");
const Lang = getString("converters");

Module(
  {
    pattern: "img ?(.*)",
    use: "search",
    desc: "Searches for an image on Google Images and sends the requested number of results.",
  },
  async (message, match) => {
    if (!match[1]) return await message.send("*_Need a search term!_*");
    let splitInput = match[1].split(",");
    let count = parseInt(splitInput[1] || 5);
    await message.send(`*_Searching for ${count} images..._*`);

    const buffer = Math.ceil(count * 0.5);
    let results = await gis(splitInput[0], count + buffer);
    if (results.length < 1) return await message.send("*_No results found!_*");

    let successCount = 0;
    let i = 0;
    const imagesToSend = [];

    while (successCount < count && i < results.length) {
      try {
        const imageBuffer = await getBuffer(results[i]);
        imagesToSend.push({ image: imageBuffer });
        successCount++;
      } catch (e) {
        console.log(`Failed to buffer image ${i + 1}:`, e.message);
        if (i === results.length - 1 && successCount < count) {
          let moreResults = await gis(splitInput[0], buffer, {
            page: Math.floor(i / 10) + 1,
          });
          if (moreResults.length > 0) {
            results = results.concat(moreResults);
          }
        }
      }
      i++;
    }

    if (imagesToSend.length === 0) {
      return await message.send("*_Failed to download any images_*");
    }

    try {
      await message.client.albumMessage(
        message.jid,
        imagesToSend,
        message.data
      );
    } catch (e) {
      console.log("Album send failed:", e.message);
      for (const img of imagesToSend) {
        try {
          await message.sendMessage(img, "image", { quoted: message.data });
        } catch (sendErr) {
          console.log("Failed to send individual image:", sendErr.message);
        }
      }
    }

    if (successCount < count) {
      await message.send(
        `*_Only able to download ${successCount}/${count} images. Some URLs had access issues._*`
      );
    }
  }
);

const MAX_ANIM_STICKER_BYTES = 480 * 1024;

const VIDEO_STICKER_PROFILES = [
  { duration: 5, size: 512, fps: 12, q: 50 },
  { duration: 5, size: 512, fps: 10, q: 35 },
  { duration: 4, size: 384, fps: 10, q: 30 },
  { duration: 3, size: 320, fps: 8, q: 25 },
  { duration: 2, size: 256, fps: 6, q: 20 },
];

const encodeAnimatedWebp = (inputPath, outputPath, profile) => {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .setStartTime(0)
      .setDuration(profile.duration)
      .videoFilters([
        `scale=${profile.size}:${profile.size}:flags=lanczos:force_original_aspect_ratio=decrease`,
        `pad=${profile.size}:${profile.size}:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
        "format=yuva420p",
        `fps=${profile.fps}`,
      ])
      .outputOptions([
        "-y",
        "-vcodec", "libwebp",
        "-lossless", "0",
        "-compression_level", "4",
        "-q:v", String(profile.q),
        "-loop", "0",
        "-preset", "default",
        "-an",
        "-f", "webp",
      ])
      .save(outputPath)
      .on("end", () => resolve(outputPath))
      .on("error", (err) => reject(err));
  });
};

// High Quality Custom Sticker Converter function
const toHDSticker = async (inputPath, isVideo = false) => {
  const tempDir = "/tmp/raganork";
  if (!fs.existsSync(tempDir)) {
    try {
      fs.mkdirSync(tempDir, { recursive: true });
    } catch (e) {}
  }
  const outputPath = getTempPath(`hd_stk_${Date.now()}.webp`);

  if (isVideo) {
    let lastErr = null;
    for (const profile of VIDEO_STICKER_PROFILES) {
      try {
        await encodeAnimatedWebp(inputPath, outputPath, profile);
        const bytes = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;
        console.log(
          `Video sticker pass (${profile.size}px ${profile.fps}fps q${profile.q} ${profile.duration}s): ${Math.round(bytes / 1024)}KB`
        );
        if (bytes > 0 && bytes <= MAX_ANIM_STICKER_BYTES) {
          return outputPath;
        }
      } catch (err) {
        lastErr = err;
        console.error("Video sticker pass failed:", err.message);
      }
    }
    if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
      return outputPath;
    }
    throw lastErr || new Error("Video sticker conversion produced empty file");
  }

  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .outputOptions(["-y"])
      .videoFilters([
        "scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease",
        "format=rgba",
        "pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000",
      ])
      .outputOptions([
        "-vcodec", "libwebp",
        "-lossless", "1",
        "-qscale", "100",
        "-preset", "drawing",
      ])
      .save(outputPath)
      .on("end", () => resolve(outputPath))
      .on("error", (err) => reject(err));
  });
};

Module(
  {
    pattern: "sticker ?(.*)",
    use: "edit",
    desc: Lang.STICKER_DESC,
  },
  async (message, match) => {
    let pack = (STICKER_DATA && STICKER_DATA.includes(";")) ? STICKER_DATA.split(";")[0] : message.senderName;
    let author = (STICKER_DATA && STICKER_DATA.includes(";")) ? STICKER_DATA.split(";")[1] : "";

    if (match[1] && match[1].trim() !== "") {
      let customText = match[1].trim();
      if (customText.includes(";")) {
        let parts = customText.split(";");
        pack = parts[0].trim();
        author = parts[1].trim();
      } else {
        pack = customText;
        author = "";
      }
    }

    var exif = {
      author: author,
      packname: pack,
      categories: (STICKER_DATA && STICKER_DATA.split(";")[2]) || "😂",
      android: "https://github.com/souravkl11/Raganork-md/",
      ios: "https://github.com/souravkl11/Raganork-md/",
    };

    const hasDirectMedia = !!(
      message.image ||
      message.video ||
      (message.data &&
        message.data.message &&
        (message.data.message.imageMessage ||
          message.data.message.videoMessage ||
          message.data.message.ptvMessage))
    );

    const targetMedia = hasDirectMedia ? message : (message.reply_message ? message.reply_message : null);

    if (!targetMedia) {
      if (match[1] && match[1].trim() !== "") {
        var result = await attp(match[1].trim());
        return await message.sendMessage(
          fs.readFileSync(await addExif(result, exif)),
          "sticker"
        );
      }
      return await message.send(Lang.STICKER_NEED_REPLY);
    }

    if (targetMedia.album) {
      const albumData = await targetMedia.download();
      const allFiles = [...(albumData.images || []), ...(albumData.videos || [])];
      if (allFiles.length === 0) return await message.send("_No media in album_");

      await message.send(`_Converting ${allFiles.length} HD stickers..._`);
      for (const file of allFiles) {
        try {
          const isVideo = albumData.videos?.includes(file);
          const converted = await toHDSticker(file, isVideo);
          const stickerFile = fs.readFileSync(await addExif(converted, exif));
          await message.sendMessage(stickerFile, "sticker", {
            quoted: message.quoted || message.data,
          });
          if (fs.existsSync(converted)) fs.unlinkSync(converted);
        } catch (err) {
          console.error("Album conversion error:", err);
        }
      }
      return;
    }

    const tempDir = "/tmp/raganork";
    if (!fs.existsSync(tempDir)) {
      try {
        fs.mkdirSync(tempDir, { recursive: true });
      } catch (e) {}
    }

    let isVideo = !!(
      targetMedia.video ||
      (targetMedia.mimetype && targetMedia.mimetype.includes("video")) ||
      (targetMedia.data &&
        targetMedia.data.message &&
        (targetMedia.data.message.videoMessage ||
          targetMedia.data.message.ptvMessage))
    );

    var savedFile = await targetMedia.download();
    if (!savedFile) return await message.send("_Failed to download media!_");

    let fileToConvert = savedFile;
    let trimmedFile = null;
    let converted = null;
    let exifFile = null;

    try {
      converted = await toHDSticker(fileToConvert, isVideo);
      exifFile = await addExif(converted, exif);
      const outBuf = fs.readFileSync(exifFile);
      console.log(
        `Sending ${isVideo ? "video" : "image"} sticker: ${Math.round(outBuf.length / 1024)}KB`
      );

      await message.sendMessage(outBuf, "sticker", {
        quoted: message.quoted || message.data,
      });
    } catch (err) {
      console.error("HD Sticker generation failed:", err);
      try {
        converted = await sticker(fileToConvert, isVideo ? "video" : "image");
        exifFile = await addExif(converted, exif);
        await message.sendMessage(
          fs.readFileSync(exifFile),
          "sticker",
          { quoted: message.quoted || message.data }
        );
      } catch (fbErr) {
        console.error("Fallback sticker generation failed:", fbErr);
        return await message.send("_Failed to generate sticker!_");
      }
    }

    try {
      if (fs.existsSync(savedFile)) fs.unlinkSync(savedFile);
      if (trimmedFile && fs.existsSync(trimmedFile)) fs.unlinkSync(trimmedFile);
      if (converted && fs.existsSync(converted)) fs.unlinkSync(converted);
      if (exifFile && fs.existsSync(exifFile)) fs.unlinkSync(exifFile);
    } catch (e) {}
  }
);

Module(
  {
    pattern: "mp3 ?(.*)",
    use: "edit",
    desc: Lang.MP3_DESC,
  },
  async (message) => {
    if (
      !message.reply_message ||
      (!message.reply_message.video &&
        !message.reply_message.audio &&
        !message.reply_message.document &&
        !message.reply_message.album)
    )
      return await message.sendReply(Lang.MP3_NEED_REPLY);

    if (message.reply_message.album) {
      const albumData = await message.reply_message.download();
      const videoFiles = albumData.videos || [];
      
      if (videoFiles.length === 0) {
        return await message.send("_No video files in album. MP3 requires video/audio files._");
      }

      await message.send(`_Converting ${videoFiles.length} files to mp3..._`);
      for (let i = 0; i < videoFiles.length; i++) {
        try {
          const file = videoFiles[i];
          const outputPath = getTempPath(`album_${i}.mp3`);
          await new Promise((resolve, reject) => {
            ffmpeg(file)
              .save(outputPath)
              .on("end", resolve)
              .on("error", reject);
          });
          await message.sendMessage(
            fs.readFileSync(outputPath),
            "audio",
            { quoted: message.quoted }
          );
        } catch (err) {
          console.error("Failed to convert album mp3:", err);
        }
      }
      return;
    }

    let savedFile = await message.reply_message.download();
    const audioPath = getTempPath(`audio_${Date.now()}.m4a`);
    
    ffmpeg(savedFile)
      .audioCodec("aac")
      .outputOptions(["-movflags", "faststart", "-q:a", "100"])
      .noVideo()
      .output(audioPath)
      .on("end", async () => {
        try {
          const stream = fs.createReadStream(audioPath);
          await message.sendReply({ stream }, "audio", {
            mimetype: "audio/mp4",
          });
          stream.destroy();

          await new Promise((resolve) => setTimeout(resolve, 100));
          if (fs.existsSync(audioPath)) {
            fs.unlinkSync(audioPath);
          }
        } catch (err) {
          console.error("Error sending audio:", err);
        }
      })
      .on("error", (err) => {
        console.error("FFmpeg error:", err);
        if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
      })
      .run();
  }
);

Module(
  {
    pattern: "slow",
    use: "edit",
    desc: "Slows down music & decreases pitch. For making slowed+reverb audios",
  },
  async (message, match) => {
    if (message.reply_message === false)
      return await message.sendReply(Lang.MP3_NEED_REPLY);

    if (message.reply_message.album) {
      const albumData = await message.reply_message.download();
      const videoFiles = albumData.videos || [];
      
      if (videoFiles.length === 0) {
        return await message.send("_No video files in album. Slow requires video/audio files._");
      }

      await message.send(`_Slowing ${videoFiles.length} files..._`);
      for (let i = 0; i < videoFiles.length; i++) {
        try {
          const file = videoFiles[i];
          const outputPath = getTempPath(`album_slow_${i}.mp3`);
          await new Promise((resolve, reject) => {
            ffmpeg(file)
              .audioFilter("atempo=0.5")
              .outputOptions(["-y", "-af", "asetrate=44100*0.9"])
              .save(outputPath)
              .on("end", resolve)
              .on("error", reject);
          });
          await message.sendMessage(
            fs.readFileSync(outputPath),
            "audio",
            { quoted: message.quoted }
          );
        } catch (err) {
          console.error("Failed to slow album audio:", err);
        }
      }
      return;
    }

    var { seconds } =
      message.quoted.message[Object.keys(message.quoted.message)[0]];
    if (seconds > 120)
      await message.sendReply(
        `_Alert: Duration more than 2 mins. This process may fail or take much more time!_`
      );
    var savedFile = await message.reply_message.download();
    ffmpeg(savedFile)
      .audioFilter("atempo=0.5")
      .outputOptions(["-y", "-af", "asetrate=44100*0.9"])
      .save(getTempPath("slow.mp3"))
      .on("end", async () => {
        await message.sendMessage(
          fs.readFileSync(getTempPath("slow.mp3")),
          "audio",
          {
            quoted: message.quoted,
          }
        );
      });
  }
);

Module(
  {
    pattern: "sped ?(.*)",
    use: "edit",
    desc: "Speeds up music & increases pitch. For making sped-up+reverb audios",
  },
  async (message, match) => {
    if (message.reply_message === false)
      return await message.sendReply(Lang.MP3_NEED_REPLY);

    if (message.reply_message.album) {
      const albumData = await message.reply_message.download();
      const videoFiles = albumData.videos || [];
      
      if (videoFiles.length === 0) {
        return await message.send("_No video files in album. Sped requires video/audio files._");
      }

      await message.send(`_Speeding ${videoFiles.length} files..._`);
      for (let i = 0; i < videoFiles.length; i++) {
        try {
          const file = videoFiles[i];
          const outputPath = getTempPath(`album_sped_${i}.mp3`);
          await new Promise((resolve, reject) => {
            ffmpeg(file)
              .audioFilter("atempo=0.5")
              .outputOptions(["-y", "-af", "asetrate=44100*1.2"])
              .save(outputPath)
              .on("end", resolve)
              .on("error", reject);
          });
          await message.sendMessage(
            fs.readFileSync(outputPath),
            "audio",
            { quoted: message.quoted }
          );
        } catch (err) {
          console.error("Failed to speed album audio:", err);
        }
      }
      return;
    }

    var { seconds } =
      message.quoted.message[Object.keys(message.quoted.message)[0]];
    if (seconds > 120)
      await message.sendReply(
        `_Alert: Duration more than 2 mins. This process may fail or take much more time!_`
      );
    var savedFile = await message.reply_message.download();
    ffmpeg(savedFile)
      .audioFilter("atempo=0.5")
      .outputOptions(["-y", "-af", "asetrate=44100*1.2"])
      .save(getTempPath("sped.mp3"))
      .on("end", async () => {
        await message.sendMessage(
          fs.readFileSync(getTempPath("sped.mp3")),
          "audio",
          {
            quoted: message.quoted,
          }
        );
      });
  }
);

Module(
  {
    pattern: "bass ?(.*)",
    use: "edit",
    desc: Lang.BASS_DESC,
  },
  async (message, match) => {
    if (message.reply_message === false)
      return await message.sendReply(Lang.BASS_NEED_REPLY);

    if (message.reply_message.album) {
      const albumData = await message.reply_message.download();
      const videoFiles = albumData.videos || [];
      
      if (videoFiles.length === 0) {
        return await message.send("_No video files in album. Bass requires video/audio files._");
      }

      await message.send(`_Adding bass to ${videoFiles.length} files..._`);
      for (const file of videoFiles) {
        try {
          bass(file, match[1], async function (audio) {
            await message.sendMessage(audio, "audio", { quoted: message.data });
          });
        } catch (err) {
          console.error("Failed to add bass to album audio:", err);
        }
      }
      return;
    }

    var savedFile = await message.reply_message.download();
    bass(savedFile, match[1], async function (audio) {
      await message.sendMessage(audio, "audio", { quoted: message.data });
    });
  }
);

Module(
  {
    pattern: "photo ?(.*)",
    use: "edit",
    desc: Lang.PHOTO_DESC,
  },
  async (message, match) => {
    if (message.reply_message === false)
      return await message.send(Lang.PHOTO_NEED_REPLY);
    var savedFile = await message.reply_message.download();
    ffmpeg(savedFile)
      .fromFormat("webp_pipe")
      .save("output.png")
      .on("end", async () => {
        await message.sendReply(fs.readFileSync("output.png"), "image");
      });
  }
);

Module(
  {
    pattern: "attp ?(.*)",
    use: "utility",
    desc: "Text to animated sticker",
  },
  async (message, match) => {
    if (match[1] == "") return await message.send("*Need text*");
    var result = await attp(match[1]);
    var exif = {
      author: (STICKER_DATA && STICKER_DATA.split(";")[1]) || "",
      packname: message.senderName,
      categories: (STICKER_DATA && STICKER_DATA.split(";")[2]) || "😂",
      android: "https://github.com/souravkl11/Raganork-md/",
      ios: "https://github.com/souravkl11/Raganork-md/",
    };
    await message.sendMessage(
      fs.readFileSync(await addExif(result, exif)),
      "sticker"
    );
  }
);

Module(
  {
    pattern: "tts ?(.*)",
    desc: Lang.TTS_DESC,
    use: "utility",
  },
  async (message, match) => {
    var query = match[1] || message.reply_message.text;
    if (!query) return await message.sendReply(Lang.TTS_NEED_REPLY);
    const ttsDir = getTempSubdir("tts");
    query = query.replace("tts", "");
    var lng = "en";
    if (/[\u0D00-\u0D7F]+/.test(query)) lng = "ml";
    let LANG = lng,
      ttsMessage = query,
      SPEED = 1.0,
      VOICE = "nova";
    if ((langMatch = query.match("\\{([a-z]{2})\\}"))) {
      LANG = langMatch[1];
      ttsMessage = ttsMessage.replace(langMatch[0], "");
    }
    if ((speedMatch = query.match("\\{([0-9]+\\.[0-9]+)\\}"))) {
      SPEED = parseFloat(speedMatch[1]);
      ttsMessage = ttsMessage.replace(speedMatch[0], "");
    }
    if (
      (voiceMatch = query.match(
        "\\{(nova|alloy|ash|coral|echo|fable|onyx|sage|shimmer)\\}"
      ))
    ) {
      VOICE = voiceMatch[1];
      ttsMessage = ttsMessage.replace(voiceMatch[0], "");
    }
    let audio;

    if (LANG === "ml") {
      try {
        audio = await gtts(ttsMessage.trim(), LANG);
      } catch {
        return await message.sendReply("_" + Lang.TTS_ERROR + "_");
      }
    } else {
      try {
        const ttsResult = await aiTTS(
          ttsMessage.trim(),
          VOICE,
          SPEED.toFixed(2)
        );
        if (ttsResult && ttsResult.url) {
          audio = { url: ttsResult.url };
        } else {
          throw new Error(
            ttsResult && ttsResult.error ? ttsResult.error : "AI TTS failed"
          );
        }
      } catch (e) {
        console.error("AI TTS failed, falling back to gtts:", e);
        try {
          audio = await gtts(ttsMessage.trim(), LANG);
        } catch {
          return await message.sendReply("_" + Lang.TTS_ERROR + "_");
        }
      }
    }

    await message.sendMessage(audio, "audio", {
      quoted: message.data,
      mimetype: "audio/mpeg",
      ptt: true,
    });
  }
);

Module(
  {
    pattern: "doc ?(.*)",
    use: "edit",
    desc: "Converts replied media to document format",
  },
  async (message, match) => {
    if (message.reply_message === false)
      return await message.send(
        "_Reply to a media file (image, video, audio, sticker, or document)_"
      );

    if (
      !message.reply_message.image &&
      !message.reply_message.video &&
      !message.reply_message.audio &&
      !message.reply_message.sticker &&
      !message.reply_message.document &&
      !message.reply_message.album
    ) {
      return await message.send(
        "_Reply to a media file (image, video, audio, sticker, or document)_"
      );
    }

    if (message.reply_message.album) {
      const albumData = await message.reply_message.download();
      const allFiles = [...(albumData.images || []), ...(albumData.videos || [])];
      if (allFiles.length === 0) return await message.send("_No media in album_");

      await message.send(`_Converting ${allFiles.length} files to documents..._`);
      for (let i = 0; i < allFiles.length; i++) {
        try {
          const filePath = allFiles[i];
          const stream = fs.createReadStream(filePath);
          var randomHash = Math.random().toString(36).substring(2, 8);
          var fileName = match[1] || `album_${i}_${randomHash}`;
          var mimetype = "application/octet-stream";

          if (!fileName.includes(".")) {
            const ext = filePath.split(".").pop();
            if (ext) fileName += `.${ext}`;
          }

          await message.sendMessage({ stream: stream }, "document", {
            quoted: message.quoted,
            fileName: fileName,
            mimetype: mimetype,
            caption: "_Converted to document_",
          });
        } catch (err) {
          console.error("Failed to convert album file to document:", err);
        }
      }
      return;
    }

    try {
      const mediaMessage = message.reply_message.data.message;
      const mediaType = Object.keys(mediaMessage)[0];
      const mediaInfo = mediaMessage[mediaType];

      if (mediaInfo.fileLength && mediaInfo.fileLength > 50 * 1024 * 1024) {
        return await message.send("_File too large! Maximum size is 50MB_");
      }
      const processingMsg = await message.send("_Converting to document..._");

      const filePath = await message.reply_message.download();
      const stream = fs.createReadStream(filePath);
      var randomHash = Math.random().toString(36).substring(2, 8);
      var fileName = match[1];
      var mimetype = mediaInfo.mimetype || "application/octet-stream";

      if (message.reply_message.document && mediaInfo.fileName && !match[1]) {
        fileName = mediaInfo.fileName;
      } else if (!fileName) {
        fileName = `converted_file_${randomHash}`;
      }

      if (!fileName.includes(".") && mimetype) {
        const ext = mimetype.split("/")[1];
        if (ext && ext !== "octet-stream") {
          fileName += `.${ext}`;
        }
      }
      await message.sendMessage({ stream: stream }, "document", {
        quoted: message.quoted,
        fileName: fileName,
        mimetype: mimetype,
        caption: match[1] ? "" : "_Converted to document_",
      });

      try {
        fs.unlinkSync(filePath);
      } catch (e) {
        console.log("Failed to delete temp file:", filePath);
      }

      await message.edit(
        "_Document conversion complete!_",
        message.jid,
        processingMsg.key
      );
    } catch (error) {
      console.error("Doc conversion error:", error);
      if (error.message.includes("download")) {
        await message.send(
          "_Failed to download media. File might be corrupted or expired_"
        );
      } else if (
        error.message.includes("large") ||
        error.message.includes("memory")
      ) {
        await message.send("_File too large to process_");
      } else {
        await message.send("_Failed to convert media to document_");
      }
    }
  }
);

Module(
  {
    pattern: "upload ?(.*)",
    use: "utility",
    desc: "Downloads file from URL and sends as document",
  },
  async (message, match) => {
    var url =
      match[1] || (message.reply_message ? message.reply_message.text : "");

    const urlMatch = url.match(/https?:\/\/[^\s]+/);
    if (urlMatch) {
      url = urlMatch[0];
    }

    if (!url || !url.startsWith("http")) {
      return await message.send(
        "_Please provide a valid URL or reply to a message containing a URL_"
      );
    }

    try {
      await message.send("_Downloading file..._");

      const response = await axios.get(url, {
        responseType: "stream",
        timeout: 60000,
      });

      var randomHash = Math.random().toString(36).substring(2, 8);
      var fileName = `downloaded_file_${randomHash}`;
      var mimetype =
        response.headers["content-type"] || "application/octet-stream";

      const contentDisposition = response.headers["content-disposition"];
      if (contentDisposition && contentDisposition.includes("filename=")) {
        const filenameMatch = contentDisposition.match(
          /filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/
        );
        if (filenameMatch) {
          fileName = filenameMatch[1].replace(/['"]/g, "");
        }
      } else {
        const urlPath = new URL(url).pathname;
        const urlFileName = urlPath.split("/").pop();
        if (urlFileName && urlFileName.includes(".")) {
          fileName = urlFileName;
        }
      }

      if (!fileName.includes(".") && response.headers["content-type"]) {
        const ext = response.headers["content-type"].split("/")[1];
        if (ext && ext !== "octet-stream") {
          fileName += `.${ext}`;
        }
      }
      await message.sendMessage({ stream: response.data }, "document", {
        quoted: message.quoted,
        fileName: fileName,
        mimetype: mimetype,
        caption: `_Downloaded from: ${url}_`,
      });
    } catch (error) {
      console.error("Upload error:", error);
      if (error.code === "ECONNABORTED") {
        await message.send(
          "_Download timeout. File might be too large or server is slow_"
        );
      } else if (error.response && error.response.status === 404) {
        await message.send("_File not found (404). Please check the URL_");
      } else if (error.response && error.response.status >= 400) {
        await message.send(
          `_Download failed with status ${error.response.status}_`
        );
      } else {
        await message.send(
          "_Failed to download file. Please check the URL and try again_"
        );
      }
    }
  }
);

Module(
  {
    pattern: "square ?(.*)",
    use: "edit",
    desc: "Crops video/image to 1:1 aspect ratio (square format)",
  },
  async (message, match) => {
    if (
      !message.reply_message ||
      (!message.reply_message.video && !message.reply_message.image)
    ) {
      return await message.sendReply(
        "_Reply to a video or image to crop it to square format_"
      );
    }

    try {
      const processingMsg = await message.send(
        "_Processing media to square format..._"
      );

      const savedFile = await message.reply_message.download();
      const isVideo = message.reply_message.video;
      const outputPath = getTempPath(
        `square_${Date.now()}.${isVideo ? "mp4" : "jpg"}`
      );

      const command = ffmpeg(savedFile)
        .outputOptions(["-y"])
        .videoFilters([
          "scale='min(iw,ih)':'min(iw,ih)':force_original_aspect_ratio=increase",
          "crop='min(iw,ih)':'min(iw,ih)'",
        ]);

      if (isVideo) {
        command
          .videoCodec("libx264")
          .audioCodec("aac")
          .outputOptions(["-preset", "fast", "-crf", "23"])
          .format("mp4");
      } else {
        command.format("mjpeg").outputOptions(["-q:v", "2"]);
      }

      command
        .save(outputPath)
        .on("end", async () => {
          try {
            if (isVideo) {
              await message.sendMessage(fs.readFileSync(outputPath), "video", {
                quoted: message.quoted,
                caption: "_Cropped to square format_",
              });
            } else {
              await message.sendMessage(fs.readFileSync(outputPath), "image", {
                quoted: message.quoted,
                caption: "_Cropped to square format_",
              });
            }

            fs.unlinkSync(savedFile);
            fs.unlinkSync(outputPath);

            await message.edit(
              "_Square cropping completed ✅_",
              message.jid,
              processingMsg.key
            );
          } catch (e) {
            console.error("Send error:", e);
            await message.send("_Processed successfully but failed to send_");
          }
        })
        .on("error", (err) => {
          console.error("FFmpeg error:", err);
          message.send("_Failed to process media. Please try again_");
          try {
            fs.unlinkSync(savedFile);
            if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
          } catch (e) {}
        });
    } catch (error) {
      console.error("Square crop error:", error);
      await message.send("_Failed to process media for square cropping_");
    }
  }
);

Module(
  {
    pattern: "resize ?(.*)",
    use: "edit",
    desc: "Change video/image aspect ratio. Usage: .resize 16:9, .resize 9:16, .resize 4:3, .resize 21:9",
  },
  async (message, match) => {
    if (
      !message.reply_message ||
      (!message.reply_message.video && !message.reply_message.image)
    ) {
      return await message.sendReply(
        "_Reply to a video or image to resize it_"
      );
    }

    if (!match[1]) {
      return await message.send(
        "_Please specify aspect ratio. Examples:_\n• `.resize 16:9` - Widescreen\n• `.resize 9:16` - Vertical/Stories\n• `.resize 4:3` - Classic\n• `.resize 21:9` - Ultrawide\n• `.resize 1:1` - Square"
      );
    }

    const input = match[1].trim();

    if (!input.includes(":")) {
      return await message.send(
        "_Invalid format! Use aspect ratios like 16:9, 9:16, 4:3, etc._"
      );
    }

    const [widthRatio, heightRatio] = input
      .split(":")
      .map((x) => parseInt(x.trim()));

    if (
      isNaN(widthRatio) ||
      isNaN(heightRatio) ||
      widthRatio <= 0 ||
      heightRatio <= 0
    ) {
      return await message.send(
        "_Invalid aspect ratio! Use positive numbers like 16:9, 9:16, etc._"
      );
    }

    try {
      const processingMsg = await message.send(
        `_Resizing to ${input} aspect ratio..._`
      );

      const savedFile = await message.reply_message.download();
      const isVideo = message.reply_message.video;
      const outputPath = getTempPath(
        `resized_${Date.now()}.${isVideo ? "mp4" : "jpg"}`
      );

      let targetWidth, targetHeight;

      if (widthRatio >= heightRatio) {
        targetWidth = 1280;
        targetHeight = Math.round((targetWidth * heightRatio) / widthRatio);
      } else {
        targetHeight = 1280;
        targetWidth = Math.round((targetHeight * widthRatio) / heightRatio);
      }

      targetWidth = targetWidth % 2 === 0 ? targetWidth : targetWidth + 1;
      targetHeight = targetHeight % 2 === 0 ? targetHeight : targetHeight + 1;

      const command = ffmpeg(savedFile)
        .outputOptions(["-y"])
        .videoFilters([
          `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=increase`,
          `crop=${targetWidth}:${targetHeight}`,
        ]);

      if (isVideo) {
        command
          .videoCodec("libx264")
          .audioCodec("aac")
          .outputOptions(["-preset", "fast", "-crf", "23"])
          .format("mp4");
      } else {
        command.format("mjpeg").outputOptions(["-q:v", "2"]);
      }

      command
        .save(outputPath)
        .on("end", async () => {
          try {
            if (isVideo) {
              await message.sendMessage(fs.readFileSync(outputPath), "video", {
                quoted: message.quoted,
                caption: `_Resized to ${input} aspect ratio (${targetWidth}x${targetHeight})_`,
              });
            } else {
              await message.sendMessage(fs.readFileSync(outputPath), "image", {
                quoted: message.quoted,
                caption: `_Resized to ${input} aspect ratio (${targetWidth}x${targetHeight})_`,
              });
            }

            fs.unlinkSync(savedFile);
            fs.unlinkSync(outputPath);

            await message.edit(
              `_Aspect ratio change to ${input} completed ✅_`,
              message.jid,
              processingMsg.key
            );
          } catch (e) {
            console.error("Send error:", e);
            await message.send("_Processed successfully but failed to send_");
          }
        })
        .on("error", (err) => {
          console.error("FFmpeg resize error:", err);
          message.send(
            "_Failed to resize media. Please check aspect ratio and try again_"
          );
          try {
            fs.unlinkSync(savedFile);
            if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
          } catch (e) {}
        });
    } catch (error) {
      console.error("Resize error:", error);
      await message.send("_Failed to process media for resizing_");
    }
  }
);

Module(
  {
    pattern: "compress ?(.*)",
    use: "edit",
    desc: "Compress video/image by percentage. Usage: .compress 50 (50% compression), .compress 80 (80% compression)",
  },
  async (message, match) => {
    if (
      !message.reply_message ||
      (!message.reply_message.video && !message.reply_message.image)
    ) {
      return await message.sendReply(
        "_Reply to a video or image to compress it_"
      );
    }

    if (!match[1]) {
      return await message.send(
        "_Please specify compression percentage. Examples:_\n• `.compress 50` - 50% compression (moderate)\n• `.compress 70` - 70% compression (high)\n• `.compress 80` - 80% compression (very high)\n• `.compress 30` - 30% compression (light)"
      );
    }

    const compressionPercent = parseInt(match[1].trim());

    if (
      isNaN(compressionPercent) ||
      compressionPercent < 10 ||
      compressionPercent > 95
    ) {
      return await message.send(
        "_Invalid compression percentage! Use values between 10-95._"
      );
    }

    try {
      const processingMsg = await message.send(
        `_Compressing by ${compressionPercent}%..._`
      );

      const savedFile = await message.reply_message.download();
      const isVideo = message.reply_message.video;
      const outputPath = getTempPath(
        `compressed_${Date.now()}.${isVideo ? "mp4" : "jpg"}`
      );

      const command = ffmpeg(savedFile).outputOptions(["-y"]);

      if (isVideo) {
        const crf = Math.round(
          18 + ((compressionPercent - 10) * (45 - 18)) / (95 - 10)
        );

        command
          .videoCodec("libx264")
          .audioCodec("aac")
          .outputOptions([
            "-preset",
            "medium",
            "-crf",
            crf.toString(),
            "-profile:v",
            "main",
            "-level",
            "3.1",
          ])
          .format("mp4");
      } else {
        const quality = Math.round(
          2 + ((compressionPercent - 10) * (28 - 2)) / (95 - 10)
        );

        command.format("mjpeg").outputOptions(["-q:v", quality.toString()]);
      }

      command
        .save(outputPath)
        .on("end", async () => {
          try {
            const originalSize = fs.statSync(savedFile).size;
            const compressedSize = fs.statSync(outputPath).size;
            const actualReduction = Math.round(
              (1 - compressedSize / originalSize) * 100
            );

            const formatSize = (bytes) => {
              const mb = bytes / (1024 * 1024);
              return mb > 1
                ? `${mb.toFixed(1)}MB`
                : `${(bytes / 1024).toFixed(1)}KB`;
            };

            if (isVideo) {
              await message.sendMessage(fs.readFileSync(outputPath), "video", {
                quoted: message.quoted,
                caption: `_Compressed by ${actualReduction}%_\n_${formatSize(
                  originalSize
                )} → ${formatSize(compressedSize)}_`,
              });
            } else {
              await message.sendMessage(fs.readFileSync(outputPath), "image", {
                quoted: message.quoted,
                caption: `_Compressed by ${actualReduction}%_\n_${formatSize(
                  originalSize
                )} → ${formatSize(compressedSize)}_`,
              });
            }

            fs.unlinkSync(savedFile);
            fs.unlinkSync(outputPath);

            await message.edit(
              `_Compression completed ✅ (${actualReduction}% reduction)_`,
              message.jid,
              processingMsg.key
            );
          } catch (e) {
            console.error("Send error:", e);
            await message.send("_Processed successfully but failed to send_");
          }
        })
        .on("error", (err) => {
          console.error("FFmpeg compress error:", err);
          message.send("_Failed to compress media. Please try again_");
          try {
            fs.unlinkSync(savedFile);
            if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
          } catch (e) {}
        });
    } catch (error) {
      console.error("Compress error:", error);
      await message.send("_Failed to process media for compression_");
    }
  }
);
