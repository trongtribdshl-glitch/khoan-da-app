// api/tts.js — Vercel Serverless Function: đọc cảnh báo bằng giọng tiếng Việt của Google Dịch (miễn phí, không cần key)
// Nhận { text, region } (giữ nguyên như trước để không phải sửa index.html) và trả về một file audio/mpeg.
// Lưu ý: đây là đường dẫn đọc của Google Dịch, không phải API chính thức, nên Google có thể đổi hoặc giới hạn bất cứ lúc nào.
// Google Dịch chỉ có một giọng tiếng Việt, nên "region" được nhận nhưng không đổi giọng.

const TTS = 'https://translate.google.com/translate_tts';
const MAX_TEXT = 3000;     // tổng số ký tự nhận
const MAX_PART = 180;      // mỗi đoạn gửi Google dưới 180 ký tự
const PARALLEL = 6;        // tải cùng lúc bao nhiêu đoạn
const TIMEOUT = 4000;      // mỗi lần tải tối đa 4 giây
const RETRIES = 2;         // thử lại mỗi đoạn tối đa 2 lần
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  'Referer': 'https://translate.google.com/',
  'Accept': 'audio/mpeg,audio/*;q=0.9,*/*;q=0.5'
};

// Bộ nhớ tạm trong lúc máy chủ còn chạy: cùng nội dung thì trả ngay
const cache = new Map();
const CACHE_MAX = 40;

// 1. Cắt thành từng câu ngắn: theo dấu câu, rồi dấu phẩy, rồi theo từ
function split(text) {
  const out = [];
  const push = s => { s = s.trim(); if (s && /[\p{L}\p{N}]/u.test(s)) out.push(s); };
  for (const sentence of text.split(/(?<=[.!?…;:])\s+/)) {
    if (sentence.length <= MAX_PART) { push(sentence); continue; }
    let cur = '';
    for (const piece of sentence.split(/(?<=,)\s+/)) {
      if (piece.length > MAX_PART) {
        for (const w of piece.split(/\s+/)) {
          if ((cur + ' ' + w).trim().length > MAX_PART) { push(cur); cur = w.slice(0, MAX_PART); } else cur = (cur + ' ' + w).trim();
        }
      } else if ((cur + ' ' + piece).trim().length > MAX_PART) { push(cur); cur = piece; }
      else cur = (cur + ' ' + piece).trim();
    }
    push(cur);
  }
  return out;
}

// 2. Tải MP3 của một đoạn, có hẹn giờ và thử lại
async function fetchPart(q, idx, total) {
  const url = TTS + '?ie=UTF-8&client=tw-ob&tl=vi&ttsspeed=1&total=' + total + '&idx=' + idx +
    '&textlen=' + q.length + '&q=' + encodeURIComponent(q);
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    const ctl = new AbortController();
    const tm = setTimeout(() => ctl.abort(), TIMEOUT);
    try {
      const r = await fetch(url, { headers: HEADERS, signal: ctl.signal });
      if (r.ok) {
        const b = Buffer.from(await r.arrayBuffer());
        if (b.length > 200) return b;
      }
      if (r.status === 400 || r.status === 404) break; // đoạn hỏng, thử lại cũng vô ích
    } catch (e) { /* hết giờ hoặc lỗi mạng: thử lại */ } finally { clearTimeout(tm); }
    await new Promise(ok => setTimeout(ok, 150 * (attempt + 1)));
  }
  return null;
}

// Bỏ thẻ ID3 ở đầu các đoạn sau để ghép MP3 liền mạch
function stripId3(b) {
  if (b.length > 10 && b.toString('latin1', 0, 3) === 'ID3') {
    const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
    return b.subarray(10 + size);
  }
  return b;
}

// 3. Tải song song tất cả đoạn rồi ghép theo đúng thứ tự
async function speak(text) {
  const parts = split(text);
  const bufs = new Array(parts.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < parts.length) { const i = next++; bufs[i] = await fetchPart(parts[i], i, parts.length); }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, parts.length) }, worker));
  const ok = bufs.filter(Boolean);
  return { audio: ok.length ? Buffer.concat(ok.map((b, i) => (i ? stripId3(b) : b))) : null, got: ok.length, total: parts.length };
}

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

// Chỉ nhận yêu cầu từ chính trang web này
function sameSite(req) {
  const host = req.headers && (req.headers['x-forwarded-host'] || req.headers.host);
  const from = req.headers && (req.headers.origin || req.headers.referer);
  if (!from || !host) return true;
  try { return new URL(from).host === host; } catch (e) { return false; }
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Chỉ nhận yêu cầu POST.' }); }
  if (!sameSite(req)) return res.status(403).json({ error: 'Không được phép.' });

  const body = await readBody(req);
  const text = (typeof body.text === 'string' ? body.text : '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  if (text.length < 2) return res.status(400).json({ error: 'Chưa có nội dung để đọc.' });

  let audio = cache.get(text);
  if (!audio) {
    const r = await speak(text);
    // Mọi đoạn đều lỗi: báo lỗi rõ ràng (không trả âm thanh rỗng) để trang xử lý
    if (!r.audio) return res.status(502).json({ error: 'Chưa tải được giọng đọc tiếng Việt.' });
    audio = r.audio;
    res.setHeader('X-Parts', r.got + '/' + r.total);
    if (r.got === r.total) {
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
      cache.set(text, audio);
    }
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Length', String(audio.length));
  return res.status(200).send(audio);
}

module.exports = handler;
module.exports.config = { maxDuration: 20 };
