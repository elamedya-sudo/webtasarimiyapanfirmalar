import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

const services = new Set([
  'Next.js & Headless Web Geliştirme',
  'Kurumsal Dijital Kimlik Tasarımı',
  'SEO & GEO Mühendisliği',
  'Google Ads & Dijital Pazarlama',
  'E-Ticaret & Özel Dönüşüm Çözümleri',
  'Özel SaaS & CRM Yazılımları',
]);

const hosts = new Set(['www.webtasarimiyapanfirmalar.com', 'webtasarimiyapanfirmalar.com']);
const fail = (status: number, error: string) =>
  NextResponse.json({ success: false, error }, { status });

function escapeHtml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const windowMs = 600_000;
const lifetime = 3600_000;
const attempts = new Map<string, number[]>();
const used = new Map<string, number>();
let cleanup = 0;

function signature(value: string) {
  const key = process.env.CONTACT_SIGNING_SECRET || process.env.RESEND_API_KEY;
  if (!key) throw new Error('Missing server configuration');
  return createHmac('sha256', key).update('contact-v1:' + value).digest('hex');
}

function client(request: Request) {
  const ip = request.headers.get('x-real-ip') || request.headers.get('x-forwarded-for')?.split(',')[0];
  return signature('ip:' + (ip?.trim() || 'local'));
}

export function GET(request: Request) {
  const value = Date.now() + '.' + randomUUID();
  const token = value + '.' + signature(value + ':' + client(request));
  return NextResponse.json({ token }, { headers: { 'Cache-Control': 'private, no-store' } });
}

function accept(token: unknown, ip: string) {
  if (typeof token !== 'string' || !/^\d{13}\.[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(token)) return false;
  const [time, nonce, mac] = token.split('.');
  const now = Date.now();
  const age = now - Number(time);
  if (age < 1800 || age > lifetime || !mac) return false;
  const expected = signature(time + '.' + nonce + ':' + ip);
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return false;

  // Local to this function instance. Resend also deduplicates by nonce across instances.
  if (now >= cleanup) {
    for (const [key, expiry] of used) if (expiry <= now) used.delete(key);
    for (const [key, times] of attempts) if (times[times.length - 1] <= now - windowMs) attempts.delete(key);
    cleanup = now + 60_000;
  }
  if (used.has(nonce)) return false;
  const times = (attempts.get(ip) || []).filter(t => t > now - windowMs);
  if (times.length >= 3 || used.size >= 50000) return 'limited';
  attempts.set(ip, [...times, now]);
  used.set(nonce, Number(time) + lifetime);
  return nonce;
}

export async function POST(request: Request) {
  try {
    const host = new URL(request.url).hostname;
    const source = new URL(request.url);
    if ((process.env.VERCEL_ENV === 'production' && !hosts.has(host)) ||
        request.headers.get('origin') !== source.origin)
      return fail(403, 'Lütfen formu sitemizden gönderin.');
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json')
      return fail(415, 'Geçersiz form biçimi.');
    if (Number(request.headers.get('content-length')) > 24576)
      return fail(413, 'Mesajınız çok uzun.');
    const raw = await request.text();
    if (raw.length > 24576) return fail(413, 'Mesajınız çok uzun.');
    let body;
    try { body = JSON.parse(raw); } catch { return fail(400, 'Geçersiz form.'); }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return fail(400, 'Geçersiz form.');
    if (body.website !== '') return fail(400, 'Formu yenileyip tekrar deneyin.');
    const keys = ['name', 'company', 'phone', 'email', 'service', 'message'];
    if (keys.some(k => typeof body[k] !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body[k]) ||
        (k !== 'message' && /[\r\n]/.test(body[k]))))
      return fail(400, 'Lütfen form alanlarını kontrol edin.');
    const fields = keys.map((k): string => body[k].trim());
    const [person, firm, tel, email, selected, note] = fields;
    if (!/\p{L}/u.test(person) || person.length > 100 || firm.length > 150 ||
        /https?:\/\/|www\.|@|[<>]/i.test(person + ' ' + firm) || !services.has(selected))
      return fail(400, 'Ad, firma ve hizmet alanlarını kontrol edin.');
    if (!/^\+?[\d ().-]{7,32}$/.test(tel) || !/^\d{7,15}$/.test(tel.replace(/\D/g, '')))
      return fail(400, 'Telefon numaranızı kontrol edin.');
    if (email.length > 254 || !/^[a-z0-9_+.'%-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email))
      return fail(400, 'E-posta adresinizi kontrol edin.');
    if (!note || note.length > 4000 || (note.match(/https?:\/\//gi)?.length ?? 0) > 3)
      return fail(400, 'Mesajınız 1–4000 karakter ve en fazla 3 bağlantı içerebilir.');
    const nonce = accept(body.token, client(request));
    if (nonce === 'limited') return fail(429, 'Lütfen 10 dakika sonra tekrar deneyin.');
    if (!nonce)
      return fail(403, 'Güvenlik kontrolünü yenileyip tekrar deneyin.');
    const [name, company, phone, , service, message] = fields.map(escapeHtml);

    // 1. SİZE GELECEK OLA BİLDİRİM MAİLİ (Admin Bildirimi)
    const adminRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Idempotency-Key': 'contact-admin-' + nonce,
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'Ela Teknoloji Web Talep <info@webtasarimiyapanfirmalar.com>',
        to: 'elamedya@gmail.com',
        subject: `🔥 Yeni Proje Talebi: ${firm} - ${person}`,
        html: `
          <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; border: 1px solid #ddd; padding: 20px; border-radius: 10px;">
            <h2 style="color: #933c81;">Yeni Bir Mühendislik Talebi Geldi!</h2>
            <p>Web sitenizdeki teklif formundan yeni bir talep bırakıldı. Detaylar aşağıdadır:</p>
            <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;" />
            <ul style="list-style: none; padding: 0; line-height: 1.8;">
              <li><strong>Müşteri Adı:</strong> ${name}</li>
              <li><strong>Firma Adı:</strong> ${company}</li>
              <li><strong>Telefon:</strong> ${phone}</li>
              <li><strong>E-Posta:</strong> ${escapeHtml(email)}</li>
              <li><strong>İlgilendiği Hizmet:</strong> ${service}</li>
            </ul>
            <div style="background-color: #f9f9f9; padding: 15px; border-left: 4px solid #df6e32; margin-top: 20px;">
              <strong>Proje Detayları/Mesaj:</strong><br/>
              ${message}
            </div>
          </div>
        `
      })
    });

    if (!adminRes.ok) {
      throw new Error('Yönetici maili gönderilemedi.');
    }

    // 2. MÜŞTERİYE GİDECEK OLAN OTOMATİK YANIT MAİLİ
    const customerRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Idempotency-Key': 'contact-reply-' + nonce,
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'Ela Teknoloji <info@webtasarimiyapanfirmalar.com>',
        to: email,
        subject: `Talebiniz Alındı - Ela Teknoloji`,
        html: `
          <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eaeaea; padding: 30px; border-radius: 8px; background-color: #ffffff;">
            <div style="text-align: center; margin-bottom: 20px;">
              <img src="https://www.websitesiyapanfirmalar.net/wp-content/uploads/2025/12/logo.png" alt="Ela Teknoloji Logo" style="max-width: 200px; height: auto;" />
            </div>
            
            <h2 style="color: #2c3e50; text-align: center; font-size: 24px; margin-bottom: 20px;">Talebiniz Bize Ulaştı!</h2>
            
            <p style="font-size: 16px; line-height: 1.6; color: #555;">Merhaba <strong>${name}</strong>,</p>
            <p style="font-size: 16px; line-height: 1.6; color: #555;"><strong>${service}</strong> hizmetimiz ile ilgili iletmiş olduğunuz talebinizi başarıyla teslim aldık. Ekibimiz proje detaylarınızı inceleyerek en kısa sürede sizinle iletişime geçecektir.</p>
            <p style="font-size: 16px; line-height: 1.6; color: #555;">Bizi tercih ettiğiniz için teşekkür ederiz.</p>
            
            <hr style="border: none; border-top: 1px solid #eaeaea; margin: 30px 0;" />
            
            <div style="font-size: 14px; color: #7f8c8d; line-height: 1.8;">
              <strong>Ela Teknoloji ve Tasarım</strong><br/>
              📍 Küçükbakkalköy Mh. Kayışdağı Cd. Ali Ay Sk. No: 3/1 Orkide Apt. Ataşehir - İSTANBUL<br/>
              📞 +90 (216) 576 58 26<br/>
              📱 WhatsApp: (850) 302 84 76<br/>
              ✉️ elamedya@gmail.com
            </div>
          </div>
        `
      })
    });

    if (!customerRes.ok) {
      console.error("Müşteri yanıt maili gönderilemedi. DNS yayılımı bekleniyor olabilir.");
    }

    return NextResponse.json({ success: true, message: 'İşlem başarıyla tamamlandı.' });
  } catch (error) {
    console.error("Sistem Hatası:", error);
    return NextResponse.json({ success: false, error: 'İşlem tamamlanamadı.' }, { status: 500 });
  }
}
