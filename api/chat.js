import crypto from "node:crypto";

const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL_ID = "deepseek/deepseek-v4.1-flash-1017";
const ALLOWED_TOOLS = new Set(["read_file", "grep_file", "draft_review", "calibration_search"]);
const LIMIT_ERR_PATTERN = /(limit|credit|quota|insufficient|exceeded|afford|budget|payment)/i;

/** Extract a 0-10 numeric score from a completed review or extractor JSON output (no text is stored). */
function extractFinalScore(text, mode) {
  if (!text) return null;
  if (mode === "extract") {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        const sc = Number(JSON.parse(m[0]).score);
        if (Number.isFinite(sc) && sc >= 0 && sc <= 10) return sc;
      } catch (_) {}
    }
  }
  const patterns = [
    /<score>\s*([0-9]+(?:\.[0-9]+)?)\s*<\/score>/gi,
    /MY FINAL SCORE:\s*([0-9]+(?:\.[0-9]+)?)/gi,
    /\*\*Final(?:\s+Score)?:\s*([0-9]+(?:\.[0-9]+)?)/gi,
  ];
  for (const pat of patterns) {
    const matches = [...text.matchAll(pat)];
    if (matches.length > 0) {
      const val = parseFloat(matches[matches.length - 1][1]);
      if (Number.isFinite(val) && val >= 0 && val <= 10) return val;
    }
  }
  return null;
}

/** Sign a short-lived score-only receipt so /api/community records genuine reviews without storing papers. */
function signScoreReceipt(score, secret) {
  const scoreStr = Number(score.toFixed(2)).toString();
  const nonce = crypto.randomBytes(12).toString("hex");
  const exp = Date.now() + 10 * 60 * 1000;
  const sig = crypto.createHmac("sha256", secret).update(`${scoreStr}|${nonce}|${exp}`).digest("hex");
  return { score: Number(scoreStr), nonce, exp, sig };
}

/** Proxy one DeepSeek-V4.1-Flash turn using server REVIEWER_KEY. */
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  // Block cross-site third-party websites from invoking this server key directly
  const origin = req.headers.origin;
  const host = req.headers.host;
  const fwdHost = req.headers["x-forwarded-host"];
  if (origin && (host || fwdHost)) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host && originHost !== fwdHost) {
        return res.status(403).json({ error: "Forbidden origin" });
      }
    } catch (_) {
      return res.status(403).json({ error: "Invalid origin" });
    }
  }

  const apiKey = (process.env.REVIEWER_KEY || "").trim();
  if (!apiKey) {
    return res.status(500).json({ error: "Server REVIEWER_KEY is not configured." });
  }

  let body = {};
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  } catch (_) {
    return res.status(400).json({ error: "Invalid JSON request body." });
  }
  const messages = body.messages;
  const tools = body.tools;
  const mode = body.mode === "extract" ? "extract" : "review";

  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 80) {
    return res.status(400).json({ error: "Invalid messages payload." });
  }

  const upstreamPayload = {
    model: MODEL_ID,
    provider: { only: ["deepseek"], allow_fallbacks: false },
    reasoning: mode === "extract" ? { enabled: false } : { effort: "high" },
    messages,
  };

  if (Array.isArray(tools) && tools.length > 0) {
    const filteredTools = tools.filter((t) => t?.type === "function" && ALLOWED_TOOLS.has(t?.function?.name));
    if (filteredTools.length > 0) {
      upstreamPayload.tools = filteredTools;
      upstreamPayload.tool_choice = "auto";
    }
  }

  try {
    const referer = host ? `https://${host}` : "https://ard-review.vercel.app";
    const upstream = await fetch(OPENROUTER_CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": referer,
        "X-Title": "ARD-Review",
      },
      body: JSON.stringify(upstreamPayload),
    });

    const rawText = await upstream.text();
    if (!upstream.ok) {
      const isQuotaError = upstream.status === 402 || ((upstream.status === 403 || upstream.status === 429) && LIMIT_ERR_PATTERN.test(rawText));
      if (isQuotaError) {
        return res.status(402).json({
          code: "DAILY_LIMIT_REACHED",
          message: "Our site's shared daily free API budget has been reached (this is our site-wide budget, not your personal quota). Please try again tomorrow (resets daily at 00:00 UTC).",
        });
      }
      return res.status(upstream.status).json({
        code: "UPSTREAM_ERROR",
        message: rawText.slice(0, 400),
      });
    }

    try {
      const parsed = JSON.parse(rawText);
      const msg = parsed?.choices?.[0]?.message;
      const hasTools = Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0;
      if (!hasTools && typeof msg?.content === "string") {
        const sc = extractFinalScore(msg.content, mode);
        if (sc !== null) {
          parsed._score_receipt = signScoreReceipt(sc, apiKey);
        }
      }
      return res.status(200).json(parsed);
    } catch (_) {
      res.setHeader("Content-Type", "application/json");
      return res.status(200).send(rawText);
    }
  } catch (err) {
    return res.status(502).json({ code: "PROXY_ERROR", message: err.message });
  }
}
