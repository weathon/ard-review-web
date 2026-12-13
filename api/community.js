import crypto from "node:crypto";

const SCORES_KEY = "ard_review:scores:v1";

/** Resolve Upstash Redis REST credentials from either Upstash or Vercel KV env naming. */
function getRedisConfig() {
  const url = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "").trim().replace(/\/+$/, "");
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "").trim();
  if (!url || !token) return null;
  return { url, token };
}

/** Run an array of Redis commands atomically via Upstash REST /pipeline. */
async function redisPipeline(cfg, commands) {
  const resp = await fetch(`${cfg.url}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(commands),
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Upstash HTTP ${resp.status}: ${txt.slice(0, 200)}`);
  }
  return await resp.json();
}

/** Parse numeric score list from Redis LRANGE result. */
function parseScoreList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const scores = [];
  for (const item of rawList) {
    const val = Number(item);
    if (Number.isFinite(val) && val >= 0 && val <= 10) {
      scores.push(val);
    }
  }
  return scores;
}

/** GET returns anonymous community score pool; POST records one verified numeric score only (zero paper/review data). */
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const cfg = getRedisConfig();
  if (!cfg) {
    return res.status(200).json({ configured: false, count: 0, scores: [] });
  }

  if (req.method === "GET") {
    try {
      const results = await redisPipeline(cfg, [["LRANGE", SCORES_KEY, 0, -1]]);
      const scores = parseScoreList(results?.[0]?.result);
      return res.status(200).json({ configured: true, count: scores.length, scores });
    } catch (err) {
      return res.status(502).json({ configured: true, error: err.message });
    }
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  // Same-origin check matching api/chat.js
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

  const secret = (process.env.REVIEWER_KEY || "").trim();
  if (!secret) {
    return res.status(500).json({ error: "Server signing key not configured." });
  }

  let body = {};
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  } catch (_) {
    return res.status(400).json({ error: "Invalid JSON body." });
  }

  const receipt = body.receipt;
  if (!receipt || typeof receipt !== "object") {
    return res.status(400).json({ error: "Missing score receipt." });
  }

  const score = Number(receipt.score);
  const nonce = String(receipt.nonce || "");
  const exp = Number(receipt.exp);
  const sig = String(receipt.sig || "");

  if (!Number.isFinite(score) || score < 0 || score > 10 || !/^[a-f0-9]{16,64}$/.test(nonce) || !Number.isFinite(exp)) {
    return res.status(400).json({ error: "Invalid receipt fields." });
  }
  if (Date.now() > exp) {
    return res.status(400).json({ error: "Score receipt expired." });
  }

  const scoreStr = Number(score.toFixed(2)).toString();
  const expectedSig = crypto.createHmac("sha256", secret).update(`${scoreStr}|${nonce}|${exp}`).digest("hex");
  const sigBuf = Buffer.from(sig, "utf8");
  const expBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return res.status(403).json({ error: "Invalid receipt signature." });
  }

  try {
    // Ensure each completed review receipt can only be appended once
    const lockRes = await redisPipeline(cfg, [["SET", `ard_review:nonce:${nonce}`, "1", "EX", 600, "NX"]]);
    const acquired = lockRes?.[0]?.result === "OK";

    if (acquired) {
      const pipeRes = await redisPipeline(cfg, [
        ["RPUSH", SCORES_KEY, scoreStr],
        ["LRANGE", SCORES_KEY, 0, -1],
      ]);
      const scores = parseScoreList(pipeRes?.[1]?.result);
      return res.status(200).json({ configured: true, recorded: true, count: scores.length, scores });
    }

    const readRes = await redisPipeline(cfg, [["LRANGE", SCORES_KEY, 0, -1]]);
    const scores = parseScoreList(readRes?.[0]?.result);
    return res.status(200).json({ configured: true, recorded: false, count: scores.length, scores });
  } catch (err) {
    return res.status(502).json({ configured: true, error: err.message });
  }
}
