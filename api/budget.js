const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/auth/key";

/** Check whether the server-side OpenRouter daily budget still has remaining balance. */
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const apiKey = (process.env.REVIEWER_KEY || "").trim();
  if (!apiKey) {
    return res.status(500).json({ available: false, reason: "missing_key", error: "Server REVIEWER_KEY is not configured." });
  }

  try {
    const upstream = await fetch(OPENROUTER_KEY_URL, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
    });

    if (!upstream.ok) {
      const txt = await upstream.text();
      if (upstream.status === 402) {
        return res.status(200).json({ available: false, reason: "daily_limit_reached", resets_at: null });
      }
      return res.status(502).json({ available: false, reason: "upstream_error", error: txt.slice(0, 200) });
    }

    const payload = await upstream.json();
    const data = payload?.data || {};
    const effBudget = data.effective_budget || {};
    const remaining = typeof effBudget.remaining_usd === "number" ? effBudget.remaining_usd : data.limit_remaining;
    const resetsAt = effBudget.resets_at || null;
    const exhausted = typeof remaining === "number" && remaining <= 0.01;

    return res.status(200).json({
      available: !exhausted,
      reason: exhausted ? "daily_limit_reached" : "ok",
      resets_at: resetsAt,
    });
  } catch (err) {
    return res.status(502).json({ available: false, reason: "upstream_error", error: err.message });
  }
}
