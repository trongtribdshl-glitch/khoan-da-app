// api/tts.js — Vercel Serverless Function: đọc cảnh báo bằng giọng tiếng Việt của Gemini
// Nhận { text, region: "bac"|"trung"|"nam" } và trả về file âm thanh WAV để thẻ <audio> phát trực tiếp.
// Dùng chung biến môi trường GEMINI_API_KEY. Tùy chọn: GEMINI_TTS_MODEL, GEMINI_VOICE_BAC, GEMINI_VOICE_TRUNG, GEMINI_VOICE_NAM.

const MODELS = [process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts']
  .filter((m, i, a) => a.indexOf(m) === i);
const MAX_TEXT = 1800; // ký tự: đủ cho một thẻ cảnh báo, giữ thời gian tạo giọng ngắn

// Giọng dựng sẵn của Gemini, chọn theo tính cách giọng (có thể đổi bằng biến môi trường)
const REGIONS = {
  bac: {
    voice: process.env.GEMINI_VOICE_BAC || 'Kore',
    style: 'giọng nữ miền Bắc (Hà Nội) chuẩn, truyền cảm, rõ ràng, phát âm tròn vành rõ chữ'
  },
  trung: {
    voice: process.env.GEMINI_VOICE_TRUNG || 'Sulafat',
    style: 'giọng nữ miền Trung (Huế, Đà Nẵng), ấm áp, chân thành, chậm rãi vừa phải'
  },
  nam: {
    voice: process.env.GEMINI_VOICE_NAM || 'Vindemiatrix',
    style: 'giọng nữ miền Nam (Sài Gòn), nhẹ nhàng, dễ nghe, thân thiện'
  }
};

// Bộ nhớ tạm trong lúc máy chủ còn chạy: cùng nội dung + vùng miền thì không tạo lại
const cache = new Map();
const CACHE_MAX = 30;

function readBody(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string') { try { return Promise.resolve(JSON.parse(req.body)); } catch (e) { return Promise.resolve({}); } }
  return new Promise(ok => {
    let d = '';
    req.on('data', c => { d += c; });
    req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch (e) { ok({}); } });
    req.on('error', () => ok({}));
  });
}

// Gemini trả về PCM 16-bit mono (thường 24000 Hz): thêm phần đầu WAV để trình duyệt phát được
function pcmToWav(pcm, rate, channels) {
  const h = Buffer.alloc(44);
  const byteRate = rate * channels * 2;
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(byteRate, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// Chỉ nhận yêu cầu từ chính trang web này, tránh người ngoài dùng hết lượt gọi của bạn
function sameSite(req) {
  const host = req.headers && (req.headers['x-forwarded-host'] || req.headers.host);
  const from = req.headers && (req.headers.origin || req.headers.referer);
  if (!from || !host) return true; // một số trình duyệt không gửi Origin cho cùng trang
  try { return new URL(from).host === host; } catch (e) { return false; }
}

async function callTTS(key, model, prompt, voice) {
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
      }
    })
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Chỉ nhận yêu cầu POST.' });
  }
  if (!sameSite(req)) return res.status(403).json({ error: 'Không được phép.' });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: 'Máy chủ chưa có GEMINI_API_KEY.' });

  const body = await readBody(req);
  const region = REGIONS[body.region] ? body.region : 'bac';
  const text = (typeof body.text === 'string' ? body.text : '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  if (text.length < 2) return res.status(400).json({ error: 'Chưa có nội dung để đọc.' });

  const ck = region + '|' + text;
  if (cache.has(ck)) {
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('X-Voice', REGIONS[region].voice);
    return res.status(200).send(cache.get(ck));
  }

  const R = REGIONS[region];
  const prompt = 'Hãy đọc to đoạn cảnh báo chống lừa đảo dưới đây bằng tiếng Việt, ' + R.style +
    '. Người nghe là người lớn tuổi nên đọc rõ từng chữ, tốc độ vừa phải, ngắt nghỉ rõ ràng ở mỗi dấu chấm và dấu phẩy, ' +
    'giọng bình tĩnh nhưng nghiêm túc ở những câu cảnh báo. Chỉ đọc đúng nội dung, không thêm lời nào khác:\n\n' + text;

  try {
    let out = null;
    for (const model of MODELS) {
      out = await callTTS(key, model, prompt, R.voice);
      if (out.ok || (out.status !== 404 && out.status !== 400)) break; // model không có thì thử model kế tiếp
    }
    if (!out.ok) {
      console.error('Gemini TTS error', out.status, out.j && out.j.error && out.j.error.message);
      return res.status(502).json({ error: out.status === 429 ? 'Hết lượt tạo giọng đọc, thử lại sau ít phút.' : 'Chưa tạo được giọng đọc.' });
    }
    const parts = (out.j.candidates && out.j.candidates[0] && out.j.candidates[0].content && out.j.candidates[0].content.parts) || [];
    const audio = parts.find(p => p.inlineData && p.inlineData.data);
    if (!audio) return res.status(502).json({ error: 'Gemini không trả về âm thanh.' });

    const mime = String(audio.inlineData.mimeType || '');
    const raw = Buffer.from(audio.inlineData.data, 'base64');
    let wav;
    if (/wav/i.test(mime) || raw.slice(0, 4).toString() === 'RIFF') wav = raw;
    else {
      const rate = parseInt((mime.match(/rate=(\d+)/) || [])[1], 10) || 24000;
      const ch = parseInt((mime.match(/channels=(\d+)/) || [])[1], 10) || 1;
      wav = pcmToWav(raw, rate, ch);
    }
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(ck, wav);

    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('X-Voice', R.voice);
    return res.status(200).send(wav);
  } catch (e) {
    console.error('tts failed', e);
    return res.status(502).json({ error: 'Không kết nối được máy tạo giọng đọc.' });
  }
}

module.exports = handler;
module.exports.config = { maxDuration: 60 };
