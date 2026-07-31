const BASES = ["https://api.minimax.io", "https://api.minimaxi.com"];

export async function synthesize(rawText, { voiceIntent = {} } = {}) {
  const apiKey = process.env.MINIMAX_API_KEY;
  const voiceId = process.env.PERSONA_VOICE_ID || process.env.MINIMAX_VOICE_ID;
  if (!apiKey || !voiceId) throw new Error("MiniMax 配置不全：需要 MINIMAX_API_KEY / PERSONA_VOICE_ID");

  const text = sanitize(rawText);
  if (!text) throw new Error("这条消息没有可朗读的文字");
  const presentation = normalizeVoiceIntent(voiceIntent);
  const voiceSetting = {
    voice_id: voiceId,
    speed: paceToSpeed(presentation.pace),
    vol: intensityToVolume(presentation.intensity),
    pitch: 0,
  };
  if (presentation.emotion !== "auto") voiceSetting.emotion = presentation.emotion;

  const payload = {
    model: process.env.MINIMAX_TTS_MODEL || "speech-2.8-hd",
    text,
    stream: false,
    language_boost: "Chinese",
    output_format: "hex",
    voice_setting: voiceSetting,
    audio_setting: { sample_rate: 32000, bitrate: 128000, format: "mp3", channel: 1 },
    aigc_watermark: false,
  };

  let lastError = null;
  for (const base of BASES) {
    try {
      const response = await fetch(`${base}/v1/t2a_v2`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || (data.base_resp && data.base_resp.status_code !== 0)) {
        throw new Error(`MiniMax 返回错误:${response.status} ${data.base_resp?.status_msg ?? ""}`.trim());
      }
      const hex = data.data?.audio;
      if (!hex) throw new Error("MiniMax 响应里没有音频数据");
      return {
        audio: Buffer.from(hex, "hex"),
        presentation: {
          ...presentation,
          speed: voiceSetting.speed,
          volume: voiceSetting.vol,
          providerEmotion: voiceSetting.emotion || "auto",
        },
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function sanitize(value) {
  return String(value || "")
    .replace(/\[[^\]]{1,16}\]/g, "")
    .trim();
}

function normalizeVoiceIntent(value = {}) {
  const emotion = ["auto", "happy", "sad", "angry", "calm"].includes(value.emotion) ? value.emotion : "auto";
  const intensity = ["low", "medium", "high"].includes(value.intensity) ? value.intensity : "medium";
  const pace = ["slow", "natural", "fast"].includes(value.pace) ? value.pace : "natural";
  return {
    feeling: String(value.feeling || "").trim().slice(0, 120),
    emotion,
    intensity,
    pace,
    pauses: String(value.pauses || "").trim().slice(0, 120),
    ending: String(value.ending || "").trim().slice(0, 120),
  };
}

function paceToSpeed(pace) {
  if (pace === "slow") return 0.92;
  if (pace === "fast") return 1.08;
  return 1;
}

function intensityToVolume(intensity) {
  if (intensity === "low") return 0.9;
  if (intensity === "high") return 1.08;
  return 1;
}
