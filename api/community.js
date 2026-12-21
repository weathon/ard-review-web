import crypto from "node:crypto";
import { list, put } from "@vercel/blob";

const SCORE_PREFIX = "scores/";
const SCORE_PATH_RE = /^scores\/[a-f0-9]{16,64}_([0-9]+(?:\.[0-9]+)?)\.txt$/;

/** Resolve Vercel Blob credentials: supports both OIDC (BLOB_STORE_ID) and legacy BLOB_READ_WRITE_TOKEN. */
function getBlobAuthOptions(req) {
  const token = (process.env.BLOB_READ_WRITE_TOKEN || "").trim();
  if (token) return { token };

  const storeId = (process.env.BLOB_STORE_ID || "").trim();
  if (!storeId) return null;

  const hdr = req.headers["x-vercel-oidc-token"];
  const oidcToken = (Array.isArray(hdr) ? hdr[0] : hdr || "").trim();
  return oidcToken ? { storeId, oidcToken } : { storeId };
}

/** Parse numeric score encoded in a blob pathname (scores/<nonce>_<score>.txt). */
function parseScoreFromPathname(pathname) {
  const match = SCORE_PATH_RE.exec(String(pathname || ""));
  if (!match) return null;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val < 0 || val > 10) return null;
  return val;
}

/** List all anonymous score blobs under scores/ in chronological order without fetching file bodies. */
async function listAllScores(authOpts) {
  const items = [];
  let cursor;
  while (true) {
    const page = await list({ prefix: SCORE_PREFIX, limit: 1000, cursor, ...authOpts });
    for (const blob of page.blobs || []) {
      const score = parseScoreFromPathname(blob.pathname);
      if (score !== null) {
        items.push({
          pathname: blob.pathname,
          score,
          ts: blob.uploadedAt ? new Date(blob.uploadedAt).getTime() : 0,
        });
      }
    }
    if (!page.hasMore || !page.cursor) break;
    cursor = page.cursor;
  }
  items.sort((a, b) => a.ts - b.ts);
  return items;
}

/** GET returns anonymous community score pool; POST records one verified numeric score only (zero paper/review data). */
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const authOpts = getBlobAuthOptions(req);
  if (!authOpts) {
    return res.status(200).json({ configured: false, count: 0, scores: [] });
  }

  if (req.method === "GET") {
    try {
      const items = await listAllScores(authOpts);
      const scores = items.map((x) => x.score);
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

  const pathname = `${SCORE_PREFIX}${nonce}_${scoreStr}.txt`;
  let recorded = false;
  try {
    await put(pathname, scoreStr, {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: false,
      contentType: "text/plain; charset=utf-8",
      ...authOpts,
    });
    recorded = true;
  } catch (err) {
    if (!/already exists/i.test(String(err?.message || ""))) {
      return res.status(502).json({ configured: true, error: err.message });
    }
  }

  try {
    const items = await listAllScores(authOpts);
    const scores = items.map((x) => x.score);
    if (recorded && !items.some((x) => x.pathname === pathname)) {
      scores.push(Number(scoreStr));
    }
    return res.status(200).json({ configured: true, recorded, count: scores.length, scores });
  } catch (err) {
    return res.status(502).json({ configured: true, error: err.message });
  }
}
