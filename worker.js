function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}

function cleanEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function randomToken(bytes = 32) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return [...data].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendEmail(env, to, subject, text) {
  if (env.MAILJET_API_KEY && env.MAILJET_SECRET_KEY && env.MAILJET_SENDER_EMAIL) {
    const response = await fetch("https://api.mailjet.com/v3.1/send", {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${env.MAILJET_API_KEY}:${env.MAILJET_SECRET_KEY}`)}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({
        Messages: [{
          From: { Email: env.MAILJET_SENDER_EMAIL, Name: "Standards Update Monitor" },
          To: [{ Email: to }],
          Subject: subject,
          TextPart: text
        }]
      })
    });
    const result = await response.json().catch(() => ({}));
    const messageStatus = result?.Messages?.[0]?.Status;
    if (!response.ok || (messageStatus && messageStatus !== "success")) {
      throw new Error(`Mailjet API error: ${JSON.stringify(result)}`);
    }
    return result;
  }

  if (env.BREVO_API_KEY && env.BREVO_SENDER_EMAIL) {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": env.BREVO_API_KEY,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({
        sender: { name: "Standards Update Monitor", email: env.BREVO_SENDER_EMAIL },
        to: [{ email: to }],
        subject,
        textContent: text
      })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Brevo API error: ${JSON.stringify(result)}`);
    return result;
  }

  if (!env.RESEND_API_KEY) throw new Error("Email provider is not configured");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: env.MAIL_FROM || "Standards Update Monitor <onboarding@resend.dev>",
      to: [to],
      subject,
      text
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Resend API error: ${JSON.stringify(result)}`);
  return result;
}

function alertText(data) {
  return [
    `Standards Update Monitor alert: ${data.standard}`,
    data.changeDetail ? `Change: ${data.changeDetail}` : "",
    data.currentStatus ? `Status: ${data.currentStatus}${data.currentStage ? ` - Stage ${data.currentStage}` : ""}` : "",
    data.replacement ? `Replacement: ${data.replacement}` : "",
    `Detected at: ${data.detectedAt || ""}`,
    `Source: ${data.source || ""}`,
    "Review the official source before approving any change."
  ].filter(Boolean).join("\n");
}

async function startVerification(request, env) {
  if (!env.USERS) return json({ ok: false, error: "user storage is not configured" }, 500);
  const data = await request.json().catch(() => ({}));
  const email = cleanEmail(data.email);
  const installId = String(data.installId || "").slice(0, 100);
  if (!validEmail(email) || installId.length < 8) return json({ ok: false, error: "invalid email or install" }, 400);

  const pendingKey = `pending:${await sha256(`${email}:${installId}`)}`;
  const previous = await env.USERS.get(pendingKey, "json");
  const now = Date.now();
  if (previous && now - previous.createdAt < 60_000) {
    return json({ ok: false, error: "wait one minute before requesting another code" }, 429);
  }

  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
  await env.USERS.put(pendingKey, JSON.stringify({
    email,
    installId,
    codeHash: await sha256(code),
    createdAt: now,
    expiresAt: now + 10 * 60_000,
    attempts: 0
  }), { expirationTtl: 600 });

  await sendEmail(
    env,
    email,
    "Standards Update Monitor verification code",
    `Your verification code is: ${code}\n\nIt expires in 10 minutes. If you did not request it, ignore this email.`
  );
  return json({ ok: true });
}

async function verifyEmail(request, env) {
  if (!env.USERS) return json({ ok: false, error: "user storage is not configured" }, 500);
  const data = await request.json().catch(() => ({}));
  const email = cleanEmail(data.email);
  const installId = String(data.installId || "").slice(0, 100);
  const code = String(data.code || "").trim();
  if (!validEmail(email) || installId.length < 8 || !/^\d{6}$/.test(code)) {
    return json({ ok: false, error: "invalid verification data" }, 400);
  }

  const pendingKey = `pending:${await sha256(`${email}:${installId}`)}`;
  const pending = await env.USERS.get(pendingKey, "json");
  if (!pending || pending.expiresAt < Date.now()) return json({ ok: false, error: "code expired" }, 400);
  if (pending.attempts >= 5) return json({ ok: false, error: "too many attempts" }, 429);

  if (pending.codeHash !== await sha256(code)) {
    pending.attempts += 1;
    await env.USERS.put(pendingKey, JSON.stringify(pending), { expirationTtl: 600 });
    return json({ ok: false, error: "invalid code" }, 400);
  }

  const token = randomToken();
  await env.USERS.put(`token:${await sha256(token)}`, JSON.stringify({
    email,
    installId,
    createdAt: Date.now(),
    day: "",
    sentToday: 0
  }));
  await env.USERS.delete(pendingKey);
  return json({ ok: true, token, email });
}

async function publicAlert(request, env) {
  if (!env.USERS) return json({ ok: false, error: "user storage is not configured" }, 500);
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return json({ ok: false, error: "email verification required" }, 401);

  const tokenKey = `token:${await sha256(token)}`;
  const user = await env.USERS.get(tokenKey, "json");
  if (!user) return json({ ok: false, error: "invalid device token" }, 401);

  const data = await request.json().catch(() => ({}));
  if (!data.standard || String(data.standard).length > 300) return json({ ok: false, error: "missing standard" }, 400);

  const today = new Date().toISOString().slice(0, 10);
  if (user.day !== today) {
    user.day = today;
    user.sentToday = 0;
  }
  if (user.sentToday >= 50) return json({ ok: false, error: "daily email limit reached" }, 429);

  await sendEmail(env, user.email, `Standards Update Monitor alert: ${data.standard}`, alertText(data));
  user.sentToday += 1;
  await env.USERS.put(tokenKey, JSON.stringify(user));
  return json({ ok: true, email: true });
}

async function legacyAlert(request, env) {
  if (!env.ALERT_API_KEY || request.headers.get("X-API-Key") !== env.ALERT_API_KEY) {
    return json({ ok: false, error: "invalid API key" }, 401);
  }
  const data = await request.json().catch(() => ({}));
  const email = cleanEmail(data.to);
  if (!validEmail(email) || !data.standard) return json({ ok: false, error: "missing fields" }, 400);
  await sendEmail(env, email, `Standards Update Monitor alert: ${data.standard}`, alertText(data));
  return json({ ok: true, email: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return new Response("ok", { headers: { "Content-Type": "text/plain" } });
      }
      if (request.method === "POST" && url.pathname === "/v1/email/start") return await startVerification(request, env);
      if (request.method === "POST" && url.pathname === "/v1/email/verify") return await verifyEmail(request, env);
      if (request.method === "POST" && url.pathname === "/v1/alert") return await publicAlert(request, env);
      if (request.method === "POST" && url.pathname === "/alert") return await legacyAlert(request, env);
      return json({ ok: false, error: "not found" }, 404);
    } catch (error) {
      return json({ ok: false, error: error.message || "server error" }, 500);
    }
  }
};
