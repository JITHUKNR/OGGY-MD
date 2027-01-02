const { Module } = require("../main");
const fs = require("fs");
const ffmpeg = require("fluent-ffmpeg");
const { randomBytes } = require("node:crypto");
const config = require("../config");
const { sticker, addExif } = require("./utils");
const helpers = require("../core/helpers");
const { getTempPath } = helpers;

const MAX_STICKER_SEC = 10;
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const AUDIO_MIME = "audio/ogg; codecs=opus";

// Safe Baileys loader for both v6 and v7
async function getBaileys() {
  if (typeof helpers.loadBaileys === "function") {
    return await helpers.loadBaileys();
  }
  try {
    return require("@whiskeysockets/baileys");
  } catch {
    return require("baileys");
  }
}

// Run ffmpeg promise helper
function runFfmpeg(cmd, outPath) {
  return new Promise((resolve, reject) => {
    cmd
      .outputOptions(["-y"])
      .save(outPath)
      .on("end", () => resolve(outPath))
      .on("error", reject);
  });
}

// Patch WAProto once for Sound Stickers (fields 26 & 134)
function patchAudioStickerProto(proto) {
  const Msg = proto && proto.Message;
  const StickerMsg = Msg && Msg.StickerMessage;
  const AudioMsg = Msg && Msg.AudioMessage;
  const FutureProofMsg = Msg && Msg.FutureProofMessage;

  if (!Msg || !StickerMsg || !AudioMsg || !FutureProofMsg) return false;
  if (Msg.__audioStickerPatched) return true;

  const origStickerEncode = StickerMsg.encode.bind(StickerMsg);
  StickerMsg.encode = function (message, writer) {
    writer = origStickerEncode(message, writer);
    if (message && message.audioMessage != null) {
      AudioMsg.encode(message.audioMessage, writer.uint32(210).fork()).ldelim();
    }
    return writer;
  };

  const origStickerFromObject = StickerMsg.fromObject.bind(StickerMsg);
  StickerMsg.fromObject = function (object) {
    const msg = origStickerFromObject(object);
    if (object && object.audioMessage != null) {
      msg.audioMessage = AudioMsg.fromObject(object.audioMessage);
    }
    return msg;
  };

  const origMsgEncode = Msg.encode.bind(Msg);
  Msg.encode = function (message, writer) {
    writer = origMsgEncode(message, writer);
    if (message && message.audioStickerMessage != null) {
      FutureProofMsg.encode(
        message.audioStickerMessage,
        writer.uint32(1074).fork()
      ).ldelim();
    }
    return writer;
  };

  const origMsgFromObject = Msg.fromObject.bind(Msg);
  Msg.fromObject = function (object) {
    const msg = origMsgFromObject(object);
    if (object && object.audioStickerMessage != null) {
      msg.audioStickerMessage = FutureProofMsg.fromObject(
        object.audioStickerMessage
      );
    }
    return msg;
  };

  Msg.__audioStickerPatched = true;
  return true;
}

function isAnimatedWebp(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (buffer.toString("ascii", 0, 4) !== "RIFF") return false;
  if (buffer.toString("ascii", 8, 12) !== "WEBP") return false;
  let offset = 12;
  while (offset < buffer.length - 8) {
    const chunk = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (chunk === "VP8X" && buffer[offset + 8] & 0x02) return true;
    if (chunk === "ANIM" || chunk === "ANMF") return true;
    offset += 8 + size + (size % 2);
  }
  return false;
}

const stickerExif = (message) => {
  const sData = config.STICKER_DATA || "";
  const parts = sData.includes(";") ? sData.split(";") : [];
  return {
    author: parts[1] || "",
    packname: parts[0] || message.senderName || "OGGY-MD",
    categories: parts[2] || "🔊",
    android: "https://github.com/souravkl11/Raganork-md/",
    ios: "https://github.com/souravkl11/Raganork-md/",
  };
};

async function withExif(media, exif) {
  const out = await addExif(media, exif);
  if (Buffer.isBuffer(out)) return out;
  try {
    return fs.readFileSync(out);
  } finally {
    if (out !== media && fs.existsSync(out)) fs.unlinkSync(out);
  }
}

const MAX_ANIM_WEBP_BYTES = 480 * 1024;
const VIDEO_WEBP_PROFILES = [
  { duration: 5, size: 512, fps: 12, q: 50 },
  { duration: 5, size: 512, fps: 10, q: 35 },
  { duration: 4, size: 384, fps: 10, q: 30 },
  { duration: 3, size: 320, fps: 8, q: 25 },
  { duration: 2, size: 256, fps: 6, q: 20 },
];

async function encodeVideoSticker(file) {
  const outPath = getTempPath(`saudio_stk_${Date.now()}.webp`);
  let lastErr = null;
  for (const p of VIDEO_WEBP_PROFILES) {
    try {
      await runFfmpeg(
        ffmpeg(file)
          .setStartTime(0)
          .setDuration(p.duration)
          .videoFilters([
            `scale=${p.size}:${p.size}:flags=lanczos:force_original_aspect_ratio=decrease`,
            `pad=${p.size}:${p.size}:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
            "format=yuva420p",
            `fps=${p.fps}`,
          ])
          .outputOptions([
            "-vcodec",
            "libwebp",
            "-lossless",
            "0",
            "-compression_level",
            "4",
            "-q:v",
            String(p.q),
            "-loop",
            "0",
            "-preset",
            "default",
            "-an",
            "-f",
            "webp",
          ]),
        outPath
      );
      const bytes = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
      console.log(
        `saudio video sticker (${p.size}px ${p.fps}fps q${p.q} ${p.duration}s): ${Math.round(bytes / 1024)}KB`
      );
      if (bytes > 0 && bytes <= MAX_ANIM_WEBP_BYTES) return outPath;
    } catch (err) {
      lastErr = err;
      console.error("saudio video sticker pass failed:", err.message);
    }
  }
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;
  throw lastErr || new Error("Video sticker conversion failed");
}

async function toStickerBuffer(file, kind, exif) {
  const webp =
    kind === "video"
      ? await encodeVideoSticker(file)
      : await sticker(file, "image");
  try {
    return await withExif(webp, exif);
  } finally {
    if (fs.existsSync(webp)) fs.unlinkSync(webp);
  }
}

async function generateWaveform(oggPath) {
  const pcmPath = getTempPath(`saudio_${Date.now()}.pcm`);
  try {
    await runFfmpeg(
      ffmpeg(oggPath).audioChannels(1).audioFrequency(8000).format("s16le"),
      pcmPath
    );
    const pcmBuf = fs.readFileSync(pcmPath);
    const totalSamples = Math.floor(pcmBuf.length / 2);
    const bars = 64;
    if (totalSamples < bars) return Buffer.alloc(bars, 10);

    const blockSize = Math.floor(totalSamples / bars);
    const raw = [];
    let maxVal = 0;
    for (let i = 0; i < bars; i++) {
      let sum = 0;
      const start = i * blockSize;
      for (let j = 0; j < blockSize; j++) {
        sum += Math.abs(pcmBuf.readInt16LE((start + j) * 2));
      }
      const avg = sum / blockSize;
      if (avg > maxVal) maxVal = avg;
      raw.push(avg);
    }
    const multiplier = maxVal > 0 ? 100 / maxVal : 1;
    return Buffer.from(
      raw.map((v) => Math.min(100, Math.floor(v * multiplier)))
    );
  } catch (_) {
    return Buffer.alloc(64, 15);
  } finally {
    if (fs.existsSync(pcmPath)) fs.unlinkSync(pcmPath);
  }
}

async function extractAudio(inputFile, secondsHint) {
  const oggPath = getTempPath(`saudio_${Date.now()}.ogg`);
  try {
    await runFfmpeg(
      ffmpeg(inputFile)
        .noVideo()
        .outputOptions([
          "-t",
          String(MAX_STICKER_SEC),
          "-ar",
          "16000",
          "-ac",
          "1",
          "-c:a",
          "libopus",
          "-b:a",
          "32k",
          "-vbr",
          "on",
          "-compression_level",
          "10",
          "-frame_duration",
          "20",
          "-application",
          "voip",
          "-avoid_negative_ts",
          "make_zero",
        ])
        .format("ogg"),
      oggPath
    );
    const buffer = fs.readFileSync(oggPath);
    if (!buffer.length) throw new Error("NO_AUDIO_STREAM");
    const waveform = await generateWaveform(oggPath);
    return {
      buffer,
      seconds: Math.min(
        MAX_STICKER_SEC,
        Math.max(1, Math.ceil(secondsHint || MAX_STICKER_SEC))
      ),
      waveform,
    };
  } finally {
    if (fs.existsSync(oggPath)) fs.unlinkSync(oggPath);
  }
}

const isVisualKind = (kind) =>
  kind === "image" || kind === "video" || kind === "sticker";
const isAudioKind = (kind) => kind === "audio";

function ownMedia(message) {
  const m = message.data && message.data.message;
  if (!m) return null;
  if (m.imageMessage) return { kind: "image", source: message, seconds: 0 };
  if (m.videoMessage || m.ptvMessage) {
    const v = m.videoMessage || m.ptvMessage;
    return { kind: "video", source: message, seconds: v.seconds || 0 };
  }
  if (m.audioMessage)
    return {
      kind: "audio",
      source: message,
      seconds: m.audioMessage.seconds || 0,
    };
  if (m.stickerMessage)
    return { kind: "sticker", source: message, seconds: 0 };
  return null;
}

function replyMedia(message) {
  const r = message.reply_message;
  if (!r) return null;
  if (r.image) return { kind: "image", source: r, seconds: r.seconds || 0 };
  if (r.video) return { kind: "video", source: r, seconds: r.seconds || 0 };
  if (r.audio) return { kind: "audio", source: r, seconds: r.seconds || 0 };
  if (r.sticker) return { kind: "sticker", source: r, seconds: 0 };
  return null;
}

Module(
  {
    pattern: "saudio ?(.*)",
    desc: "Video / photo + audio to real sound sticker (experimental)",
    usage: "saudio (reply to video, or photo + audio) | saudio direct",
    use: "edit",
  },
  async (message, match) => {
    const directMode = (match[1] || "").toLowerCase().includes("direct");
    const own = ownMedia(message);
    const rep = replyMedia(message);

    let visual = null;
    let audio = null;

    if (own && rep) {
      if (isVisualKind(own.kind) && isAudioKind(rep.kind)) {
        visual = own;
        audio = rep;
      } else if (isAudioKind(own.kind) && isVisualKind(rep.kind)) {
        visual = rep;
        audio = own;
      } else if (rep.kind === "video") {
        visual = rep;
        audio = rep;
      } else if (own.kind === "video") {
        visual = own;
        audio = own;
      }
    } else if (rep && rep.kind === "video") {
      visual = rep;
      audio = rep;
    } else if (own && own.kind === "video") {
      visual = own;
      audio = own;
    }

    if (!visual || !audio) {
      return await message.sendReply(
        "_How to use saudio:_\n" +
          "1. Reply `saudio` to a video with sound\n" +
          "2. Send a photo/video with caption `saudio` while replying to an audio/voice note\n" +
          "3. Send an audio with caption `saudio` while replying to a photo/video/sticker"
      );
    }

    let visualFile = null;
    let audioFile = null;

    try {
      if (visual.source === audio.source) {
        visualFile = await visual.source.download();
        audioFile = visualFile;
      } else {
        visualFile = await visual.source.download();
        audioFile = await audio.source.download();
      }

      if (!visualFile || !audioFile) {
        return await message.sendReply("_Failed to download media!_");
      }

      if (
        fs.statSync(visualFile).size > MAX_INPUT_BYTES ||
        fs.statSync(audioFile).size > MAX_INPUT_BYTES
      ) {
        return await message.sendReply("_File too large, max 20 MB_");
      }

      const client = message.client;
      const jid = message.jid;
      const baileys = await getBaileys();
      const { proto, generateWAMessageFromContent, prepareWAMessageMedia } =
        baileys;

      if (!patchAudioStickerProto(proto)) {
        return await message.sendReply(
          "_Sound stickers not supported by this Baileys version_"
        );
      }

      const webp = await toStickerBuffer(
        visualFile,
        visual.kind,
        stickerExif(message)
      );

      let ogg = null;
      try {
        ogg = await extractAudio(audioFile, audio.seconds);
      } catch (_) {
        ogg = null;
      }

      if (!ogg || !ogg.buffer.length) {
        return await message.sendReply("_No audio in this video / audio_");
      }

      const opts = { upload: client.waUploadToServer };
      const stickerMedia = await prepareWAMessageMedia({ sticker: webp }, opts);
      const soundMedia = await prepareWAMessageMedia(
        { audio: ogg.buffer, mimetype: AUDIO_MIME, ptt: true },
        opts
      );

      const stickerMessage = stickerMedia.stickerMessage;
      const audioMessage = soundMedia.audioMessage;

      if (!stickerMessage || !audioMessage) {
        return await message.sendReply("_Could not prepare sticker or audio_");
      }

      audioMessage.mimetype = AUDIO_MIME;
      audioMessage.ptt = true;
      audioMessage.seconds = ogg.seconds;
      if (!audioMessage.waveform || !audioMessage.waveform.length) {
        audioMessage.waveform = ogg.waveform;
      }

      stickerMessage.width = 512;
      stickerMessage.height = 512;
      stickerMessage.isAnimated = isAnimatedWebp(webp);
      stickerMessage.isLottie = false;
      stickerMessage.audioMessage = audioMessage;

      const content = directMode
        ? {
            messageContextInfo: { messageSecret: randomBytes(32) },
            stickerMessage,
          }
        : {
            messageContextInfo: { messageSecret: randomBytes(32) },
            audioStickerMessage: { message: { stickerMessage } },
          };

      const msg = generateWAMessageFromContent(jid, content, {
        userJid: client.user && client.user.id,
      });

      await client.relayMessage(jid, msg.message, { messageId: msg.key.id });
    } catch (err) {
      console.error("saudio error:", err);
      await message.sendReply(`_Sound sticker failed:_ ${err.message}`);
    } finally {
      try {
        if (visualFile && fs.existsSync(visualFile)) fs.unlinkSync(visualFile);
        if (audioFile && audioFile !== visualFile && fs.existsSync(audioFile)) {
          fs.unlinkSync(audioFile);
        }
      } catch (_) {}
    }
  }
);
