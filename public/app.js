import * as pdfjsLib from "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/+esm";
import { marked } from "https://cdn.jsdelivr.net/npm/marked@15.0.7/+esm";
import DOMPurify from "https://cdn.jsdelivr.net/npm/dompurify@3.2.4/+esm";
import { Chart, registerables } from "https://cdn.jsdelivr.net/npm/chart.js@4.4.8/+esm";

Chart.register(...registerables);
pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";

const DATASET_BASE = "https://huggingface.co/datasets/weathon/ard-review-embeddings/resolve/main/web";
const BGE_MODEL_ID = "Xenova/bge-small-en-v1.5";
const BGE_REVISION = "ea104dacec62c0de699686887e3f920caeb4f3e3";
const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
const CAL_VIRTUAL_DIR = "/calibration/iclr2026_10k";
const PAPER_VIRTUAL_PATH = "/paper/submission.txt";
const MAX_TURNS = 30;

const PAPER_ACCESS_FILE = "The paper path is provided in the user message. Use read_file to read the paper (it reads the whole file by default — do not pass start_line/end_line unless you specifically need a slice) and verify reviewer claims directly.";
const PAPER_ACCESS_CHUNKED = `The paper path is provided in the user message. The paper is NOT included inline — read it from disk in sequential chunks using read_file with start_line/end_line, and use grep_file to locate specific claims or sections.

Read the paper progressively, one chunk at a time. After each chunk, before reading the next one, pause and reason: think through what this part of the paper claims, whether the method/evidence/argument in it holds up, and note any concerns or strengths it surfaces. Build your assessment incrementally as you go — do not dump the whole paper into context and review it all at the end. Only move to the next chunk once you have thought through the current one. Choose reasonable chunk sizes (e.g. a section or a few hundred lines at a time).`;

const REVIEW_PROMPT_TEMPLATE = `Review the following paper thoroughly.

The paper was extracted from PDF by an automated parser. Treat formatting artifacts (broken equations, garbled tables, OCR errors) as parser issues, not paper flaws. The appendix and references were stripped by the parser; assume they exist in the original submission and don't flag them as missing.

Paper path: ${PAPER_VIRTUAL_PATH}. The paper is not included inline — read it from disk in chunks (read_file / grep_file), reasoning through each chunk before reading the next, following the paper-access protocol in your instructions.`;

// DOM elements
const communityPill = document.getElementById("communityPill");
const quotaPill = document.getElementById("quotaPill");
const communityWarning = document.getElementById("communityWarning");
const communityChartWrap = document.getElementById("communityChartWrap");
const dropzone = document.getElementById("dropzone");
const pdfInput = document.getElementById("pdfInput");
const fileInfo = document.getElementById("fileInfo");
const textInput = document.getElementById("textInput");
const runBtn = document.getElementById("runBtn");
const statusBanner = document.getElementById("statusBanner");
const kpiPlaceholder = document.getElementById("kpiPlaceholder");
const kpiGrid = document.getElementById("kpiGrid");
const reviewTitleBanner = document.getElementById("reviewTitleBanner");
const reviewPaperTitle = document.getElementById("reviewPaperTitle");
const reviewOutput = document.getElementById("reviewOutput");
const copyBtn = document.getElementById("copyBtn");
const downloadBtn = document.getElementById("downloadBtn");
const traceBox = document.getElementById("traceBox");
const harshBox = document.getElementById("harshBox");

// Runtime state
let quotaChecked = false;
let quotaExhausted = false;
let serverMisconfigured = false;
let quotaResetsAt = null;
let parsedPdfText = "";
let parsedPdfName = "";
let parsedPdfTitle = "";
let lastReviewedTitle = "";
let statsRef = null;
let anchorMeta = null;
let anchorVectors = null;
let anchorPreviews = null;
let anchorByFilename = null;
const shardCache = new Map();
let bgeExtractor = null;
let promptsCache = null;
let lastReviewMarkdown = "";
let chart2027 = null;
let chart2026 = null;
let chartCommunity = null;
let communityConfigured = false;
let communityError = null;
let communityScores = [];
let isRunning = false;

function setStatus(msg, kind = "") {
  statusBanner.textContent = msg;
  statusBanner.className = kind ? `status-banner ${kind}` : "status-banner";
}

function formatResetHint(isoStr) {
  if (!isoStr) return "00:00 UTC";
  try {
    const dt = new Date(isoStr);
    if (Number.isNaN(dt.getTime())) return "00:00 UTC";
    return `${dt.toLocaleString()} (00:00 UTC)`;
  } catch (_) {
    return "00:00 UTC";
  }
}

function dailyLimitMessage() {
  return `Our shared daily free demo budget has been reached (this is our site-wide budget, not your personal quota). Please try again tomorrow (resets at ${formatResetHint(quotaResetsAt)}).`;
}

function renderQuotaUI() {
  if (!quotaChecked) {
    quotaPill.textContent = "Checking shared demo budget...";
    quotaPill.className = "user-pill";
  } else if (serverMisconfigured) {
    quotaPill.textContent = "Server API Key Not Configured";
    quotaPill.className = "user-pill exhausted";
  } else if (quotaExhausted) {
    quotaPill.textContent = "Our Daily Demo Budget Reached · Try Tomorrow";
    quotaPill.className = "user-pill exhausted";
  } else {
    quotaPill.textContent = "Free Demo Budget Available · DeepSeek-V4.1-Flash";
    quotaPill.className = "user-pill ready";
  }
  updateRunButton();
}

function appendTrace(line) {
  const ts = new Date().toLocaleTimeString();
  if (traceBox.textContent === "Waiting to start...") {
    traceBox.textContent = "";
  }
  traceBox.textContent += `[${ts}] ${line}\n`;
  traceBox.scrollTop = traceBox.scrollHeight;
}

function updateRunButton() {
  if (isRunning) {
    runBtn.disabled = true;
    runBtn.textContent = "Review Running...";
    return;
  }
  if (serverMisconfigured) {
    runBtn.disabled = true;
    runBtn.textContent = "Server Not Configured";
    return;
  }
  if (quotaExhausted) {
    runBtn.disabled = true;
    runBtn.textContent = "Shared Daily Demo Budget Reached — Try Again Tomorrow";
    return;
  }
  if (!statsRef || !quotaChecked) {
    runBtn.disabled = true;
    runBtn.textContent = "Loading Reference Pools...";
    return;
  }
  runBtn.disabled = false;
  runBtn.textContent = "Run Calibrated Review";
}

async function checkDailyBudget() {
  try {
    const resp = await fetch("/api/budget", { cache: "no-store" });
    const data = await resp.json();
    quotaResetsAt = data.resets_at || null;
    if (data.available === false && data.reason === "daily_limit_reached") {
      quotaExhausted = true;
      serverMisconfigured = false;
    } else if (data.available === false && data.reason === "missing_key") {
      serverMisconfigured = true;
      quotaExhausted = false;
      quotaChecked = true;
      renderQuotaUI();
      setStatus("Server REVIEWER_KEY is not configured in Vercel Environment Variables.", "error");
      return;
    } else {
      quotaExhausted = false;
      serverMisconfigured = false;
    }
  } catch (_) {
    quotaExhausted = false;
    serverMisconfigured = false;
  }
  quotaChecked = true;
  renderQuotaUI();
  if (quotaExhausted) {
    setStatus(dailyLimitMessage(), "error");
  }
}

async function loadCommunityPool() {
  try {
    const resp = await fetch("/api/community", { cache: "no-store" });
    let data = {};
    try {
      data = await resp.json();
    } catch (_) {}
    if (!resp.ok) {
      communityConfigured = false;
      communityError = data.error || `HTTP ${resp.status}`;
      renderCommunityUI(null);
      return;
    }
    if (!data.configured) {
      communityConfigured = false;
      communityError = "Score pool storage is not configured.";
      renderCommunityUI(null);
      return;
    }
    communityConfigured = true;
    communityError = null;
    communityScores = Array.isArray(data.scores) ? data.scores : [];
    renderCommunityUI(null);
  } catch (err) {
    communityConfigured = false;
    communityError = err?.message || "Network error";
    renderCommunityUI(null);
  }
}

async function recordCommunityScore(scoreReceipt) {
  if (!scoreReceipt) return;
  try {
    const resp = await fetch("/api/community", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ receipt: scoreReceipt }),
    });
    let data = {};
    try {
      data = await resp.json();
    } catch (_) {}
    if (!resp.ok || !data.configured) {
      communityError = data.error || (!resp.ok ? `HTTP ${resp.status}` : "Score pool storage is not configured.");
      return;
    }
    communityConfigured = true;
    communityError = null;
    if (Array.isArray(data.scores)) {
      communityScores = data.scores;
    }
  } catch (err) {
    communityError = err?.message || "Network error";
  }
}

function renderCommunityUI(currentScore) {
  if (!communityConfigured || communityError) {
    communityPill.textContent = "Score Pool: Unavailable";
    communityPill.className = "user-pill warning";
    communityWarning.textContent = `Warning: Failed to connect to the live demo score pool (${communityError || "unavailable"}). You can still run reviews normally.`;
    communityWarning.classList.remove("hidden");
    communityChartWrap.classList.add("hidden");
    return;
  }
  communityWarning.classList.add("hidden");
  communityPill.textContent = `Demo Reviews: ${communityScores.length.toLocaleString()}`;
  communityPill.className = "user-pill ready";
  communityChartWrap.classList.remove("hidden");
  const binLabels = [];
  const binCounts = [];
  const binColors = [];
  for (let s = 0.0; s <= 10.0 + 1e-6; s += 0.5) {
    binLabels.push(s.toFixed(1));
    const cnt = communityScores.filter((v) => Math.abs(Math.round(v * 2) / 2 - s) <= 1e-6).length;
    binCounts.push(cnt);
    const isHit = currentScore !== null && Math.abs(Math.round(currentScore * 2) / 2 - s) < 1e-6;
    binColors.push(isHit ? "#dc2626" : "#0f766e");
  }
  const chartTitle =
    currentScore !== null
      ? `Live Demo User Score Pool — This Paper: ${currentScore.toFixed(1)}`
      : communityScores.length === 0
        ? "Live Demo User Score Pool (0 Reviews Yet)"
        : `Live Demo User Score Pool (${communityScores.length} Reviews)`;
  if (chartCommunity) chartCommunity.destroy();
  chartCommunity = new Chart(document.getElementById("chartCommunity"), {
    type: "bar",
    data: {
      labels: binLabels,
      datasets: [
        {
          label: "Demo User Score Pool",
          data: binCounts,
          backgroundColor: binColors,
          borderRadius: 4,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        title: {
          display: true,
          text: chartTitle,
        },
        legend: { display: false },
      },
      scales: {
        x: { title: { display: true, text: "Recorded Demo Score (0-10, Score-Only Anonymous Pool)" } },
        y: { title: { display: true, text: "Submissions" }, beginAtZero: true, suggestedMax: 1, ticks: { precision: 0 } },
      },
    },
  });
}

function computePoolRank(score, pool) {
  const nPool = pool.length;
  if (nPool === 0) return null;
  let nHigher = 0;
  let nTied = 0;
  let nLower = 0;
  for (const v of pool) {
    if (v > score + 1e-9) nHigher++;
    else if (Math.abs(v - score) <= 1e-9) nTied++;
    else nLower++;
  }
  const rankTop = nHigher + 1;
  const rankBot = nTied > 0 ? nHigher + nTied : nHigher + 1;
  const midPct = (100.0 * (nLower + 0.5 * nTied)) / nPool;
  const topPct = 100.0 - midPct;
  return { nPool, nHigher, nTied, nLower, rankTop, rankBot, midPct, topPct };
}

/** Heuristically extract the paper title from PDF metadata or the leading lines of extracted text. */
function extractPaperTitle(paperText, pdfMetaTitle, fallbackFilename) {
  const cleanMeta = String(pdfMetaTitle || "").trim();
  if (cleanMeta.length >= 8 && cleanMeta.length <= 220 && !/^untitled|microsoft word|\.pdf$|\.tex$|^arxiv:/i.test(cleanMeta)) {
    return cleanMeta;
  }
  const skipPattern = /^(\{\d+\}-+|under review|published as a conference|preprint|anonymous author|paper under double-blind|arxiv:|proceedings of|iclr|neurips|icml|cvpr|acl|emnlp|\d+\s*$)/i;
  const stopPattern = /^(abstract\b|1\s+introduction\b|introduction\b|keywords\b|anonymous|corresponding author)/i;
  const rawLines = String(paperText || "").slice(0, 3500).split("\n").map((l) => l.trim()).filter(Boolean);
  const titleLines = [];
  for (const line of rawLines) {
    if (skipPattern.test(line)) continue;
    if (stopPattern.test(line)) break;
    if (/@|university|institute|department|laboratory|google|meta|microsoft|openai|anthropic|\*/i.test(line)) {
      if (titleLines.length > 0) break;
      continue;
    }
    const stripped = line.replace(/^#+\s*/, "").trim();
    if (stripped.length < 3) continue;
    titleLines.push(stripped);
    if (titleLines.length >= 3 || titleLines.join(" ").length >= 140) break;
  }
  const joined = titleLines.join(" ").replace(/\s+/g, " ").trim();
  if (joined.length >= 8 && joined.length <= 240) {
    return joined;
  }
  if (fallbackFilename && fallbackFilename !== "pasted_paper.txt") {
    return fallbackFilename.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").trim();
  }
  return "Untitled Submission";
}

function resetReviewResults(reviewPlaceholderText = "Your calibrated peer review will appear here once completed.", clearTitle = true) {
  kpiGrid.classList.add("hidden");
  kpiPlaceholder.classList.remove("hidden");
  if (clearTitle) {
    reviewTitleBanner.classList.add("hidden");
    reviewPaperTitle.textContent = "";
    lastReviewedTitle = "";
  }
  lastReviewMarkdown = "";
  reviewOutput.style.color = "var(--muted)";
  reviewOutput.textContent = reviewPlaceholderText;
  copyBtn.classList.add("hidden");
  downloadBtn.classList.add("hidden");
  harshBox.classList.add("hidden");
  harshBox.innerHTML = "";
  traceBox.textContent = "Waiting to start...";
  renderCharts(null);
  renderCommunityUI(null);
}

// PDF drag & drop / parsing via pdf.js
dropzone.addEventListener("click", () => pdfInput.click());
dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("dragover");
});
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
dropzone.addEventListener("drop", async (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragover");
  const file = e.dataTransfer?.files?.[0];
  if (file) await handlePdfFile(file);
});
pdfInput.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (file) await handlePdfFile(file);
  pdfInput.value = "";
});
textInput.addEventListener("input", () => {
  if (isRunning) return;
  if (parsedPdfText) {
    parsedPdfText = "";
    parsedPdfName = "";
    parsedPdfTitle = "";
    fileInfo.textContent = "Parsed locally in your browser via pdf.js (References stripped automatically)";
  }
  if (!kpiGrid.classList.contains("hidden") || lastReviewMarkdown || !reviewTitleBanner.classList.contains("hidden")) {
    resetReviewResults();
    if (!quotaExhausted && !serverMisconfigured) {
      setStatus("Ready. Click Run Calibrated Review to start.", "ok");
    }
  }
});

async function handlePdfFile(file) {
  if (isRunning) {
    setStatus("Please wait for the current review to finish before uploading a new paper.", "error");
    return;
  }
  parsedPdfText = "";
  parsedPdfName = "";
  parsedPdfTitle = "";
  textInput.value = "";
  resetReviewResults();
  fileInfo.textContent = `Extracting text from ${file.name}...`;
  try {
    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    let pdfMetaTitle = "";
    try {
      const meta = await pdf.getMetadata();
      pdfMetaTitle = meta?.info?.Title || "";
    } catch (_) {}
    const pages = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const content = await page.getTextContent();
      let lastY = null;
      const lines = [];
      let cur = "";
      for (const item of content.items) {
        if (typeof item.str !== "string") continue;
        const y = item.transform ? item.transform[5] : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 3.5) {
          lines.push(cur);
          cur = item.str;
        } else {
          cur += (cur && !cur.endsWith(" ") && !item.str.startsWith(" ") ? " " : "") + item.str;
        }
        lastY = y;
      }
      if (cur) lines.push(cur);
      pages.push(`\n\n{${p - 1}}------------------------------------------------\n\n${lines.join("\n")}`);
    }
    let fullText = pages.join("");
    const refMatch = /\n\s*(?:References|REFERENCES)\s*\n/.exec(fullText);
    if (refMatch && refMatch.index > fullText.length * 0.35) {
      fullText = fullText.slice(0, refMatch.index).trimEnd() + "\n";
    }
    parsedPdfText = fullText;
    parsedPdfName = file.name;
    parsedPdfTitle = extractPaperTitle(fullText, pdfMetaTitle, file.name);
    fileInfo.textContent = `Loaded ${file.name} (${pdf.numPages} pages, ${fullText.length.toLocaleString()} chars extracted)`;
    if (!quotaExhausted && !serverMisconfigured) {
      setStatus("Paper loaded. Click Run Calibrated Review to start.", "ok");
    }
  } catch (err) {
    parsedPdfText = "";
    parsedPdfTitle = "";
    fileInfo.textContent = `Failed to parse PDF: ${err.message}`;
  }
}

async function loadStatsAndDrawInitialCharts() {
  try {
    const resp = await fetch(`${DATASET_BASE}/stats_ref.json`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    statsRef = await resp.json();
    renderCharts(null);
    if (quotaExhausted) {
      setStatus(dailyLimitMessage(), "error");
    } else {
      setStatus("Ready. Upload a PDF (or paste text) and click Run Calibrated Review.", "ok");
    }
  } catch (err) {
    setStatus(`Failed to load reference statistics: ${err.message}`, "error");
  }
  updateRunButton();
}

async function ensureReviewAssetsLoaded() {
  if (!promptsCache) {
    setStatus("Loading Harsh Critic & Merger prompt templates...");
    const [hc, mg, cw, tl] = await Promise.all([
      fetch("./prompts/harsh_critic.md").then((r) => r.text()),
      fetch("./prompts/merger.md").then((r) => r.text()),
      fetch("./prompts/cal_with.md").then((r) => r.text()),
      fetch("./prompts/timeline.md").then((r) => r.text()),
    ]);
    promptsCache = { hc, mg, cw, tl };
  }
  if (!anchorMeta || !anchorVectors || !anchorPreviews) {
    setStatus("Downloading 10,000 ICLR 2026 calibration anchors (~14 MB, cached by browser)...");
    const [metaResp, vecResp, prevResp] = await Promise.all([
      fetch(`${DATASET_BASE}/anchor_meta.json`),
      fetch(`${DATASET_BASE}/bge_vectors_int8.bin`),
      fetch(`${DATASET_BASE}/anchor_previews.json`),
    ]);
    if (!metaResp.ok || !vecResp.ok || !prevResp.ok) {
      throw new Error("Failed to download calibration assets from Hugging Face Dataset.");
    }
    anchorMeta = await metaResp.json();
    anchorVectors = new Int8Array(await vecResp.arrayBuffer());
    anchorPreviews = await prevResp.json();
    anchorByFilename = new Map();
    for (let i = 0; i < anchorMeta.filenames.length; i++) {
      anchorByFilename.set(anchorMeta.filenames[i], i);
    }
    appendTrace(`Loaded ${anchorMeta.count.toLocaleString()} calibration anchors (dim=${anchorMeta.dim}).`);
  }
  if (!bgeExtractor) {
    setStatus("Loading Xenova/bge-small-en-v1.5 ONNX encoder in browser (first visit caches ~33 MB)...");
    const { env: tfEnv, pipeline } = await import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.4.0/+esm");
    tfEnv.allowLocalModels = false;
    bgeExtractor = await pipeline("feature-extraction", BGE_MODEL_ID, {
      dtype: "q8",
      revision: BGE_REVISION,
    });
    appendTrace("Browser BGE-small-en-v1.5 ONNX encoder ready.");
  }
}

function buildSystemPrompt(rawPrompt, paperAccess) {
  const today = new Date().toISOString().slice(0, 10);
  const timeline = promptsCache.tl.replace("{{CURRENT_DATE}}", today);
  const kept = rawPrompt
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("&&"))
    .join("\n");
  return `${kept.replace("{{PAPER_ACCESS_INSTRUCTION}}", paperAccess).replace("{{CALIBRATION_INSTRUCTION}}", promptsCache.cw)}\n\n${timeline}`;
}

async function fetchAnchorFullText(filename) {
  const idx = anchorByFilename.get(filename);
  if (idx === undefined) return null;
  const shardId = anchorMeta.shards[idx];
  if (!shardCache.has(shardId)) {
    const padded = String(shardId).padStart(2, "0");
    const resp = await fetch(`${DATASET_BASE}/shards/shard_${padded}.json`);
    if (!resp.ok) throw new Error(`Failed to fetch anchor shard ${padded}`);
    shardCache.set(shardId, await resp.json());
  }
  return shardCache.get(shardId)[filename] ?? null;
}

async function searchAnchorsVector(query, n = 4, lowScore = -1.0, highScore = 11.0) {
  const out = await bgeExtractor(BGE_QUERY_PREFIX + query, { pooling: "cls", normalize: true });
  const qVec = out.data;
  const dim = anchorMeta.dim;
  const count = anchorMeta.count;
  const scale = anchorMeta.int8_scale;
  const scores = anchorMeta.scores;

  const candidates = [];
  for (let i = 0; i < count; i++) {
    const avg = scores[i];
    if (!(avg > lowScore && avg < highScore)) continue;
    let dot = 0.0;
    const base = i * dim;
    for (let d = 0; d < dim; d++) {
      dot += anchorVectors[base + d] * qVec[d];
    }
    candidates.push([dot / scale, i]);
  }
  if (candidates.length === 0) return "No files in that score range.";
  candidates.sort((a, b) => b[0] - a[0]);
  const top = candidates.slice(0, Math.max(1, Math.min(n, candidates.length)));
  return top
    .map(([sim, idx]) => {
      const fn = anchorMeta.filenames[idx];
      const avg = scores[idx];
      const prev = anchorPreviews[idx];
      return `${CAL_VIRTUAL_DIR}/${fn}\navg_score: ${avg.toFixed(2)}  similarity: ${sim.toFixed(4)}\n first 1000 chars:\n${prev}\n`;
    })
    .join("\n---\n");
}

function makeToolBundle(paperText, includeCalibration) {
  const paperLines = paperText.split("\n");

  async function resolveVirtualFile(absPath) {
    const norm = String(absPath || "").trim();
    if (norm === PAPER_VIRTUAL_PATH || norm.endsWith("/submission.txt")) {
      return paperLines;
    }
    if (norm.startsWith(`${CAL_VIRTUAL_DIR}/`)) {
      const fn = norm.slice(CAL_VIRTUAL_DIR.length + 1);
      const txt = await fetchAnchorFullText(fn);
      return txt !== null ? txt.split("\n") : null;
    }
    const baseName = norm.split("/").pop();
    if (baseName && anchorByFilename && anchorByFilename.has(baseName)) {
      const txt = await fetchAnchorFullText(baseName);
      return txt !== null ? txt.split("\n") : null;
    }
    return null;
  }

  const handlers = {
    async read_file({ abs_path, start_line = 1, end_line = 0 }) {
      const lines = await resolveVirtualFile(abs_path);
      if (!lines) {
        return `ERROR: Access denied or file not found for '${abs_path}'. Only read '${PAPER_VIRTUAL_PATH}' or paths under '${CAL_VIRTUAL_DIR}/'.`;
      }
      const s = Math.max(0, (Number(start_line) || 1) - 1);
      const e = Number(end_line) > 0 ? Math.min(lines.length, Number(end_line)) : lines.length;
      const out = [];
      for (let i = s; i < e; i++) {
        out.push(`${i + 1}: ${lines[i]}`);
      }
      return out.join("\n");
    },

    async grep_file({ pattern, abs_path }) {
      const lines = await resolveVirtualFile(abs_path);
      if (!lines) {
        return `ERROR: Access denied or file not found for '${abs_path}'.`;
      }
      let re;
      try {
        re = new RegExp(pattern);
      } catch (err) {
        return `ERROR: Invalid regex: ${err.message}`;
      }
      const hits = [];
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          hits.push(`${i + 1}: ${lines[i]}`);
          if (hits.length >= 200) break;
        }
      }
      return hits.length ? hits.join("\n") : "No matches found.";
    },
  };

  const schemas = [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read lines from a file (1-based inclusive). By default (start_line=1, end_line=0), reads the entire file.",
        parameters: {
          type: "object",
          properties: {
            abs_path: { type: "string" },
            start_line: { type: "integer", default: 1 },
            end_line: { type: "integer", default: 0 },
          },
          required: ["abs_path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "grep_file",
        description: "Search a single file for a regex pattern and return matching lines with line numbers.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string" },
            abs_path: { type: "string" },
          },
          required: ["pattern", "abs_path"],
        },
      },
    },
  ];

  if (includeCalibration) {
    schemas.push({
      type: "function",
      function: {
        name: "draft_review",
        description: "Record the merger's post-filtering draft before calibration or final writing.",
        parameters: {
          type: "object",
          properties: { draft: { type: "string" } },
          required: ["draft"],
        },
      },
    });
    schemas.push({
      type: "function",
      function: {
        name: "calibration_search",
        description: "RAG retrieval over the 10k ICLR 2026 human-review corpus. Pass a batch of queries filtered by score range.",
        parameters: {
          type: "object",
          properties: {
            queries: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  query: { type: "string" },
                  n: { type: "integer", default: 4 },
                  low_score: { type: "number", default: -1.0 },
                  high_score: { type: "number", default: 11.0 },
                },
                required: ["query"],
              },
            },
          },
          required: ["queries"],
        },
      },
    });
    handlers.draft_review = async () => "draft recorded";
    handlers.calibration_search = async ({ queries }) => {
      if (!Array.isArray(queries) || queries.length === 0) {
        return "ERROR: 'queries' must be a non-empty list.";
      }
      const sections = [];
      for (let i = 0; i < queries.length; i++) {
        const q = queries[i];
        const qText = String(q.query || "");
        const nVal = Number(q.n) || 4;
        const lowS = q.low_score === null || q.low_score === undefined ? -1.0 : Number(q.low_score);
        const highS = q.high_score === null || q.high_score === undefined ? 11.0 : Number(q.high_score);
        const body = await searchAnchorsVector(qText, nVal, lowS, highS);
        sections.push(`### Query ${i + 1}: '${qText}'  (n=${nVal}, score=(${lowS}, ${highS}))\n${body}`);
      }
      return sections.join("\n\n");
    };
  }

  return { schemas, handlers };
}

async function callBackendChat(messages, tools, mode = "review") {
  const payload = { messages, mode };
  if (tools && tools.length > 0) {
    payload.tools = tools;
  }
  const resp = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    let errBody = null;
    const rawText = await resp.text();
    try {
      errBody = JSON.parse(rawText);
    } catch (_) {}
    if (resp.status === 402 || errBody?.code === "DAILY_LIMIT_REACHED") {
      quotaExhausted = true;
      renderQuotaUI();
      throw new Error(dailyLimitMessage());
    }
    throw new Error(`Backend API HTTP ${resp.status}: ${(errBody?.message || errBody?.error || rawText).slice(0, 300)}`);
  }
  return await resp.json();
}

async function runToolAgent(roleName, systemPrompt, userPrompt, schemas, handlers) {
  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];
  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    setStatus(`${roleName} — turn ${turn}/${MAX_TURNS}...`);
    const data = await callBackendChat(messages, schemas, "review");
    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error(`${roleName} returned malformed response at turn ${turn}.`);
    const toolCalls = msg.tool_calls || [];
    if (toolCalls.length === 0) {
      const content = (msg.content || "").trim();
      if (content) {
        appendTrace(`[${roleName}] Finished at turn ${turn} (${content.length.toLocaleString()} chars).`);
        return { content, scoreReceipt: data._score_receipt || null };
      }
      throw new Error(`${roleName} returned empty output at turn ${turn}.`);
    }

    const asstEntry = {
      role: "assistant",
      content: msg.content || "",
      tool_calls: toolCalls,
    };
    if (msg.reasoning_details) asstEntry.reasoning_details = msg.reasoning_details;
    if (msg.reasoning_content) asstEntry.reasoning_content = msg.reasoning_content;
    messages.push(asstEntry);

    for (const tc of toolCalls) {
      const fnName = tc.function?.name;
      let fnArgs = {};
      try {
        fnArgs = JSON.parse(tc.function?.arguments || "{}");
      } catch (err) {
        messages.push({ role: "tool", tool_call_id: tc.id, content: `ERROR: invalid JSON arguments: ${err.message}` });
        continue;
      }
      const handler = handlers[fnName];
      if (!handler) {
        messages.push({ role: "tool", tool_call_id: tc.id, content: `ERROR: unknown tool '${fnName}'` });
        continue;
      }
      if (fnName === "read_file") {
        const shortName = String(fnArgs.abs_path || "").split("/").pop();
        appendTrace(`[${roleName} t${turn}] read_file(${shortName}, ${fnArgs.start_line || 1}..${fnArgs.end_line || "EOF"})`);
      } else if (fnName === "calibration_search") {
        const nQ = Array.isArray(fnArgs.queries) ? fnArgs.queries.length : 0;
        appendTrace(`[${roleName} t${turn}] calibration_search(${nQ} queries)`);
      } else {
        appendTrace(`[${roleName} t${turn}] ${fnName}(...)`);
      }
      try {
        const out = await handler(fnArgs);
        messages.push({ role: "tool", tool_call_id: tc.id, content: String(out) });
      } catch (err) {
        messages.push({ role: "tool", tool_call_id: tc.id, content: `ERROR: tool '${fnName}' failed: ${err.message}` });
      }
    }
  }
  throw new Error(`${roleName} exceeded max_turns=${MAX_TURNS} without producing a final response.`);
}

function parseScoreAndDecision(reviewText) {
  let score = null;
  const scorePatterns = [
    /<score>\s*([0-9]+(?:\.[0-9]+)?)\s*<\/score>/gi,
    /MY FINAL SCORE:\s*([0-9]+(?:\.[0-9]+)?)/gi,
    /\*\*Final(?:\s+Score)?:\s*([0-9]+(?:\.[0-9]+)?)/gi,
  ];
  for (const pat of scorePatterns) {
    const matches = [...reviewText.matchAll(pat)];
    if (matches.length > 0) {
      const val = parseFloat(matches[matches.length - 1][1]);
      if (Number.isFinite(val) && val >= 0 && val <= 10) {
        score = val;
        break;
      }
    }
  }
  let decision = "N/A";
  const decPatterns = [
    /<decision>\s*(Accept|Reject)\s*<\/decision>/gi,
    /MY FINAL DECISION:\s*(Accept|Reject)/gi,
  ];
  for (const pat of decPatterns) {
    const matches = [...reviewText.matchAll(pat)];
    if (matches.length > 0) {
      const raw = matches[matches.length - 1][1];
      decision = raw[0].toUpperCase() + raw.slice(1).toLowerCase();
      break;
    }
  }
  if (decision === "N/A" && score !== null) {
    decision = score >= 5.5 ? "Accept" : "Reject";
  }
  return { score, decision };
}

async function fallbackExtractScore(reviewText) {
  const prompt = `Extract the final numeric ICLR score (0-10) and decision (Accept or Reject) from the review below. Reply strictly as JSON: {"score": <float>, "decision": "Accept" or "Reject"}.\n\n${reviewText.slice(-4000)}`;
  const data = await callBackendChat([{ role: "user", content: prompt }], null, "extract");
  const txt = (data.choices?.[0]?.message?.content || "").trim();
  const m = txt.match(/\{[\s\S]*\}/);
  if (!m) return { score: null, decision: "N/A", scoreReceipt: null };
  try {
    const obj = JSON.parse(m[0]);
    const sc = Number(obj.score);
    const dec = String(obj.decision || "N/A");
    return {
      score: Number.isFinite(sc) && sc >= 0 && sc <= 10 ? sc : null,
      decision: dec ? dec[0].toUpperCase() + dec.slice(1).toLowerCase() : "N/A",
      scoreReceipt: data._score_receipt || null,
    };
  } catch (_) {
    return { score: null, decision: "N/A", scoreReceipt: null };
  }
}

function map2026To2027(s) {
  const xs = [0, 2, 4, 6, 8, 10];
  const ys = [1, 1, 2, 3, 4, 4];
  if (s <= 0) return 1.0;
  if (s >= 10) return 4.0;
  for (let i = 0; i < xs.length - 1; i++) {
    if (s >= xs[i] && s <= xs[i + 1]) {
      const t = (s - xs[i]) / (xs[i + 1] - xs[i]);
      return ys[i] + t * (ys[i + 1] - ys[i]);
    }
  }
  return 2.0;
}

const CAL27_PLATT_A = 0.510612;
const CAL27_PLATT_B = -3.615203;
const CAL27_EMPIRICAL_BINS = [
  { score: 3.0, label: "≤3.0", n: 37, rate: 0.0811 },
  { score: 3.5, label: "3.5", n: 48, rate: 0.1042 },
  { score: 4.0, label: "4.0", n: 186, rate: 0.1828 },
  { score: 4.5, label: "4.5", n: 145, rate: 0.2690 },
  { score: 5.0, label: "5.0", n: 162, rate: 0.2593 },
  { score: 5.5, label: "5.5", n: 98, rate: 0.3878 },
  { score: 6.0, label: "6.0", n: 141, rate: 0.4043 },
  { score: 6.5, label: "6.5", n: 66, rate: 0.3788 },
  { score: 7.0, label: "≥7.0", n: 16, rate: 0.1875 },
];

function sigmoid(z) {
  return 1.0 / (1.0 + Math.exp(-Math.max(-60, Math.min(60, z))));
}

function mergeCal26Bins(rawBins) {
  if (!Array.isArray(rawBins) || rawBins.length === 0) return [];
  const buckets = new Map();
  const order = [3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5];
  for (const s of order) {
    buckets.set(s, {
      score: s,
      label: s === 3.0 ? "≤3.0" : s === 6.5 ? "≥6.5" : s.toFixed(1),
      n: 0,
      n_accept: 0,
    });
  }
  for (const b of rawBins) {
    const sc = Number(b.score);
    const n = Number(b.n) || 0;
    const nAcc =
      b.n_accept !== undefined && b.n_accept !== null
        ? Number(b.n_accept)
        : Math.round((Number(b.rate) || 0) * n);
    if (!Number.isFinite(sc) || n <= 0) continue;
    const key = sc <= 3.0 ? 3.0 : sc >= 6.5 ? 6.5 : Math.round(sc * 2.0) / 2.0;
    const entry = buckets.get(key);
    if (entry) {
      entry.n += n;
      entry.n_accept += nAcc;
    }
  }
  return order
    .map((s) => buckets.get(s))
    .filter((b) => b.n > 0)
    .map((b) => ({ ...b, rate: b.n_accept / b.n }));
}

function computeStats(score) {
  const pool = statsRef.pool27_scores;
  const nPool = pool.length;
  let nHigher = 0;
  let nTied = 0;
  let nLower = 0;
  for (const v of pool) {
    if (v > score + 1e-9) nHigher++;
    else if (Math.abs(v - score) <= 1e-9) nTied++;
    else nLower++;
  }
  const rankTop = nHigher + 1;
  const rankBot = nTied > 0 ? nHigher + nTied : nHigher + 1;
  const midPct = (100.0 * (nLower + 0.5 * nTied)) / nPool;
  const topPct = 100.0 - midPct;
  const score2027 = map2026To2027(score);

  const pAccLogistic = sigmoid(statsRef.platt_a * score + statsRef.platt_b);
  const pAcc2027Logistic = sigmoid(CAL27_PLATT_A * score + CAL27_PLATT_B);
  const roundedS = Math.round(score * 2.0) / 2.0;
  const merged26 = mergeCal26Bins(statsRef.cal26_empirical_bins);
  const clamped26S = Math.max(3.0, Math.min(6.5, roundedS));
  const emp = merged26.find((b) => Math.abs(b.score - clamped26S) < 1e-6) || null;
  const clamped27S = Math.max(3.0, Math.min(7.0, roundedS));
  const emp27 = CAL27_EMPIRICAL_BINS.find((b) => Math.abs(b.score - clamped27S) < 1e-6) || null;
  return {
    score,
    score2027,
    nPool,
    nHigher,
    nTied,
    nLower,
    rankTop,
    rankBot,
    midPct,
    topPct,
    pAccLogistic,
    pAcc2027Logistic,
    roundedS,
    emp,
    emp27,
  };
}

function renderCharts(score) {
  if (!statsRef) return;

  // Chart 1: ICLR 2027 DeepSeek random pool histogram
  const binLabels = [];
  const binCounts = [];
  const binColors = [];
  for (let s = 2.0; s <= 7.0 + 1e-6; s += 0.5) {
    binLabels.push(s.toFixed(1));
    const cnt = statsRef.pool27_scores.filter((v) => Math.abs(v - s) <= 1e-6).length;
    binCounts.push(cnt);
    const isHit = score !== null && Math.abs(Math.round(score * 2) / 2 - s) < 1e-6;
    binColors.push(isHit ? "#dc2626" : "#4c78a8");
  }

  if (chart2027) chart2027.destroy();
  chart2027 = new Chart(document.getElementById("chart2027"), {
    type: "bar",
    data: {
      labels: binLabels,
      datasets: [
        {
          label: "ICLR 2027 Pool",
          data: binCounts,
          backgroundColor: binColors,
          borderRadius: 4,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        title: {
          display: true,
          text: score === null ? "ICLR 2027 Non-Stratified Score Pool" : `ICLR 2027 Non-Stratified Pool — This Paper: ${score.toFixed(1)}`,
        },
        legend: { display: false },
      },
      scales: {
        x: { title: { display: true, text: "DeepSeek-V4.1-Flash Score (0-10)" } },
        y: { title: { display: true, text: "Paper Count" }, beginAtZero: true },
      },
    },
  });

  // Chart 2: Non-stratified calibrated P(Accept | score) for ICLR 2026 vs ICLR 2027
  const curvePts26 = [];
  const curvePts27 = [];
  for (let s = 2.0; s <= 7.5 + 1e-6; s += 0.1) {
    const x = Number(s.toFixed(2));
    curvePts26.push({ x, y: Number((sigmoid(statsRef.platt_a * s + statsRef.platt_b) * 100.0).toFixed(2)) });
    curvePts27.push({ x, y: Number((sigmoid(CAL27_PLATT_A * s + CAL27_PLATT_B) * 100.0).toFixed(2)) });
  }
  const merged26 = mergeCal26Bins(statsRef.cal26_empirical_bins);
  const empPts26 = merged26.map((b) => ({
    x: b.score,
    y: Number((b.rate * 100.0).toFixed(2)),
    r: Math.max(5, Math.min(11, Math.sqrt(b.n) * 0.55)),
    binLabel: b.label,
  }));
  const empPts27 = CAL27_EMPIRICAL_BINS.map((b) => ({
    x: b.score,
    y: Number((b.rate * 100.0).toFixed(2)),
    r: Math.max(4, Math.min(10, Math.sqrt(b.n) * 0.62)),
    binLabel: b.label,
  }));
  const datasets = [
    {
      type: "line",
      label: "ICLR 2026 Logistic",
      data: curvePts26,
      borderColor: "#2563eb",
      borderWidth: 2.2,
      pointRadius: 0,
      tension: 0.2,
    },
    {
      type: "bubble",
      label: "ICLR 2026 Empirical",
      data: empPts26,
      backgroundColor: "rgba(249, 115, 22, 0.45)",
      borderColor: "#ea580c",
    },
    {
      type: "line",
      label: "ICLR 2027 Logistic",
      data: curvePts27,
      borderColor: "#7c3aed",
      borderWidth: 2.2,
      borderDash: [6, 4],
      pointRadius: 0,
      tension: 0.2,
    },
    {
      type: "bubble",
      label: "ICLR 2027 Empirical",
      data: empPts27,
      backgroundColor: "rgba(124, 58, 237, 0.30)",
      borderColor: "#7c3aed",
    },
  ];
  if (score !== null) {
    const pPct26 = Number((sigmoid(statsRef.platt_a * score + statsRef.platt_b) * 100.0).toFixed(1));
    const pPct27 = Number((sigmoid(CAL27_PLATT_A * score + CAL27_PLATT_B) * 100.0).toFixed(1));
    datasets.push({
      type: "scatter",
      label: `This Paper 2026 (${pPct26}%)`,
      data: [{ x: score, y: pPct26 }],
      pointStyle: "star",
      pointRadius: 11,
      backgroundColor: "#dc2626",
      borderColor: "#111827",
      borderWidth: 1.5,
    });
    datasets.push({
      type: "scatter",
      label: `This Paper 2027 (${pPct27}%)`,
      data: [{ x: score, y: pPct27 }],
      pointStyle: "rectRot",
      pointRadius: 8,
      backgroundColor: "#7c3aed",
      borderColor: "#111827",
      borderWidth: 1.5,
    });
  }

  if (chart2026) chart2026.destroy();
  chart2026 = new Chart(document.getElementById("chart2026"), {
    data: { datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        title: {
          display: true,
          text: "Non-Stratified P(Accept | Score): ICLR 2026 vs. 2027",
        },
        legend: { labels: { boxWidth: 11, font: { size: 10 } } },
      },
      scales: {
        x: { type: "linear", min: 2.0, max: 7.5, title: { display: true, text: "DeepSeek-V4.1-Flash Score (0-10)" } },
        y: { min: 0, max: 100, title: { display: true, text: "Accept Rate (%)" } },
      },
    },
  });
}

runBtn.addEventListener("click", async () => {
  if (quotaExhausted) {
    setStatus(dailyLimitMessage(), "error");
    return;
  }
  const paperText = parsedPdfText || textInput.value.trim();
  const sourceName = parsedPdfText ? parsedPdfName : "pasted_paper.txt";
  if (paperText.length < 400) {
    setStatus("Please upload a selectable-text PDF or paste at least 400 characters of paper text.", "error");
    return;
  }

  isRunning = true;
  updateRunButton();
  resetReviewResults("Running calibrated review...", false);
  const displayTitle = parsedPdfText ? parsedPdfTitle || extractPaperTitle(paperText, "", sourceName) : extractPaperTitle(paperText, "", sourceName);
  lastReviewedTitle = displayTitle;
  reviewPaperTitle.textContent = displayTitle;
  reviewTitleBanner.classList.remove("hidden");
  traceBox.textContent = "";

  try {
    appendTrace(`Starting review | Paper: ${sourceName} (${paperText.length.toLocaleString()} chars)`);
    await ensureReviewAssetsLoaded();

    const harshSys = buildSystemPrompt(promptsCache.hc, PAPER_ACCESS_CHUNKED);
    const mergerSys = buildSystemPrompt(promptsCache.mg, PAPER_ACCESS_FILE);

    const harshTools = makeToolBundle(paperText, false);
    const harshRes = await runToolAgent("Harsh Critic", harshSys, REVIEW_PROMPT_TEMPLATE, harshTools.schemas, harshTools.handlers);
    const harshOutput = harshRes.content;

    harshBox.innerHTML = DOMPurify.sanitize(marked.parse(`### Phase 1: Harsh Critic Output\n\n${harshOutput}`));
    harshBox.classList.remove("hidden");

    const mergerTools = makeToolBundle(paperText, true);
    const mergerPrompt = `Here is the paper being reviewed (extracted from PDF — formatting artifacts are parser issues, not paper problems):

Paper path: ${PAPER_VIRTUAL_PATH} — use read_file (which reads the whole file by default; do not pass start_line/end_line unless you specifically need a slice) or grep_file to read it.

Human reviews directory (for calibration): ${CAL_VIRTUAL_DIR}

Here is the input review:

### Harsh Critic
${harshOutput}

Now produce the final consolidated review following your instructions. Cross-check every weakness against the actual paper before including it.`;

    const mergerRes = await runToolAgent("Merger", mergerSys, mergerPrompt, mergerTools.schemas, mergerTools.handlers);
    const mergedReview = mergerRes.content;
    let scoreReceipt = mergerRes.scoreReceipt;

    let { score, decision } = parseScoreAndDecision(mergedReview);
    if (score === null) {
      appendTrace("[Extractor] Score tag not found; invoking 1-shot score extractor...");
      const ext = await fallbackExtractScore(mergedReview);
      score = ext.score;
      if (decision === "N/A") decision = ext.decision;
      if (ext.scoreReceipt) scoreReceipt = ext.scoreReceipt;
    }

    lastReviewMarkdown = `# ${lastReviewedTitle}\n\n${mergedReview}`;
    reviewOutput.style.color = "var(--text)";
    reviewOutput.innerHTML = DOMPurify.sanitize(marked.parse(mergedReview));
    copyBtn.classList.remove("hidden");
    downloadBtn.classList.remove("hidden");

    if (score !== null) {
      await recordCommunityScore(scoreReceipt);
      const userRank = computePoolRank(score, communityScores);
      const st = computeStats(score);
      kpiPlaceholder.classList.add("hidden");
      kpiGrid.classList.remove("hidden");
      document.getElementById("kpiScore").textContent = `${st.score.toFixed(1)} / 10`;
      document.getElementById("kpiScoreSub").textContent = `${decision} · 2027 map: ${st.score2027.toFixed(2)}/4`;
      if (userRank) {
        const rankStr = userRank.rankTop === userRank.rankBot ? `#${userRank.rankTop}` : `#${userRank.rankTop}–#${userRank.rankBot}`;
        document.getElementById("kpiUserRank").textContent = rankStr;
        document.getElementById("kpiUserRankSub").textContent = `of ${userRank.nPool} users · Top ${userRank.topPct.toFixed(1)}%`;
      } else {
        document.getElementById("kpiUserRank").textContent = communityConfigured ? "#1" : "N/A";
        document.getElementById("kpiUserRankSub").textContent = communityConfigured ? "First recorded score" : "Score pool unavailable";
      }
      document.getElementById("kpiRank").textContent = `#${st.rankTop}–#${st.rankBot}`;
      document.getElementById("kpiRankSub").textContent = `of ${st.nPool} (↑${st.nHigher} =${st.nTied} ↓${st.nLower})`;
      document.getElementById("kpiPct").textContent = `${st.midPct.toFixed(1)}%`;
      document.getElementById("kpiPctSub").textContent = `Top ${st.topPct.toFixed(1)}% in ICLR 2027`;
      document.getElementById("kpiAcc").textContent = `${(st.pAccLogistic * 100.0).toFixed(1)}%`;
      document.getElementById("kpiAccSub").textContent = st.emp
        ? `Empirical @ ${st.emp.label}: ${(st.emp.rate * 100).toFixed(1)}%`
        : "Non-stratified logistic fit";
      document.getElementById("kpiAcc27").textContent = `${(st.pAcc2027Logistic * 100.0).toFixed(1)}%`;
      document.getElementById("kpiAcc27Sub").textContent = st.emp27
        ? `Empirical @ ${st.emp27.label}: ${(st.emp27.rate * 100).toFixed(1)}%`
        : "Non-stratified logistic fit";
      renderCharts(score);
      renderCommunityUI(score);
      setStatus(`Completed! Score: ${st.score.toFixed(1)} (${decision}) | ICLR 2027 Top ${st.topPct.toFixed(1)}% | P(Accept): 2026 ${(st.pAccLogistic * 100.0).toFixed(1)}% · 2027 ${(st.pAcc2027Logistic * 100.0).toFixed(1)}%`, "ok");
    } else {
      setStatus("Review completed, but no 0-10 numeric score could be parsed. Inspect the review text below.", "error");
    }
  } catch (err) {
    appendTrace(`ERROR: ${err.message}`);
    setStatus(err.message, "error");
  } finally {
    isRunning = false;
    updateRunButton();
  }
});

copyBtn.addEventListener("click", async () => {
  if (!lastReviewMarkdown) return;
  await navigator.clipboard.writeText(lastReviewMarkdown);
  copyBtn.textContent = "Copied!";
  setTimeout(() => {
    copyBtn.textContent = "Copy Markdown";
  }, 1500);
});

downloadBtn.addEventListener("click", () => {
  if (!lastReviewMarkdown) return;
  const blob = new Blob([lastReviewMarkdown], { type: "text/markdown;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "ard_review.md";
  a.click();
  URL.revokeObjectURL(a.href);
});

await Promise.all([checkDailyBudget(), loadStatsAndDrawInitialCharts(), loadCommunityPool()]);
