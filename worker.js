function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}

async function sendEmail(env, data, text) {
  if (!env.RESEND_API_KEY) throw new Error("RESEND_API_KEY is not configured");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: env.MAIL_FROM || "Standards Update Monitor <onboarding@resend.dev>",
      to: [data.to],
      subject: `Standards Update Monitor alert: ${data.standard}`,
      text
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Resend API error: ${JSON.stringify(result)}`);
  return result;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return new Response("ok", { headers: { "Content-Type": "text/plain" } });
    }
    if (request.method !== "POST" || url.pathname !== "/alert") {
      return json({ ok: false, error: "not found" }, 404);
    }
    if (!env.ALERT_API_KEY || request.headers.get("X-API-Key") !== env.ALERT_API_KEY) {
      return json({ ok: false, error: "invalid API key" }, 401);
    }
    try {
      const data = await request.json();
      if (!data.to || !data.standard) {
        return json({ ok: false, error: "missing fields" }, 400);
      }
      const text = [
        `Standards Update Monitor alert: ${data.standard}`,
        data.changeDetail ? `Change: ${data.changeDetail}` : "",
        data.currentStatus ? `Status: ${data.currentStatus}${data.currentStage ? ` - Stage ${data.currentStage}` : ""}` : "",
        data.replacement ? `Replacement: ${data.replacement}` : "",
        `Detected at: ${data.detectedAt || ""}`,
        `Source: ${data.source || ""}`,
        "Review the official source before approving any change."
      ].filter(Boolean).join("\n");
      await sendEmail(env, data, text);
      return json({ ok: true, email: true });
    } catch (error) {
      return json({ ok: false, error: error.message || "server error" }, 500);
    }
  }
};
