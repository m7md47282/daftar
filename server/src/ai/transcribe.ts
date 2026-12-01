import { getSetting } from '../platform.ts';
import { fail } from '../core/errors.ts';

// Talking to the agent (phone app and website): a short recording is turned into text by OpenAI's transcription
// model, which handles Saudi and other Arabic accents far better than the phone's own recognition. The text goes back
// into the message box for the person to read before sending; nothing is stored.
const MODEL = 'gpt-4o-transcribe';
const MAX_BYTES = 8 * 1024 * 1024; // about 8 minutes of compressed speech; recordings are capped at 2 minutes in the app
// a hint of what is being said: the dialect and the words of the trade, so numbers and terms come out right
const PROMPT = 'محادثة بالعربية (لهجة سعودية وخليجية) مع محاسب عن تجارة الأقمشة: فاتورة، فاتورة ضريبية مبسطة، ضريبة القيمة المضافة، ريال، هللة، عميل، مورد، مصروف، سند قبض، سند صرف، متر، ياردة، رول، كاش، تحويل، مدى، الهيئة، زاتكا.';
const TYPES: Record<string, string> = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'm4a', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav' };

export async function transcribe(input: { data?: unknown; mime?: unknown }) {
  const mime = String(input.mime ?? '').split(';')[0].trim().toLowerCase();
  const ext = TYPES[mime];
  if (!ext) fail('صيغة التسجيل غير مدعومة', 400);
  const data = typeof input.data === 'string' ? input.data : '';
  if (!data || !/^[A-Za-z0-9+/=]+$/.test(data)) fail('التسجيل فارغ', 400);
  const audio = Buffer.from(data, 'base64');
  if (audio.length < 1000) fail('التسجيل قصير جداً — تكلّم ثم اضغط ✓', 400);
  if (audio.length > MAX_BYTES) fail('التسجيل أطول من المسموح — دقيقتان كحد أقصى', 400);

  const key = await getSetting('openai_api_key');
  if (!key) fail('تحويل الصوت إلى نص غير مفعّل على المنصة بعد', 503);
  const base = ((await getSetting('openai_base_url')) || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mime }), `voice.${ext}`);
  form.append('model', MODEL);
  form.append('language', 'ar');
  form.append('prompt', PROMPT);
  form.append('response_format', 'json');
  let res: Response;
  try { res = await fetch(`${base}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(60_000) }); }
  catch { fail('تعذّر الاتصال بخدمة تحويل الصوت — حاول مرة أخرى', 502); }
  if (!res!.ok) {
    if (res!.status === 401 || res!.status === 403) fail('مفتاح مزود الذكاء الاصطناعي غير صالح — أبلغ إدارة المنصة', 502);
    if (res!.status === 429) fail('خدمة تحويل الصوت مشغولة الآن أو نفد رصيدها — حاول بعد قليل', 503);
    fail('لم نتمكن من فهم التسجيل — حاول مرة أخرى', 502);
  }
  const j = (await res!.json().catch(() => ({}))) as { text?: string };
  const text = String(j.text ?? '').trim();
  if (!text) fail('لم أسمع كلاماً واضحاً — حاول مرة أخرى بصوت أقرب', 422);
  return { text };
}
