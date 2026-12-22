# ARD-Review Web (Vercel)

Zero-login web app for **ARD-Review**: two-stage calibrated ICLR peer review (**Harsh Critic -> Merger with 10,000-paper ICLR 2026 Anchor Calibration**) powered by `DeepSeek-V4.1-Flash`.

- **Live Demo:** https://ard-review-web.vercel.app/
- **Main Repository & CLI:** https://github.com/weathon/ARD-Review
- **Paper:** https://arxiv.org/abs/2612.19869

## Non-Stratified Benchmark & Calibration Summary

All scores below are evaluated strictly on **non-stratified** random ICLR 2026 and ICLR 2027 evaluation sets:

| Dataset | Method | LOO Pearson r | LOO Spearman ρ | Avg Score ρ / r | AUROC |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **ICLR 2026** | *Human (1 → rest mean)* | *0.187* | *0.162* | — | *0.689* |
| | Direct Review | 0.178 | 0.181 | 0.205 / 0.204 | 0.639 |
| | DeepReviewer-14B | 0.203 | 0.216 | 0.222 / 0.201 | 0.641 |
| | CSPaper | 0.281 | 0.284 | 0.323 / 0.314 | 0.696 |
| | DeepReviewer-V2 | 0.315 | 0.314\* | 0.350 / 0.349 | 0.713 |
| | CSPaper-Online¹ | 0.552\* | 0.554\* | 0.621 / 0.613 | 0.910 |
| | Ours (DeepSeek) | 0.301 | 0.301\* | 0.317 / 0.323 | 0.643 |
| | **Ours (Sonnet 4.6)** | **0.364\*** | **0.346\*** | **0.379 / 0.398** | 0.698 |
| **ICLR 2027** | *Human (1 → rest mean)* | *0.266* | *0.271* | — | *0.741* |
| | Ours (DeepSeek) | 0.261 | 0.245 | 0.274 / 0.289 | 0.629 |

*\* `p < 0.05` vs. Human (`1 → rest mean`) via paired paper-level bootstrap. Human AUROC is shown for reference without direct comparison because human scores directly enter the conference acceptance decision. ¹ CSPaper-Online is excluded from boldface due to online data leakage documented in the paper.*

**5-Fold Paper-Grouped OOF Logistic Calibration (Non-Stratified ICLR 2026):**

| Model | Logistic Fit (`a, b`) | ECE | Brier | OOF ROC-AUC | Accuracy (P ≥ 0.5) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **DeepSeek-V4.1-Flash** *(live web model)* | `0.902, -4.271` | 0.0450 | 0.2047 | 0.727 *(4× avg: 0.755)* | 68.4% |
| **Qwen4-35B-A3B** | `0.971, -5.045` | 0.0447 | 0.2049 | 0.719 *(score: 0.730)* | 68.7% |

## Architecture & Privacy
- **Zero Paper Retention:** Paper text, titles, and generated reviews are processed in-browser (`pdf.js` + `Xenova/bge-small-en-v1.5` ONNX) and streamed through stateless `/api/chat` turns; nothing is written to disk or stored in any database.
- **Anonymous Score-Only Community Pool (`api/community.js`):** When linked to a Vercel Blob store (Private), only the verified numeric score (`0–10`) from each completed review is stored as `scores/<nonce>_<score>.txt` (via HMAC-signed one-time receipt) to display total demo usage and each submission's rank among demo users.
- **Shared Daily Budget Guard (`api/budget.js`, `api/chat.js`):** Uses server-side `REVIEWER_KEY` pinned to `deepseek/deepseek-v4.1-flash-1017` (`provider: {"only": ["deepseek"], "allow_fallbacks": false}`, `reasoning: {"effort": "high"}`); clearly notifies visitors when our shared daily demo budget is reached.

## Deploy on Vercel
1. Import `weathon/ard-review-web` at [vercel.com/new](https://vercel.com/new) (Framework Preset: `Other`, Build Command: empty).
2. Add **Environment Variable** `REVIEWER_KEY` (your daily-capped OpenRouter key).
3. In Vercel Project → **Storage → Create Database → Blob** (Private) and connect it to this project (auto-injects `BLOB_STORE_ID` via OIDC or `BLOB_READ_WRITE_TOKEN`).
4. **Redeploy** so the Serverless Functions pick up the Blob environment variables.
