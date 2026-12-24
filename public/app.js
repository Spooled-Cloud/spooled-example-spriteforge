/**
 * SpriteForge — Interactive Spooled Cloud Demo
 * 
 * This application demonstrates:
 * - Job creation and workflows
 * - Real-time event streaming (WebSocket → SSE)
 * - Automatic retries on failure
 * - Parallel job processing
 * - DAG workflow dependencies
 */

import { esc, jobFailedLine, statusTransitionLine } from './log-format.js';

const $ = (id) => document.getElementById(id);

// The Google Fonts stylesheet is linked with media="print" so it never blocks
// the first paint; switch it on here. (An inline onload handler would do the
// same, but the Content-Security-Policy allows no inline script.)
for (const link of document.querySelectorAll('link[data-async-style]')) {
  link.media = 'all';
}

// ═══════════════════════════════════════════════════════════════════════════
// Element References
// ═══════════════════════════════════════════════════════════════════════════

const els = {
  // Header
  pill: $('conn-pill'),
  statJobs: $('stat-jobs'),
  statCompleted: $('stat-completed'),
  statRetries: $('stat-retries'),
  
  // Form
  seed: $('seed'),
  palette: $('palette'),
  animation: $('animation'),
  frames: $('frames'),
  framesLabel: $('frames-label'),
  chaos: $('chaos'),
  chaosLabel: $('chaos-label'),
  forge: $('forge'),
  download: $('download'),
  
  // Preview
  preview: $('preview'),
  previewOverlay: $('preview-overlay'),
  previewStatus: $('preview-status'),
  previewMeta: $('preview-meta'),
  previewProgress: $('preview-progress'),
  progressText: $('progress-text'),
  
  // Jobs
  jobs: $('jobs'),
  jobsEmpty: $('jobs-empty'),
  jobCounter: $('job-counter'),
  wfFrames: $('wf-frames'),
  wfAssemble: $('wf-assemble'),
  
  // Events
  log: $('log'),
  eventIndicator: $('event-indicator'),
  
  // Public
  public: $('public'),
  
  // Steps
  steps: [1, 2, 3, 4, 5].map(n => $(`step-${n}`)),

  // Sticky CTA (mobile)
  forgeSticky: $('forge-sticky'),
};

// ═══════════════════════════════════════════════════════════════════════════
// State
// ═══════════════════════════════════════════════════════════════════════════

let sessionId = crypto.randomUUID();
let palettes = [];
let sprite = null;
let animFrame = 0;
const ANIM_FPS = 8;
let publicSpriteMsg = null;
let currentPaletteName = null; // Track the selected palette for current forge
let currentPaletteColors = null; // Store actual palette colors from first frame

/** @type {Map<string, { key: string; status: string; retryCount: number; queueName?: string }>} */
const jobs = new Map();

/** @type {Map<number, string[]>} */
const framePixels = new Map();

// The forge that runs, if any: { stopped, since, unknown }. There is only one.
let forge = null;
const POLL_MS = 1000;
// The server gives up on a sprite after 5 minutes; this is for a page that can
// not reach the server any more.
const GIVE_UP_MS = 6 * 60 * 1000;

// ═══════════════════════════════════════════════════════════════════════════
// Logging & UI Updates
// ═══════════════════════════════════════════════════════════════════════════

function flashEventIndicator() {
  if (!els.eventIndicator) return;
  els.eventIndicator.classList.add('flash');
  setTimeout(() => els.eventIndicator.classList.remove('flash'), 150);
}

function switchTab(name) {
  const tabs = document.querySelectorAll('.tab[data-tab]');
  const panels = {
    jobs: $('panel-jobs'),
    events: $('panel-events'),
    minute: $('panel-minute'),
  };
  for (const tab of tabs) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  for (const [key, panel] of Object.entries(panels)) {
    if (!panel) continue;
    const show = key === name;
    panel.classList.toggle('hidden', !show);
    panel.hidden = !show;
  }
}

function logLine(line, type = 'info') {
  flashEventIndicator();
  
  const ts = new Date().toISOString().slice(11, 19);
  const div = document.createElement('div');
  div.className = `event-line event-${type}`;
  div.innerHTML = `<span class="time">[${ts}]</span> ${line}`;
  
  if (els.log.firstChild) {
    els.log.insertBefore(div, els.log.firstChild);
  } else {
    els.log.appendChild(div);
  }
  
  // Keep only last 100 entries
  while (els.log.children.length > 100) {
    els.log.removeChild(els.log.lastChild);
  }
}

function setPill(text, state = 'neutral') {
  els.pill.querySelector('.pill-text').textContent = text;
  els.pill.className = `pill ${state}`;
}

function updateStats() {
  const vals = [...jobs.values()];
  const created = vals.length;
  const completed = vals.filter((j) => j.status === 'completed').length;
  const retries = vals.reduce((acc, j) => acc + (Number(j.retryCount) || 0), 0);
  els.statJobs.textContent = created;
  els.statCompleted.textContent = completed;
  els.statRetries.textContent = retries;
}

function setStep(step) {
  els.steps.forEach((el, i) => {
    if (!el) return;
    el.classList.remove('active', 'completed');
    if (i + 1 < step) el.classList.add('completed');
    if (i + 1 === step) el.classList.add('active');
  });
}

function normalizeStatus(status) {
  const s = String(status || '').toLowerCase();
  if (!s) return null;
  if (s === 'processing' || s === 'running' || s === 'active' || s === 'started') return 'processing';
  if (s === 'pending' || s === 'queued' || s === 'created') return 'pending';
  if (s === 'completed' || s === 'succeeded' || s === 'success') return 'completed';
  if (s === 'failed' || s === 'error' || s === 'deadletter' || s === 'deadlettered' || s === 'dead_letter') return 'failed';
  // Failed, and waiting for its next attempt
  if (s === 'scheduled') return 'retrying';
  return s;
}

/** Everything that has to be true once the sprite is there, however it came. */
function finishWithSprite(result) {
  if (sprite) return;
  sprite = {
    seed: result.seed,
    animation: result.animation,
    frameCount: result.frameCount,
    width: result.width,
    height: result.height,
    palette: result.palette,
    frames: result.frames,
  };
  // The sprite needs every job, so all of them are done.
  for (const [, j] of jobs) j.status = 'completed';
  updateStats();
  renderJobs();

  els.previewMeta.textContent = `Done! ${sprite.frameCount} frames • ${sprite.palette.length} colors`;
  els.previewStatus.textContent = '✅ Complete!';
  updateProgress(sprite.frameCount, sprite.frameCount, 'complete');
  setStep(5);
  if (els.steps[4]) els.steps[4].classList.add('completed');
  enableDownloadIfReady();

  // Paint immediately on arrival instead of waiting for the next rAF tick,
  // so the new sprite (new palette, new motion) is on screen at once even if
  // rAF is currently throttled.
  paintPreview();
  logLine(`🎉 <span class="event-completed"><strong>SPRITE COMPLETE!</strong></span> ${sprite.frameCount} frames assembled`, 'completed');
  endForge();
}

/** The forge ends without a sprite. `message` tells the visitor why. */
function finishWithout(status, message) {
  els.previewStatus.textContent = status;
  els.previewMeta.textContent = message;
  hideProgress();
  setStep(0);
  logLine(`❌ ${esc(message)}`, 'failed');
  endForge();
}

function endForge() {
  if (forge) forge.stopped = true;
  forge = null;
  setForgeEnabled(true);
}

function setForgeEnabled(enabled) {
  els.forge.disabled = !enabled;
  if (els.forgeSticky) els.forgeSticky.disabled = !enabled;
}

/** Take over the jobs as the server knows them. */
function applyJobs(list) {
  for (const item of list) {
    const job = jobs.get(item.jobId);
    if (!job) continue;
    if (job.status !== 'completed') job.status = normalizeStatus(item.status) || job.status;
    if (typeof item.retryCount === 'number') job.retryCount = item.retryCount;
    if (item.result?.kind === 'frame') {
      framePixels.set(item.result.frameIndex, item.result.pixels);
      currentPaletteColors ??= item.result.palette;
    }
  }
  const result = list.find((item) => item.result?.kind === 'sprite' && jobs.has(item.jobId))?.result;
  if (result) finishWithSprite(result);
  else showPipeline();
}

/** Bring stepper, badge and lists in line with the jobs, or end a forge that failed. */
function showPipeline() {
  updateStats();
  renderJobs();
  if (!forge || jobs.size === 0) return;
  const all = [...jobs.values()];
  if (all.some((j) => j.status === 'failed')) {
    finishWithout('Failed', 'A job failed for good, also after its retries. Forge again.');
    return;
  }
  if (all.some((j) => j.status === 'cancelled')) {
    finishWithout('Cancelled', 'The demo was too busy to finish this sprite in time. Forge again.');
    return;
  }
  const frames = all.filter((j) => j.key.startsWith('frame-'));
  const done = frames.filter((j) => j.status === 'completed').length;
  const assemble = all.find((j) => j.key === 'assemble');
  if (assemble?.status === 'retrying') {
    setStep(5);
    els.previewStatus.textContent = 'Assemble retry scheduled…';
  } else if (assemble?.status === 'processing') {
    setStep(5);
    els.previewStatus.textContent = 'Assembling…';
    els.previewMeta.textContent = 'Combining all frames into the final sprite…';
    updateProgress(frames.length, frames.length, 'assembling');
  } else if (done === frames.length) {
    setStep(4);
    els.previewStatus.textContent = `✓ ${done}/${frames.length} frames`;
    updateProgress(done, frames.length, 'frames');
  } else if (done > 0 || frames.some((j) => j.status !== 'pending')) {
    setStep(3);
    els.previewStatus.textContent = `${done}/${frames.length} frames`;
    updateProgress(done, frames.length, 'frames');
  }
}

/**
 * Asks the server for the state of the jobs until the forge ends. Live events
 * are faster; this fills in what they missed, so the page is right without them.
 */
async function poll(current) {
  while (!current.stopped) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    if (current.stopped) return;
    try {
      const res = await fetch('/api/jobs/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, jobIds: [...jobs.keys()], includeResult: true }),
      });
      const body = res.ok ? await res.json() : null;
      if (current.stopped) return;
      if (body) {
        const list = Array.isArray(body.jobs) ? body.jobs : [];
        current.unknown = list.length === 0 ? current.unknown + 1 : 0;
        if (list.length > 0) applyJobs(list);
        if (current.unknown >= 2) {
          finishWithout('Lost', 'The demo server has restarted and does not know this sprite any more. Forge again.');
        }
      }
    } catch {
      // Not reachable right now: the pill in the header says so. Ask again.
    }
    if (!current.stopped && Date.now() - current.since > GIVE_UP_MS) {
      finishWithout('No answer', 'The demo server has not answered for some minutes. Forge again later.');
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Canvas Rendering
// ═══════════════════════════════════════════════════════════════════════════

function drawPixels(ctx, pixels, palette, scale, ox, oy) {
  if (!Array.isArray(pixels)) return;
  for (let y = 0; y < pixels.length; y++) {
    const row = pixels[y];
    if (typeof row !== 'string') continue;
    for (let x = 0; x < row.length; x++) {
      const ch = row[x];
      if (ch === '.') continue;
      const idx = parseInt(ch, 16);
      const color = palette[idx] || '#ffffff';
      ctx.fillStyle = color;
      ctx.fillRect(ox + x * scale, oy + y * scale, scale, scale);
    }
  }
}

function renderPreview() {
  const ctx = els.preview.getContext('2d');
  ctx.clearRect(0, 0, els.preview.width, els.preview.height);

  // Stage backdrop (matches craft UI)
  ctx.fillStyle = '#060a08';
  ctx.fillRect(0, 0, els.preview.width, els.preview.height);

  const scale = 10;
  const w = sprite?.width ?? 24;
  const h = sprite?.height ?? 24;
  const ox = Math.floor((els.preview.width - w * scale) / 2);
  const oy = Math.floor((els.preview.height - h * scale) / 2);

  // Use sprite's palette if available, otherwise use palette from frames, then selected palette
  const selectedPalette = palettes.find(p => p.name === currentPaletteName)?.colors;
  const palette = sprite?.palette ?? currentPaletteColors ?? selectedPalette ?? (palettes[0]?.colors || []);

  // Get the best available frame
  let pixels = null;
  if (sprite?.frames?.length) {
    pixels = sprite.frames[animFrame % sprite.frames.length];
  } else if (framePixels.size > 0) {
    const keys = [...framePixels.keys()].sort((a, b) => a - b);
    const idx = animFrame % keys.length;
    pixels = framePixels.get(keys[idx]);
  }

  if (pixels) {
    // Subtle grid background
    ctx.fillStyle = 'rgba(255,255,255,0.02)';
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if ((x + y) % 2 === 0) {
          ctx.fillRect(ox + x * scale, oy + y * scale, scale, scale);
        }
      }
    }
    
    drawPixels(ctx, pixels, palette, scale, ox, oy);
    
    // Hide overlay when we have content
    els.previewOverlay.classList.add('hidden');
  }
}

// Frame index derived from ABSOLUTE time, not accumulated dt. This is
// self-correcting: after any pause (tab backgrounded, low-power throttling of
// requestAnimationFrame) the next paint jumps straight to the correct current
// frame instead of resuming from a stale one. renderPreview() takes it % frame
// count, so the unbounded value is fine.
function currentAnimFrame() {
  return Math.floor((performance.now() / 1000) * ANIM_FPS);
}

// Single paint entry point. Called from three independent clocks so the preview
// can never get stuck on one frame — which matters because at phase 0 every
// motion (walk/idle/dance) is pose-identical, so a frozen preview makes the
// Motion setting look like it did nothing.
function paintPreview() {
  animFrame = currentAnimFrame();
  renderPreview();
}

function tick() {
  paintPreview();
  requestAnimationFrame(tick);
}

// Backstop clock: a timer keeps the animation advancing even when
// requestAnimationFrame is deprioritized (unfocused window, reduced-motion,
// battery saver). Both clocks read absolute time via paintPreview(), so they
// cannot fight or double-advance. Started once in initUi().
let animBackstop = null;
function startPreviewAnimation() {
  if (animBackstop) return;
  animBackstop = setInterval(paintPreview, 1000 / ANIM_FPS);
  // Repaint the moment the tab regains focus, so a user returning after the
  // multi-second forge sees a live, motion-correct frame immediately rather
  // than the frozen one rAF left behind.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) paintPreview();
  });
  requestAnimationFrame(tick);
}

// ═══════════════════════════════════════════════════════════════════════════
// Jobs UI
// ═══════════════════════════════════════════════════════════════════════════

/** A job that waits for its next attempt has the red of "Retry" in the legend. */
function cssStatus(status) {
  if (status === 'retrying' || status === 'cancelled') return 'failed';
  return status || '';
}

function renderWorkflowDiagram() {
  // Clear existing frame nodes
  els.wfFrames.innerHTML = '<div class="wf-label">parallel frames</div>';
  
  const frameJobs = [...jobs.entries()]
    .filter(([, j]) => j.key.startsWith('frame-'))
    .sort(([, a], [, b]) => {
      // Sort numerically (frame-2 before frame-10)
      const aNum = parseInt(a.key.replace('frame-', ''), 10);
      const bNum = parseInt(b.key.replace('frame-', ''), 10);
      return aNum - bNum;
    });
  
  for (const [, job] of frameJobs) {
    const node = document.createElement('div');
    node.className = `wf-node ${cssStatus(job.status)}`;
    node.textContent = job.key.replace('frame-', 'f');
    els.wfFrames.appendChild(node);
  }
  
  // Update assemble node
  const assembleJob = [...jobs.values()].find(j => j.key === 'assemble');
  els.wfAssemble.className = `wf-node wf-assemble ${cssStatus(assembleJob?.status)}`;
}

function renderJobs() {
  // Count completed
  const completed = [...jobs.values()].filter(j => j.status === 'completed').length;
  const total = jobs.size;
  
  els.jobCounter.textContent = `${completed}/${total}`;
  els.jobsEmpty.style.display = jobs.size === 0 ? 'block' : 'none';
  
  // Update workflow diagram
  renderWorkflowDiagram();
  
  // Render job list
  els.jobs.innerHTML = '';
  const items = [...jobs.entries()]
    .map(([jobId, j]) => ({ jobId, ...j }))
    .sort((a, b) => {
      // Assemble last
      if (a.key === 'assemble') return 1;
      if (b.key === 'assemble') return -1;
      // Sort frames numerically (frame-2 before frame-10)
      const aNum = parseInt(a.key.replace('frame-', ''), 10);
      const bNum = parseInt(b.key.replace('frame-', ''), 10);
      if (!isNaN(aNum) && !isNaN(bNum)) return aNum - bNum;
      return a.key.localeCompare(b.key);
    });

  for (const item of items) {
    const div = document.createElement('div');
    div.className = `job ${cssStatus(item.status)}`;

    const left = document.createElement('div');
    left.className = 'left';

    const dot = document.createElement('div');
    dot.className = `dot ${cssStatus(item.status)}`;

    const key = document.createElement('div');
    key.textContent = item.key;

    left.appendChild(dot);
    left.appendChild(key);

    const right = document.createElement('div');
    right.className = 'right';
    
    const status = document.createElement('span');
    status.className = 'status';
    status.textContent = item.status;
    right.appendChild(status);
    
    if (item.retryCount > 0) {
      const badge = document.createElement('span');
      badge.className = 'retry-badge';
      badge.textContent = `🔄 ${item.retryCount}`;
      badge.title = `Retried ${item.retryCount} time(s)`;
      right.appendChild(badge);
    }

    div.appendChild(left);
    div.appendChild(right);
    els.jobs.appendChild(div);
  }
}

function enableDownloadIfReady() {
  els.download.disabled = !(sprite && sprite.frames && sprite.frames.length > 0);
}

function updateProgress(done, total, phase = 'frames') {
  if (!els.previewProgress || !els.progressText) return;
  
  if (phase === 'complete') {
    els.previewProgress.classList.remove('hidden');
    els.previewProgress.classList.add('complete');
    els.progressText.textContent = `✅ Complete! ${total} frames`;
  } else if (phase === 'assembling') {
    els.previewProgress.classList.remove('hidden', 'complete');
    els.progressText.textContent = `🔧 Assembling ${total} frames…`;
  } else if (phase === 'frames') {
    els.previewProgress.classList.remove('hidden', 'complete');
    if (done < total) {
      els.progressText.textContent = `⏳ ${done}/${total} frames ready`;
    } else {
      els.progressText.textContent = `✓ ${done}/${total} frames ready`;
    }
  } else {
    els.previewProgress.classList.add('hidden');
  }
}

function hideProgress() {
  if (els.previewProgress) {
    els.previewProgress.classList.add('hidden');
    els.previewProgress.classList.remove('complete');
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Download
// ═══════════════════════════════════════════════════════════════════════════

function downloadSpriteSheetPng() {
  if (!sprite) return;
  const w = sprite.width;
  const h = sprite.height;
  const frames = sprite.frames;
  const palette = sprite.palette;

  const sheet = document.createElement('canvas');
  const scale = 4;
  sheet.width = w * frames.length * scale;
  sheet.height = h * scale;
  const ctx = sheet.getContext('2d');
  ctx.clearRect(0, 0, sheet.width, sheet.height);

  for (let i = 0; i < frames.length; i++) {
    drawPixels(ctx, frames[i], palette, scale, i * w * scale, 0);
  }

  const a = document.createElement('a');
  a.download = `spriteforge-${sprite.seed}-${sprite.animation}.png`.replace(/[^a-z0-9._-]/gi, '_');
  a.href = sheet.toDataURL('image/png');
  a.click();
  
  logLine(`Downloaded sprite sheet: ${frames.length} frames`, 'completed');
}

// ═══════════════════════════════════════════════════════════════════════════
// Forge Sprite
// ═══════════════════════════════════════════════════════════════════════════

async function forgeSprite() {
  // One at a time: a double click or the shortcut must not start a second one.
  if (forge) return;
  const current = { stopped: false, since: Date.now(), unknown: 0 };
  forge = current;
  setForgeEnabled(false);

  // Reset state
  sprite = null;
  framePixels.clear();
  jobs.clear();
  currentPaletteColors = null;
  updateStats();
  renderJobs();
  enableDownloadIfReady();
  els.previewOverlay.classList.remove('hidden');
  hideProgress();
  // On a phone the button is far below the stage, where everything happens.
  els.preview.closest('.stage')?.scrollIntoView({ block: 'nearest' });

  setStep(1);

  // Keep Jobs tab visible while forging
  switchTab('jobs');

  const seed = (els.seed.value || '').trim() || `sprite-${Math.random().toString(16).slice(2, 6)}`;
  const paletteName = els.palette.value || 'neon';
  const animation = els.animation.value || 'walk';
  const frameCount = Number(els.frames.value || 8);
  const failChance = Number(els.chaos.value || 0) / 100;
  
  // Store the selected palette name so preview uses correct colors during generation
  currentPaletteName = paletteName;

  els.previewMeta.textContent = 'Creating workflow…';
  els.previewStatus.textContent = 'Creating…';
  
  logLine(`🎨 <strong>FORGE</strong> seed="${esc(seed)}" palette="${esc(paletteName)}" frames=${frameCount} chaos=${Math.round(failChance * 100)}%`, 'created');

  try {
    const res = await fetch('/api/forge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        seed,
        paletteName,
        animation,
        frameCount,
        width: 24,
        height: 24,
        failChance,
      }),
    });

    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.workflowId) {
      const away = ['api_unavailable', 'workers_unavailable', 'restarting'].includes(body?.error);
      const busy = res.status === 429 || res.status === 503;
      finishWithout(away ? 'Not available' : busy ? 'Busy' : 'Error', body?.message || `The demo server answered with an error (${res.status}).`);
      return;
    }

    const id = body.workflowId.slice(0, 8);
    els.previewMeta.textContent = `Workflow: ${id}…`;
    els.previewStatus.textContent = 'Queued';
    setStep(2);
    logLine(`📋 Workflow created: <code>${esc(id)}…</code> with ${body.jobIds.length} jobs`, 'created');

    for (const j of body.jobIds) {
      jobs.set(j.jobId, { key: j.key, status: 'pending', retryCount: 0 });
    }
    updateStats();
    renderJobs();
    void poll(current);
  } catch {
    finishWithout('Offline', 'The demo server cannot be reached. Check your connection and forge again.');
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Event Handling
// ═══════════════════════════════════════════════════════════════════════════

/** One event of one of our jobs. `data.status` is the job's status after it. */
function handleSpooledEvent({ type, data }) {
  // Not of this forge, or late: the sprite is there already.
  const job = jobs.get(data.jobId);
  if (!job || sprite) return;
  if (typeof data.retryCount === 'number') job.retryCount = data.retryCount;
  const status = normalizeStatus(data.status);

  if (type === 'job.status_changed') {
    const to = normalizeStatus(data.newStatus);
    if (job.status !== 'completed') job.status = to;
    logLine(statusTransitionLine(job.key, normalizeStatus(data.oldStatus), to), 'info');
  }

  if (type === 'job.failed') {
    if (job.status !== 'completed') job.status = status;
    const willRetry = status !== 'failed';
    logLine(
      jobFailedLine({ key: job.key, error: data.error, retryCount: data.retryCount, willRetry }),
      willRetry ? 'retry' : 'failed'
    );
  }

  if (type === 'job.completed') {
    job.status = 'completed';
    if (data.result?.kind === 'frame') {
      const { frameIndex, frameCount, pixels, palette } = data.result;
      framePixels.set(frameIndex, pixels);
      currentPaletteColors ??= palette;
      els.previewMeta.textContent = `Frame ${framePixels.size}/${frameCount} ready`;
      logLine(`✅ Frame ${frameIndex + 1}/${frameCount} completed`, 'completed');
    }
    if (data.result?.kind === 'sprite') {
      finishWithSprite(data.result);
      return;
    }
  }

  showPipeline();
}

// ═══════════════════════════════════════════════════════════════════════════
// Public Sprite
// ═══════════════════════════════════════════════════════════════════════════

function renderPublicSprite(msg) {
  const canvas = els.public;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#060a08';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (!msg || !msg.data || !msg.data.result) return;
  const r = msg.data.result;
  if (!r.frames || !r.frames.length) return;

  const palette = r.palette || palettes[0]?.colors || [];
  // Animate by stepping every ~128ms. Using `Date.now() >> 7` would coerce
  // the timestamp to an int32 and, since 2026, Date.now() exceeds INT32_MAX —
  // the bitwise op produces a negative number, then `% length` returns a
  // negative remainder, indexing past the array (undefined) and crashing
  // drawPixels. Use Math.floor on a regular Number to stay positive.
  const idx = Math.floor(Date.now() / 128) % r.frames.length;
  const pixels = r.frames[idx];
  if (!pixels) return;
  const scale = 5;
  const ox = Math.floor((canvas.width - r.width * scale) / 2);
  const oy = Math.floor((canvas.height - r.height * scale) / 2);
  drawPixels(ctx, pixels, palette, scale, ox, oy);
}

// ═══════════════════════════════════════════════════════════════════════════
// SSE Connection
// ═══════════════════════════════════════════════════════════════════════════

function connectSse() {
  const es = new EventSource(`/api/events?sessionId=${encodeURIComponent(sessionId)}`);

  es.addEventListener('hello', (e) => {
    const msg = JSON.parse(e.data);
    sessionId = msg.sessionId;
    palettes = msg.palettes || [];

    // Populate palette dropdown (keep the user's choice across auto-reconnects)
    const previousPalette = els.palette.value;
    els.palette.innerHTML = '';
    for (const p of palettes) {
      const opt = document.createElement('option');
      opt.value = p.name;
      opt.textContent = `${getPaletteEmoji(p.name)} ${p.name}`;
      els.palette.appendChild(opt);
    }
    if (previousPalette && palettes.some((p) => p.name === previousPalette)) {
      els.palette.value = previousPalette;
    }

    setPill('Connected', 'connected');
    logLine(`🟢 Connected! Session: <code>${sessionId.slice(0, 8)}…</code>`, 'completed');

    if (msg.lastPublicSprite) {
      publicSpriteMsg = msg.lastPublicSprite;
      renderPublicSprite(msg.lastPublicSprite);
    }
  });

  es.addEventListener('server.realtime', (e) => {
    const msg = JSON.parse(e.data);
    if (msg.state === 'connected') {
      setPill('Realtime Active', 'connected');
    } else if (msg.state === 'reconnecting') {
      setPill('Reconnecting…', 'neutral');
    } else {
      setPill(`Realtime: ${msg.state}`, msg.state === 'disconnected' ? 'disconnected' : 'neutral');
    }
  });

  es.addEventListener('public.sprite', (e) => {
    const msg = JSON.parse(e.data);
    publicSpriteMsg = msg;
    renderPublicSprite(msg);
    logLine('⏰ Public sprite updated (scheduled job)', 'info');
  });

  es.addEventListener('spooled', (e) => {
    const evt = JSON.parse(e.data);
    handleSpooledEvent(evt);
  });

  es.addEventListener('ping', () => {
    // Keepalive - flash indicator subtly
    flashEventIndicator();
  });

  es.onerror = () => {
    setPill('Offline…', 'disconnected');
    // A 429/503 (server at its SSE connection cap) makes the browser give up
    // for good (readyState CLOSED); retry ourselves, slowly.
    if (es.readyState === EventSource.CLOSED) {
      setPill('Server busy, retrying…', 'disconnected');
      setTimeout(connectSse, 15000);
    }
  };
}

function getPaletteEmoji(name) {
  const emojis = {
    neon: '🌈',
    forest: '🌲',
    retro: '🕹️',
    midnight: '🌙',
  };
  return emojis[name] || '🎨';
}

// ═══════════════════════════════════════════════════════════════════════════
// Init
// ═══════════════════════════════════════════════════════════════════════════

function initUi() {
  // Range sliders
  els.framesLabel.textContent = els.frames.value;
  els.chaosLabel.textContent = els.chaos.value;

  els.frames.addEventListener('input', () => {
    els.framesLabel.textContent = els.frames.value;
  });
  
  els.chaos.addEventListener('input', () => {
    els.chaosLabel.textContent = els.chaos.value;
  });

  const runForge = () => {
    forgeSprite().catch((e) => {
      console.error(e);
      finishWithout('Error', 'Something went wrong on this page. Forge again.');
    });
  };

  // Enter in the name field must not submit (reload) the page. This used to be
  // an inline onsubmit attribute, which the Content-Security-Policy blocks.
  $('forge-form')?.addEventListener('submit', (e) => e.preventDefault());

  // Buttons
  els.forge.addEventListener('click', runForge);
  if (els.forgeSticky) {
    els.forgeSticky.addEventListener('click', runForge);
  }
  
  els.download.addEventListener('click', downloadSpriteSheetPng);

  // Secondary tabs
  for (const tab of document.querySelectorAll('.tab[data-tab]')) {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  }

  // Keyboard shortcut
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      runForge();
    }
  });

  // Sticky CTA only when primary Forge is off-screen (mobile)
  if (els.forgeSticky && 'IntersectionObserver' in window) {
    const bar = $('sticky-forge') || els.forgeSticky.closest('.sticky-forge');
    const syncSticky = (visible) => {
      if (!bar) return;
      // Only show sticky on narrow viewports; never fight desktop CSS with inline display
      const mobile = window.matchMedia('(max-width: 719px)').matches;
      if (!mobile) {
        bar.hidden = true;
        bar.setAttribute('aria-hidden', 'true');
        return;
      }
      bar.hidden = visible;
      bar.setAttribute('aria-hidden', visible ? 'true' : 'false');
    };
    const io = new IntersectionObserver(
      ([entry]) => syncSticky(entry.isIntersecting),
      { threshold: 0.4 }
    );
    io.observe(els.forge);
    window.addEventListener('resize', () => {
      const rect = els.forge.getBoundingClientRect();
      const inView = rect.top < window.innerHeight && rect.bottom > 0;
      syncSticky(inView);
    });
    // initial
    syncSticky(true);
  }

  // Start animation loop (rAF + timer backstop + focus-repaint)
  startPreviewAnimation();

  // Public sprite animation
  setInterval(() => {
    if (publicSpriteMsg) renderPublicSprite(publicSpriteMsg);
  }, 120);
  
  // Log welcome message
  setTimeout(() => {
    logLine('Ready — hit Forge Sprite to watch the workflow.', 'info');
  }, 500);
}

// Start the app
initUi();
connectSse();
