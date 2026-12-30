const http = require('http');
const nodemailer = require('nodemailer');

const port = process.env.PORT || 8080;
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 587),
  secure: process.env.SMTP_SECURE === 'true',
  auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined
});

function normalizePhone(value) {
  let phone = String(value || '').replace(/[^0-9+]/g, '');
  if (phone.startsWith('+')) phone = phone.slice(1);
  if (phone.startsWith('00')) phone = phone.slice(2);
  if (phone.startsWith('0') && phone.length === 11) phone = `20${phone.slice(1)}`;
  return phone;
}

async function sendEmail(data, text) {
  if (process.env.RESEND_API_KEY) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: process.env.MAIL_FROM || 'Standards Update Monitor <onboarding@resend.dev>',
        to: [data.to],
        subject: `تنبيه تحديث محتمل: ${data.standard}`,
        text
      })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Resend API error: ${JSON.stringify(result)}`);
    return result;
  }
  return transporter.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to: data.to,
    subject: `تنبيه تحديث محتمل: ${data.standard}`,
    text
  });
}

async function sendWhatsApp(data, text) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const to = normalizePhone(data.whatsapp);
  if (!to) return { skipped: true };
  if (!token || !phoneNumberId) {
    throw new Error('WhatsApp service is not configured: set WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID');
  }

  const templateName = process.env.WHATSAPP_TEMPLATE_NAME;
  const payload = templateName
    ? {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: templateName,
          language: { code: process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'ar' },
          components: [{
            type: 'body',
            parameters: [
              { type: 'text', text: String(data.standard || '') },
              { type: 'text', text: String(data.detectedAt || '') },
              { type: 'text', text: String(data.source || '') }
            ]
          }]
        }
      }
    : {
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: text }
      };

  const response = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`WhatsApp API error: ${JSON.stringify(result)}`);
  }
  return result;
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') { res.end('ok'); return; }
  if (req.method !== 'POST' || req.url !== '/alert') { res.writeHead(404); res.end('not found'); return; }
  if (process.env.ALERT_API_KEY && req.headers['x-api-key'] !== process.env.ALERT_API_KEY) {
    res.writeHead(401, {'Content-Type':'application/json'});
    res.end(JSON.stringify({ ok: false, error: 'invalid API key' }));
    return;
  }

  let body = '';
  req.on('data', c => { body += c; if (body.length > 100000) req.destroy(); });
  req.on('end', async () => {
    try {
      const data = JSON.parse(body);
      if ((!data.to && !data.whatsapp) || !data.standard) throw new Error('missing fields');

      const text = [
        `تنبيه Standards Update Monitor: ${data.standard}`,
        data.changeDetail ? `التغيير: ${data.changeDetail}` : '',
        data.currentStatus ? `الحالة: ${data.currentStatus}${data.currentStage ? ` • Stage ${data.currentStage}` : ''}` : '',
        data.replacement ? `النسخة البديلة: ${data.replacement}` : '',
        `وقت الاكتشاف: ${data.detectedAt || ''}`,
        `المصدر: ${data.source || ''}`,
        'راجع المصدر الرسمي قبل اعتماد أي تغيير.'
      ].filter(Boolean).join('\n');

      const results = {};
      if (data.to) {
        results.email = await sendEmail(data, text);
      }
      if (data.whatsapp) {
        results.whatsapp = await sendWhatsApp(data, text);
      }

      res.writeHead(200, {'Content-Type':'application/json'});
      res.end(JSON.stringify({ ok: true, email: Boolean(results.email), whatsapp: Boolean(results.whatsapp) }));
    } catch (e) {
      res.writeHead(500, {'Content-Type':'application/json'});
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });
});

server.listen(port, () => console.log(`listening on ${port}`));
