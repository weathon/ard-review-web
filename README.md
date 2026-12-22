# ARD-Review Web (Vercel)

Zero-login web app for **ARD-Review**: two-stage calibrated ICLR peer review (**Harsh Critic -> Merger with 10,000-paper ICLR 2026 Anchor Calibration**) powered by `DeepSeek-V4.1-Flash-1214`.

- **Live Demo:** https://ard-review-web.vercel.app/
- **Main Repository & CLI:** https://github.com/weathon/ARD-Review
- **Paper:** https://arxiv.org/abs/2612.19869

## Architecture & Privacy
- **Zero Paper Retention:** Paper text, titles, and generated reviews are processed in-browser (`pdf.js` + `Xenova/bge-small-en-v1.5` ONNX) and streamed through stateless `/api/chat` turns; nothing is written to disk or stored in any database.
- **Anonymous Score-Only Community Pool (`api/community.js`):** When linked to a Vercel Blob store (Private), only the verified numeric score (`0–10`) from each completed review is stored as `scores/<nonce>_<score>.txt` (via HMAC-signed one-time receipt) to display total demo usage and each submission's rank among demo users.
- **Shared Daily Budget Guard (`api/budget.js`, `api/chat.js`):** Uses server-side `REVIEWER_KEY` pinned to `deepseek/deepseek-v4.1-flash-1214` (`provider: {"only": ["deepseek"], "allow_fallbacks": false}`, `reasoning: {"effort": "high"}`); clearly notifies visitors when our shared daily demo budget is reached.

## Deploy on Vercel
1. Import `weathon/ard-review-web` at [vercel.com/new](https://vercel.com/new) (Framework Preset: `Other`, Build Command: empty).
2. Add **Environment Variable** `REVIEWER_KEY` (your daily-capped OpenRouter key).
3. In Vercel Project → **Storage → Create Database → Blob** (Private) and connect it to this project (auto-injects `BLOB_STORE_ID` via OIDC or `BLOB_READ_WRITE_TOKEN`).
4. **Redeploy** so the Serverless Functions pick up the Blob environment variables.
