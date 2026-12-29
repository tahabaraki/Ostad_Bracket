(function () {
  'use strict';

  const app = document.getElementById('app');
  const elimToast = document.getElementById('elimToast');
  const resetDialog = document.getElementById('resetDialog');

  const CONFIG = window.APP_CONFIG || { API_URL: '', ELIMINATION_QUIPS: ['حذف شد!'] };
  const PROFESSORS = Array.isArray(window.PROFESSORS) ? window.PROFESSORS : [];
  const PROF_MAP = new Map(PROFESSORS.map((p) => [p.name, p]));

  const LS_DATASET_KEY = 'aut_ee_bracket_dataset_v2';
  const LS_SOUND_KEY = 'aut_ee_bracket_sound_v1';
  const LS_PROGRESS_KEY = 'aut_ee_bracket_progress_v1';
  const LS_VOTER_KEY = 'aut_ee_bracket_voter_v1';
  const COOKIE_VOTED_NAME = 'aut_ee_voted_v1';
  const IDB_NAME = 'aut_ee_bracket_idb_v1';
  const IDB_STORE = 'meta';

  let cachedVoterMeta = null;
  let cachedFpHash = null;

  let state = null;
  let toastTimer = null;
  let isAnimatingChoice = false;
  let soundEnabled = localStorage.getItem(LS_SOUND_KEY) !== 'off';
  let audioCtx = null;

  function playStampSound(isChampion) {
    if (!soundEnabled) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const now = audioCtx.currentTime;

      if (isChampion) {
        [523.25, 659.25, 783.99, 1046.5].forEach((freq, idx) => {
          const osc = audioCtx.createOscillator();
          const gain = audioCtx.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(freq, now + idx * 0.07);
          gain.gain.setValueAtTime(0.11, now + idx * 0.07);
          gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.07 + 0.28);
          osc.connect(gain).connect(audioCtx.destination);
          osc.start(now + idx * 0.07);
          osc.stop(now + idx * 0.07 + 0.3);
        });
        return;
      }

      // صدای کوتاه و بامزه کوبیدن مهر (punchy thud)
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(175, now);
      osc.frequency.exponentialRampToValueAtTime(48, now + 0.14);
      gain.gain.setValueAtTime(0.22, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.17);
    } catch {
      // ignore audio errors
    }
  }

  // ---------------- utilities ----------------

  function escapeHtml(s) {
    if (s === null || s === undefined) return '';
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function nextPow2(n) {
    return n <= 1 ? 1 : Math.pow(2, Math.ceil(Math.log2(n)));
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function getInitials(name) {
    const clean = name.replace(/^(دکتر|مهندس)\s+/, '').trim();
    const parts = clean.split(/\s+/);
    return (parts[parts.length - 1] || clean).slice(0, 2);
  }

  function avatarMarkup(name, cssClass) {
    const prof = PROF_MAP.get(name);
    if (prof && prof.photo) {
      const srcClass = prof.photoSource === 'aut' ? 'is-aut' : 'is-ai';
      return `<div class="${cssClass} ${srcClass}"><img src="${escapeHtml(prof.photo)}" alt="${escapeHtml(name)}" loading="lazy" onerror="this.parentElement.innerHTML='<span class=avatar-fallback>${escapeHtml(getInitials(name))}</span>'"></div>`;
    }
    return `<div class="${cssClass}"><span class="avatar-fallback">${escapeHtml(getInitials(name))}</span></div>`;
  }

  function makeUuid() {
    if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'run-' + Date.now() + '-' + Math.random().toString(36).slice(2, 9);
  }

  // ---------------- anti-duplicate lock (localStorage + cookie + IndexedDB + fingerprint) ----------------

  function readCookie(name) {
    try {
      const m = document.cookie.match(new RegExp('(?:^|; )' + name.replace(/[.$?*|{}()[\]\\/+^]/g, '\\$&') + '=([^;]*)'));
      return m ? decodeURIComponent(m[1]) : null;
    } catch {
      return null;
    }
  }

  function writeCookie(name, value, days) {
    try {
      const maxAge = days * 86400;
      document.cookie = `${name}=${encodeURIComponent(value)}; max-age=${maxAge}; path=/; SameSite=Lax`;
    } catch {
      // ignore cookie errors (e.g., file://)
    }
  }

  function openVoterDb() {
    return new Promise((resolve) => {
      if (!window.indexedDB) return resolve(null);
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function idbGet(key) {
    const db = await openVoterDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function idbSet(key, val) {
    const db = await openVoterDb();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(val, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async function sha256Hex(str) {
    try {
      if (window.crypto && crypto.subtle && typeof TextEncoder !== 'undefined') {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
        return Array.from(new Uint8Array(buf))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      }
    } catch {
      // fallback below
    }
    // FNV-1a 64-bit fallback (for non-secure file:// contexts)
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }

  async function computeDeviceFingerprint() {
    if (cachedFpHash) return cachedFpHash;
    let canvasSig = '';
    try {
      const c = document.createElement('canvas');
      c.width = 240;
      c.height = 48;
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.textBaseline = 'top';
        ctx.font = '15px Vazirmatn, Tahoma, sans-serif';
        ctx.fillStyle = '#7CFF00';
        ctx.fillRect(6, 4, 90, 20);
        ctx.fillStyle = '#0B0F0C';
        ctx.fillText('AUT-EE-56-امیرکبیر', 10, 8);
        ctx.strokeStyle = '#FF4D5A';
        ctx.beginPath();
        ctx.arc(185, 24, 14, 0, Math.PI * 1.6);
        ctx.stroke();
        canvasSig = c.toDataURL().slice(-120);
      }
    } catch {
      canvasSig = 'no-canvas';
    }

    let glSig = '';
    try {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
      if (gl) {
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        const vendor = dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
        const renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
        glSig = `${vendor}|${renderer}`;
      }
    } catch {
      glSig = 'no-gl';
    }

    const tz = (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      } catch {
        return '';
      }
    })();

    const raw = [
      navigator.platform || '',
      navigator.language || '',
      Array.isArray(navigator.languages) ? navigator.languages.join(',') : '',
      `${screen.width}x${screen.height}x${screen.colorDepth}`,
      String(window.devicePixelRatio || 1),
      String(navigator.hardwareConcurrency || 0),
      String(navigator.deviceMemory || 0),
      String(navigator.maxTouchPoints || 0),
      tz,
      glSig,
      canvasSig,
    ].join('||');

    cachedFpHash = (await sha256Hex(raw)).slice(0, 32);
    return cachedFpHash;
  }

  async function loadVoterMeta() {
    if (cachedVoterMeta) return cachedVoterMeta;
    let lsMeta = null;
    try {
      const raw = localStorage.getItem(LS_VOTER_KEY);
      if (raw) lsMeta = JSON.parse(raw);
    } catch {
      // ignore
    }
    const idbMeta = await idbGet('voter');
    const cookieVal = readCookie(COOKIE_VOTED_NAME);

    const clientId =
      (lsMeta && lsMeta.clientId) ||
      (idbMeta && idbMeta.clientId) ||
      (cookieVal && cookieVal.startsWith('cid:') ? cookieVal.slice(4).split('|')[0] : null) ||
      makeUuid();

    const hasVoted = Boolean(
      (lsMeta && lsMeta.hasVoted) ||
        (idbMeta && idbMeta.hasVoted) ||
        (cookieVal && cookieVal.includes('|voted=1'))
    );
    const votedAt = (lsMeta && lsMeta.votedAt) || (idbMeta && idbMeta.votedAt) || null;
    const votedChampion = (lsMeta && lsMeta.votedChampion) || (idbMeta && idbMeta.votedChampion) || null;

    cachedVoterMeta = { clientId, hasVoted, votedAt, votedChampion };
    await persistVoterMeta(cachedVoterMeta);
    return cachedVoterMeta;
  }

  async function persistVoterMeta(meta) {
    cachedVoterMeta = meta;
    try {
      localStorage.setItem(LS_VOTER_KEY, JSON.stringify(meta));
    } catch {
      // ignore
    }
    writeCookie(COOKIE_VOTED_NAME, `cid:${meta.clientId}|voted=${meta.hasVoted ? '1' : '0'}`, 180);
    await idbSet('voter', meta);
  }

  async function markSeriousVoted(champion) {
    const meta = await loadVoterMeta();
    await persistVoterMeta({
      clientId: meta.clientId,
      hasVoted: true,
      votedAt: new Date().toISOString(),
      votedChampion: champion || meta.votedChampion || null,
    });
  }

  // ---------------- balanced bye seeding ----------------
  // هرگز null در برابر null نمی‌افتد و هر استاد حداکثر ۱ بار (فقط دور اول) بای می‌گیرد.

  function buildInitialSlots(names) {
    const shuffled = shuffle(names);
    const size = nextPow2(shuffled.length);
    const totalMatches = size / 2;
    const byeCount = size - shuffled.length;

    // توزیع یکنواخت بای‌ها در دو نیمه چپ و راست براکت
    const byeMatchIndices = new Set();
    if (byeCount > 0) {
      const step = totalMatches / byeCount;
      for (let k = 0; k < byeCount; k++) {
        byeMatchIndices.add(Math.floor(k * step));
      }
      // اطمینان از تعداد دقیق در صورت هم‌پوشانی گردکردن
      for (let idx = 0; byeMatchIndices.size < byeCount && idx < totalMatches; idx++) {
        byeMatchIndices.add(idx);
      }
    }

    const slots = [];
    let cursor = 0;
    for (let m = 0; m < totalMatches; m++) {
      if (byeMatchIndices.has(m)) {
        slots.push(shuffled[cursor++]);
        slots.push(null);
      } else {
        slots.push(shuffled[cursor++]);
        slots.push(shuffled[cursor++]);
      }
    }
    return { slots, size };
  }

  // ---------------- elimination fun effect ----------------

  function showEliminationEffect(loserName, skipped, quipText) {
    if (!loserName) return;
    const quip = quipText || (skipped ? 'ناشناخته رد شد!' : 'حذف شد!');

    const prof = PROF_MAP.get(loserName);
    const hasSticker = Boolean(prof && prof.elimPhoto);
    const elimSrc = hasSticker ? prof.elimPhoto : (prof && prof.photo ? prof.photo : null);
    const imgHtml = elimSrc
      ? `<img src="${escapeHtml(elimSrc)}" alt="">`
      : `<span class="avatar-fallback" style="font-size:32px">${escapeHtml(getInitials(loserName))}</span>`;

    elimToast.innerHTML = `
      <div class="elim-photo-box ${hasSticker ? '' : 'is-aut-elim'}">
        ${imgHtml}
        <span class="elim-stamp">حذف شد!</span>
      </div>
      <div class="elim-info">
        <span class="elim-tag">KO &middot; از دور خارج شد</span>
        <div class="elim-name">${escapeHtml(loserName)}</div>
        <div class="elim-quip">${escapeHtml(quip)}</div>
      </div>
    `;

    elimToast.classList.remove('show');
    void elimToast.offsetWidth; // restart animation
    elimToast.classList.add('show');

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      elimToast.classList.remove('show');
    }, 3800);
  }

  function animateCardElimination(winnerId, loserId, loserName, quip, onDone) {
    const winCard = document.getElementById(winnerId);
    const loseCard = document.getElementById(loserId);
    if (!winCard || !loseCard) {
      onDone();
      return;
    }

    isAnimatingChoice = true;
    winCard.classList.add('is-winner');
    loseCard.classList.add('is-loser');

    // اگر استاد استیکر طنز اختصاصی داره، لحظه حذف روی خود کارت هم عکسش سوئیچ شه به استیکر!
    const prof = PROF_MAP.get(loserName);
    if (prof && prof.elimPhoto) {
      const avWrap = loseCard.querySelector('.avatar-wrap');
      if (avWrap) {
        avWrap.innerHTML = `<img src="${escapeHtml(prof.elimPhoto)}" alt="">`;
        avWrap.style.filter = 'contrast(1.12)';
      }
    }

    const badge = document.createElement('span');
    badge.className = 'win-badge';
    badge.textContent = '✓ صعود کرد!';
    winCard.appendChild(badge);

    const stamp = document.createElement('div');
    stamp.className = 'card-ko-stamp';
    stamp.textContent = quip || 'حذف شد!';
    loseCard.appendChild(stamp);

    // جرقه‌های اطراف کارت بازنده
    const vectors = [
      [-95, -60], [95, -60], [-105, 10], [105, 10],
      [-78, 72], [78, 72], [0, -84], [0, 84],
    ];
    vectors.forEach(([tx, ty], i) => {
      const sp = document.createElement('span');
      sp.className = 'ko-spark';
      sp.style.setProperty('--tx', `${tx}px`);
      sp.style.setProperty('--ty', `${ty}px`);
      if (i % 2 === 1) sp.style.background = '#FFD166';
      loseCard.appendChild(sp);
    });

    setTimeout(() => {
      isAnimatingChoice = false;
      onDone();
    }, 560);
  }

  // ---------------- storage & dataset layer ----------------

  function getStorageMode() {
    if (CONFIG.API_URL && CONFIG.API_URL.trim().startsWith('http')) return 'api';
    if (window.storage && typeof window.storage.get === 'function') return 'claude';
    return 'local';
  }

  function readLocalDataset() {
    try {
      const raw = localStorage.getItem(LS_DATASET_KEY);
      if (!raw) return { runs: [], leaderboard: {} };
      const parsed = JSON.parse(raw);
      return {
        runs: Array.isArray(parsed.runs) ? parsed.runs : [],
        leaderboard: parsed.leaderboard && typeof parsed.leaderboard === 'object' ? parsed.leaderboard : {},
      };
    } catch {
      return { runs: [], leaderboard: {} };
    }
  }

  function writeLocalDataset(ds) {
    try {
      localStorage.setItem(LS_DATASET_KEY, JSON.stringify(ds));
    } catch (e) {
      console.error('localStorage save failed', e);
    }
  }

  function mergeRunIntoLeaderboard(lb, run) {
    const ensure = (name) => {
      if (!lb[name] || typeof lb[name] === 'number') {
        const prev = typeof lb[name] === 'number' ? lb[name] : 0;
        lb[name] = { score: prev, wins: 0, losses: 0, championships: 0, appearances: 0 };
      }
      return lb[name];
    };

    Object.entries(run.scores).forEach(([name, sc]) => {
      const e = ensure(name);
      e.score += sc;
      e.appearances += 1;
    });
    if (run.champion) {
      ensure(run.champion).championships += 1;
    }
    run.matches.forEach((m) => {
      if (m.skipped) return;
      if (m.winner) ensure(m.winner).wins += 1;
      if (m.loser) ensure(m.loser).losses += 1;
    });
    return lb;
  }

  async function fetchLeaderboard() {
    const mode = getStorageMode();
    if (mode === 'api') {
      try {
        const res = await fetch(`${CONFIG.API_URL}?action=leaderboard`);
        const data = await res.json();
        if (data && data.ok) {
          return { leaderboard: data.leaderboard || {}, totalRuns: data.totalRuns || 0, source: 'api' };
        }
      } catch (e) {
        console.error('API fetch failed, falling back to local', e);
      }
    }
    if (mode === 'claude') {
      try {
        const res = await window.storage.get('leaderboard_v2', true);
        const parsed = res && res.value ? JSON.parse(res.value) : { leaderboard: {}, totalRuns: 0 };
        return { leaderboard: parsed.leaderboard || {}, totalRuns: parsed.totalRuns || 0, source: 'claude' };
      } catch (e) {
        console.error('Claude storage read failed', e);
      }
    }
    const local = readLocalDataset();
    return { leaderboard: local.leaderboard, totalRuns: local.runs.length, source: 'local' };
  }

  async function saveSeriousRun(run) {
    const mode = getStorageMode();
    if (mode === 'api') {
      try {
        const res = await fetch(CONFIG.API_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action: 'submit_run', ...run }),
        });
        const data = await res.json();
        if (data && data.ok) {
          // نسخه محلی را هم پس از تأیید سرور ذخیره می‌کنیم
          const local = readLocalDataset();
          local.runs.push(run);
          mergeRunIntoLeaderboard(local.leaderboard, run);
          writeLocalDataset(local);
          return { ok: true, leaderboard: data.leaderboard, totalRuns: data.totalRuns, source: 'api' };
        }
        if (data && data.error) {
          const cur = await fetchLeaderboard();
          return {
            ok: false,
            error: data.error,
            leaderboard: cur.leaderboard,
            totalRuns: cur.totalRuns,
            source: 'api-rejected',
          };
        }
      } catch (e) {
        console.error('API submit failed', e);
      }
      // خطای شبکه — ذخیره موقت در مرورگر
      const local = readLocalDataset();
      local.runs.push(run);
      mergeRunIntoLeaderboard(local.leaderboard, run);
      writeLocalDataset(local);
      return { ok: false, leaderboard: local.leaderboard, totalRuns: local.runs.length, source: 'local-fallback' };
    }

    const local = readLocalDataset();
    local.runs.push(run);
    mergeRunIntoLeaderboard(local.leaderboard, run);
    writeLocalDataset(local);

    if (mode === 'claude') {
      try {
        const cur = await fetchLeaderboard();
        const lb = mergeRunIntoLeaderboard(cur.leaderboard, run);
        const totalRuns = (cur.totalRuns || 0) + 1;
        await window.storage.set('leaderboard_v2', JSON.stringify({ leaderboard: lb, totalRuns }), true);
        return { ok: true, leaderboard: lb, totalRuns, source: 'claude' };
      } catch (e) {
        console.error('Claude storage save failed', e);
      }
    }

    return { ok: true, leaderboard: local.leaderboard, totalRuns: local.runs.length, source: 'local' };
  }

  // ---------------- autosave in-progress game ----------------

  function saveProgress() {
    if (!state || state.champion) return;
    try {
      const payload = {
        mode: state.mode,
        players: state.players,
        size: state.size,
        roundCount: state.roundCount,
        rounds: state.rounds,
        currentRound: state.currentRound,
        currentPlayers: state.currentPlayers,
        matchesThisRound: state.matchesThisRound,
        pendingIndex: state.pendingIndex,
        eliminationRound: state.eliminationRound,
        matchLog: state.matchLog,
        history: state.history.slice(-10),
        totalMatches: state.totalMatches,
        decidedMatches: state.decidedMatches,
        startedAt: state.startedAt,
        totalThinkMs: state.totalThinkMs || 0,
        fastClickCount: state.fastClickCount || 0,
        savedAt: Date.now(),
      };
      localStorage.setItem(LS_PROGRESS_KEY, JSON.stringify(payload));
    } catch {
      // ignore storage quota errors
    }
  }

  function readProgress() {
    try {
      const raw = localStorage.getItem(LS_PROGRESS_KEY);
      if (!raw) return null;
      const p = JSON.parse(raw);
      if (
        !p ||
        (p.mode !== 'serious' && p.mode !== 'fun') ||
        !Array.isArray(p.currentPlayers) ||
        typeof p.decidedMatches !== 'number' ||
        p.decidedMatches <= 0 ||
        p.decidedMatches >= p.totalMatches ||
        p.totalMatches !== PROFESSORS.length - 1
      ) {
        return null;
      }
      return p;
    } catch {
      return null;
    }
  }

  function clearProgress() {
    try {
      localStorage.removeItem(LS_PROGRESS_KEY);
    } catch {
      // ignore
    }
  }

  // ---------------- dataset export (JSON / CSV) ----------------

  function downloadBlob(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function exportDatasetJson() {
    const ds = readLocalDataset();
    const payload = {
      exportedAt: new Date().toISOString(),
      professorsCount: PROFESSORS.length,
      totalRuns: ds.runs.length,
      leaderboard: ds.leaderboard,
      runs: ds.runs,
    };
    downloadBlob('aut-ee-dataset.json', JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
  }

  function csvEscape(v) {
    const s = String(v === null || v === undefined ? '' : v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function exportMatchesCsv() {
    const ds = readLocalDataset();
    const lines = ['run_id,timestamp,round,winner,loser,skipped'];
    ds.runs.forEach((r) => {
      (r.matches || []).forEach((m) => {
        lines.push([r.runId, r.timestamp, m.round, m.winner, m.loser, m.skipped ? '1' : '0'].map(csvEscape).join(','));
      });
    });
    // BOM برای باز شدن بدون مشکل حروف فارسی در Excel
    downloadBlob('aut-ee-matches.csv', '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8');
  }

  function exportLeaderboardCsv(leaderboard) {
    const entries = Object.entries(leaderboard || {}).sort((a, b) => (b[1].score || 0) - (a[1].score || 0));
    const lines = ['rank,name,dept,score,wins,losses,championships,appearances'];
    entries.forEach(([name, st], idx) => {
      const dept = (PROF_MAP.get(name) || {}).dept || '';
      lines.push([
        idx + 1, name, dept,
        st.score || 0, st.wins || 0, st.losses || 0,
        st.championships || 0, st.appearances || 0,
      ].map(csvEscape).join(','));
    });
    downloadBlob('aut-ee-leaderboard.csv', '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8');
  }

  // ---------------- game engine ----------------

  function cloneGameSnapshot(s) {
    return {
      rounds: s.rounds.map((r) => r.slice()),
      currentRound: s.currentRound,
      currentPlayers: s.currentPlayers.slice(),
      matchesThisRound: s.matchesThisRound.slice(),
      pendingIndex: s.pendingIndex,
      eliminationRound: Object.assign({}, s.eliminationRound),
      matchLog: s.matchLog.slice(),
      decidedMatches: s.decidedMatches,
      totalThinkMs: s.totalThinkMs || 0,
      fastClickCount: s.fastClickCount || 0,
    };
  }

  function newGame(mode) {
    if (mode === 'serious' && cachedVoterMeta && cachedVoterMeta.hasVoted) {
      renderStart();
      return;
    }
    clearProgress();
    const names = PROFESSORS.map((p) => p.name);
    const { slots, size } = buildInitialSlots(names);
    state = {
      mode,
      players: slots,
      size,
      roundCount: Math.log2(size),
      rounds: [],
      currentRound: 0,
      currentPlayers: slots,
      matchesThisRound: [],
      pendingIndex: 0,
      champion: null,
      eliminationRound: {},
      matchLog: [],
      history: [],
      totalMatches: names.length - 1,
      decidedMatches: 0,
      activePair: null,
      startedAt: Date.now(),
      matchShownAt: Date.now(),
      totalThinkMs: 0,
      fastClickCount: 0,
    };
    saveProgress();
    step();
  }

  function resumeSavedGame() {
    const saved = readProgress();
    if (!saved) {
      renderStart();
      return;
    }
    if (saved.mode === 'serious' && cachedVoterMeta && cachedVoterMeta.hasVoted) {
      clearProgress();
      renderStart();
      return;
    }
    state = {
      mode: saved.mode,
      players: saved.players,
      size: saved.size,
      roundCount: saved.roundCount,
      rounds: saved.rounds || [],
      currentRound: saved.currentRound || 0,
      currentPlayers: saved.currentPlayers,
      matchesThisRound: saved.matchesThisRound || [],
      pendingIndex: saved.pendingIndex || 0,
      champion: null,
      eliminationRound: saved.eliminationRound || {},
      matchLog: saved.matchLog || [],
      history: Array.isArray(saved.history) ? saved.history : [],
      totalMatches: saved.totalMatches,
      decidedMatches: saved.decidedMatches,
      activePair: null,
      startedAt: saved.startedAt || Date.now(),
      matchShownAt: Date.now(),
      totalThinkMs: saved.totalThinkMs || 0,
      fastClickCount: saved.fastClickCount || 0,
    };
    step();
  }

  function step() {
    while (state.currentRound < state.roundCount) {
      if (state.pendingIndex >= state.currentPlayers.length) {
        state.rounds.push(state.matchesThisRound);
        state.currentPlayers = state.matchesThisRound.map((m) => m.winner);
        state.currentRound += 1;
        state.matchesThisRound = [];
        state.pendingIndex = 0;
        continue;
      }

      const p1 = state.currentPlayers[state.pendingIndex];
      const p2 = state.currentPlayers[state.pendingIndex + 1];

      if (p1 === null || p2 === null) {
        const winner = p1 === null ? p2 : p1;
        state.matchesThisRound.push({ p1, p2, winner, loser: null, method: 'bye' });
        state.pendingIndex += 2;
        continue;
      }

      state.activePair = { p1, p2 };
      renderMatch(p1, p2, state.currentRound + 1, state.matchesThisRound.length + 1);
      return;
    }

    // حلقه تمام شد و آخرین دور قبلاً push شده
    state.activePair = null;
    state.champion = state.currentPlayers[0];
    finishGame();
  }

  function choose(winner, p1, p2, skipped) {
    if (isAnimatingChoice) return;
    const thinkMs = Math.max(0, Date.now() - (state.matchShownAt || Date.now()));
    const loser = winner === p1 ? p2 : p1;
    const quips = CONFIG.ELIMINATION_QUIPS || ['حذف شد!'];
    const customQuip =
      !skipped && CONFIG.PROFESSOR_QUIPS && typeof CONFIG.PROFESSOR_QUIPS[loser] === 'string'
        ? CONFIG.PROFESSOR_QUIPS[loser].trim()
        : '';
    const quip = skipped
      ? 'ناشناخته رد شد!'
      : customQuip || quips[Math.floor(Math.random() * quips.length)];

    const winnerId = winner === p1 ? 'p1' : 'p2';
    const loserId = winner === p1 ? 'p2' : 'p1';

    playStampSound(false);
    showEliminationEffect(loser, skipped, quip);

    animateCardElimination(winnerId, loserId, loser, skipped ? 'رد شد!' : 'حذف شد!', () => {
      state.history.push(cloneGameSnapshot(state));
      state.totalThinkMs = (state.totalThinkMs || 0) + Math.min(thinkMs, 15000);
      if (thinkMs < 220) state.fastClickCount = (state.fastClickCount || 0) + 1;
      state.matchesThisRound.push({ p1, p2, winner, loser, method: skipped ? 'skip' : 'user' });
      state.eliminationRound[loser] = state.currentRound + 1;
      state.matchLog.push({
        round: state.currentRound + 1,
        winner,
        loser,
        skipped: Boolean(skipped),
      });
      state.decidedMatches += 1;
      state.pendingIndex += 2;
      saveProgress();
      step();
    });
  }

  function undoLastChoice() {
    if (!state || state.history.length === 0) return;
    const prev = state.history.pop();
    state.rounds = prev.rounds;
    state.currentRound = prev.currentRound;
    state.currentPlayers = prev.currentPlayers;
    state.matchesThisRound = prev.matchesThisRound;
    state.pendingIndex = prev.pendingIndex;
    state.eliminationRound = prev.eliminationRound;
    state.matchLog = prev.matchLog;
    state.decidedMatches = prev.decidedMatches;
    state.totalThinkMs = prev.totalThinkMs || 0;
    state.fastClickCount = prev.fastClickCount || 0;
    saveProgress();
    step();
  }

  // ---------------- keyboard shortcuts ----------------

  document.addEventListener('keydown', (e) => {
    if (!state || !state.activePair || resetDialog.open || isAnimatingChoice) return;
    if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;

    const { p1, p2 } = state.activePair;
    if (e.key === '1' || e.key === 'ArrowRight') {
      e.preventDefault();
      choose(p1, p1, p2, false);
    } else if (e.key === '2' || e.key === 'ArrowLeft') {
      e.preventDefault();
      choose(p2, p1, p2, false);
    } else if (e.key === 'z' || e.key === 'Z' || e.key === 'Backspace') {
      if (state.history.length > 0) {
        e.preventDefault();
        undoLastChoice();
      }
    }
  });

  // ---------------- rendering: match ----------------

  function renderMatch(p1, p2, roundNum, matchNum) {
    state.matchShownAt = Date.now();
    const pct = Math.round((state.decidedMatches / state.totalMatches) * 100);
    const prof1 = PROF_MAP.get(p1) || {};
    const prof2 = PROF_MAP.get(p2) || {};
    const modeTag = state.mode === 'serious' ? 'حالت جدی (ثبت در دیتاست)' : 'حالت سرگرمی';

    app.innerHTML = `
      <div class="topbar">
        <div class="eyebrow">دور ${roundNum} از ${state.roundCount} &middot; مسابقه ${matchNum}</div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <button type="button" class="sound-btn" id="homeDuringMatchBtn">← خانه</button>
          <button type="button" class="sound-btn" id="soundToggle">${soundEnabled ? '🔊 صدا روشن' : '🔇 بی‌صدا'}</button>
          <div class="status-pill"><span class="status-dot ${state.mode === 'serious' ? '' : 'local'}"></span>${modeTag}</div>
        </div>
      </div>
      <h1>کدام استاد <span>محبوب‌تر</span> است؟</h1>
      <div class="progress-wrap">
        <span>${state.decidedMatches} از ${state.totalMatches} انتخاب</span>
        <span>${pct}%</span>
      </div>
      <div class="progress-bar"><div class="progress-bar-fill" style="width:${pct}%"></div></div>

      <div class="versus">
        <button type="button" class="player-card" id="p1">
          <span class="kbd-hint">1 / →</span>
          ${avatarMarkup(p1, 'avatar-wrap')}
          <div class="player-name">${escapeHtml(p1)}</div>
          ${prof1.dept ? `<div class="player-dept">${escapeHtml(prof1.dept)}</div>` : ''}
        </button>

        <div class="versus-mark">در برابر</div>

        <button type="button" class="player-card" id="p2">
          <span class="kbd-hint">2 / ←</span>
          ${avatarMarkup(p2, 'avatar-wrap')}
          <div class="player-name">${escapeHtml(p2)}</div>
          ${prof2.dept ? `<div class="player-dept">${escapeHtml(prof2.dept)}</div>` : ''}
        </button>
      </div>

      <div class="match-actions">
        <div class="match-actions-group">
          <button type="button" class="btn ghost sm" id="undoBtn" ${state.history.length === 0 ? 'disabled' : ''}>↩ بازگشت به رأی قبلی</button>
          <button type="button" class="btn ghost sm" id="skipBtn">هیچ‌کدوم رو نمی‌شناسم (رد شو)</button>
        </div>
        <div class="shortcut-note">میانبر کیبورد: 1 و 2 (یا فلش‌ها) &middot; بازگشت: Z</div>
      </div>
    `;

    document.getElementById('p1').onclick = () => choose(p1, p1, p2, false);
    document.getElementById('p2').onclick = () => choose(p2, p1, p2, false);
    document.getElementById('undoBtn').onclick = undoLastChoice;
    document.getElementById('homeDuringMatchBtn').onclick = () => {
      saveProgress();
      renderStart();
    };
    document.getElementById('soundToggle').onclick = (ev) => {
      soundEnabled = !soundEnabled;
      localStorage.setItem(LS_SOUND_KEY, soundEnabled ? 'on' : 'off');
      ev.currentTarget.textContent = soundEnabled ? '🔊 صدا روشن' : '🔇 بی‌صدا';
    };
    document.getElementById('skipBtn').onclick = () => {
      const randWinner = Math.random() < 0.5 ? p1 : p2;
      choose(randWinner, p1, p2, true);
    };
  }

  // ---------------- finish / results ----------------

  async function finishGame() {
    clearProgress();
    playStampSound(true);
    state.eliminationRound[state.champion] = state.roundCount + 1;

    let resultInfo;
    if (state.mode === 'serious') {
      const voterMeta = await loadVoterMeta();
      const fpHash = await computeDeviceFingerprint();
      const durationMs = Math.max(0, Date.now() - (state.startedAt || Date.now()));
      const skippedCount = state.matchLog.filter((m) => m.skipped).length;
      const runRecord = {
        runId: makeUuid(),
        timestamp: new Date().toISOString(),
        champion: state.champion,
        scores: state.eliminationRound,
        matches: state.matchLog,
        durationMs,
        totalThinkMs: Math.round(state.totalThinkMs || 0),
        fastClickCount: state.fastClickCount || 0,
        skippedCount,
        clientId: voterMeta.clientId,
        fpHash,
      };
      resultInfo = await saveSeriousRun(runRecord);
      if (resultInfo.ok || resultInfo.error === 'already_voted') {
        await markSeriousVoted(state.champion);
      }
    } else {
      const cur = await fetchLeaderboard();
      resultInfo = { ok: true, ...cur };
    }

    renderResult(resultInfo);
  }

  function renderResult(info) {
    let modeLabel = 'حالت فقط برای سرگرمی — امتیازی ثبت نشد';
    let badgeClass = 'mode-badge';

    if (state.mode === 'serious') {
      if (info.source === 'api') {
        modeLabel = 'حالت جدی — در دیتاست آنلاین مشترک ثبت شد ✓';
      } else if (info.source === 'claude') {
        modeLabel = 'حالت جدی — در حافظه مشترک ثبت شد';
      } else if (info.source === 'api-rejected') {
        if (info.error === 'too_fast') {
          modeLabel = 'انتخاب‌ها بیش از حد سریع بود — برای جلوگیری از اسپم، این دور ثبت نشد (می‌تونی با دقت دوباره رأی بدی)';
        } else if (info.error === 'already_voted') {
          modeLabel = 'قبلاً رأی جدی تو ثبت شده بود — این دور فقط نمایشی حساب شد';
        } else {
          modeLabel = 'خطا در اعتبارسنجی رأی سمت سرور — ثبت نشد';
        }
        badgeClass = 'mode-badge warn';
      } else if (info.source === 'local-fallback') {
        modeLabel = 'خطا در اتصال به سرور آنلاین — موقتاً در دیتاست محلی ذخیره شد';
        badgeClass = 'mode-badge warn';
      } else {
        modeLabel = 'حالت جدی — در دیتاست محلی مرورگر ثبت شد (قابل خروجی JSON/CSV)';
      }
    }

    const localDs = readLocalDataset();
    const isOnlineApi = getStorageMode() === 'api';
    const totalRunsText = info.totalRuns ? `(${info.totalRuns} دوره ثبت‌شده)` : '';

    const localToolsHtml = isOnlineApi
      ? `<details class="local-tools">
          <summary>ابزارهای دیتای محلی این مرورگر</summary>
          <div class="dataset-bar">
            <button type="button" class="btn ghost sm" id="dlJsonBtn" ${localDs.runs.length === 0 ? 'disabled' : ''}>⬇ دانلود دیتاست محلی (JSON)</button>
            <button type="button" class="btn ghost sm" id="dlMatchesBtn" ${localDs.runs.length === 0 ? 'disabled' : ''}>⬇ دانلود مقایسه‌های محلی (CSV)</button>
            ${localDs.runs.length > 0 ? '<button type="button" class="btn ghost sm" id="clearLocalBtn">پاک کردن دیتای محلی</button>' : ''}
          </div>
        </details>`
      : `<button type="button" class="btn ghost sm" id="dlJsonBtn" ${localDs.runs.length === 0 ? 'disabled' : ''}>⬇ دانلود دیتاست کامل (JSON)</button>
         <button type="button" class="btn ghost sm" id="dlMatchesBtn" ${localDs.runs.length === 0 ? 'disabled' : ''}>⬇ دانلود مقایسه‌های جفتی (CSV)</button>
         ${localDs.runs.length > 0 ? '<button type="button" class="btn ghost sm" id="clearLocalBtn">پاک کردن دیتای محلی</button>' : ''}`;

    app.innerHTML = `
      <div class="champion-box">
        ${avatarMarkup(state.champion, 'champion-avatar')}
        <div class="label">قهرمان این دوره</div>
        <div class="name">🏆 ${escapeHtml(state.champion)}</div>
        <div class="${badgeClass}">${modeLabel}</div>
      </div>

      <div class="section-title">
        <div class="section-title-left"><span class="bar"></span>براکت این دوره</div>
        <button type="button" class="btn ghost sm" id="centerBracketBtn">رفتن به فینال</button>
      </div>
      <div class="bracket-scroll" id="bracketScroll"><div id="bracket"></div></div>

      <div class="section-title">
        <div class="section-title-left"><span class="bar"></span>رتبه‌بندی کلی ${totalRunsText}</div>
      </div>
      <div id="leaderboard"></div>

      <div class="dataset-bar">
        <button type="button" class="btn ghost sm" id="dlLbBtn" ${Object.keys(info.leaderboard || {}).length === 0 ? 'disabled' : ''}>⬇ دانلود جدول رتبه‌بندی (CSV)</button>
        ${!isOnlineApi ? localToolsHtml : ''}
      </div>
      ${isOnlineApi ? localToolsHtml : ''}

      <div class="note">
        دیتاست شامل امتیاز تجمیعی، تعداد بردهای واقعی، تعداد قهرمانی و تک‌تک مقایسه‌های جفتی (برای تحلیل‌های آماری مثل Elo) است.
      </div>

      <div class="btn-row">
        <button type="button" class="btn" id="again">دوباره بازی کن</button>
        <button type="button" class="btn ghost" id="shareResultBtn">📋 کپی نتیجه برای تلگرام</button>
      </div>
    `;

    document.getElementById('again').onclick = renderStart;
    document.getElementById('shareResultBtn').onclick = async (ev) => {
      const btn = ev.currentTarget;
      const finalMatch = state.rounds[state.roundCount - 1][0];
      const runnerUp = finalMatch ? finalMatch.loser : '';
      const pageUrl = window.location.href.startsWith('http') ? `\n${window.location.href}` : '';
      const shareText =
        `🏆 قهرمان من در مسابقه محبوبیت اساتید برق امیرکبیر:\n` +
        `🥇 ${state.champion}` +
        (runnerUp ? `\n🥈 نایب‌قهرمان: ${runnerUp}` : '') +
        `\nتو هم رأی بده ببینیم کی اول میشه!${pageUrl}`;
      try {
        await navigator.clipboard.writeText(shareText);
        btn.textContent = '✓ کپی شد! بفرست تو گروه';
        setTimeout(() => { btn.textContent = '📋 کپی نتیجه برای تلگرام'; }, 2400);
      } catch {
        window.prompt('متن زیر را کپی کن:', shareText);
      }
    };
    document.getElementById('dlJsonBtn').onclick = exportDatasetJson;
    document.getElementById('dlMatchesBtn').onclick = exportMatchesCsv;
    document.getElementById('dlLbBtn').onclick = () => exportLeaderboardCsv(info.leaderboard);

    const clearBtn = document.getElementById('clearLocalBtn');
    if (clearBtn) {
      clearBtn.onclick = () => resetDialog.showModal();
    }

    renderBracket();
    renderLeaderboardTable(info.leaderboard);

    const scrollEl = document.getElementById('bracketScroll');
    const centerBracket = () => {
      scrollEl.scrollLeft = (scrollEl.scrollWidth - scrollEl.clientWidth) / 2;
    };
    requestAnimationFrame(centerBracket);
    document.getElementById('centerBracketBtn').onclick = centerBracket;
  }

  // دیالوگ تأیید پاک‌سازی دیتای محلی
  resetDialog.addEventListener('close', () => {
    const val = resetDialog.returnValue;
    resetDialog.returnValue = '';
    if (val === 'confirm') {
      localStorage.removeItem(LS_DATASET_KEY);
      if (getStorageMode() !== 'api') {
        renderLeaderboardTable({});
      }
      const dlJson = document.getElementById('dlJsonBtn');
      const dlMatches = document.getElementById('dlMatchesBtn');
      const clearBtn = document.getElementById('clearLocalBtn');
      if (dlJson) dlJson.disabled = true;
      if (dlMatches) dlMatches.disabled = true;
      if (clearBtn) clearBtn.remove();
    }
  });

  // Fallback برای light-dismiss در مرورگرهای بدون closedBy (مثل Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    resetDialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, resetDialog); });
    resetDialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, resetDialog)) resetDialog.close(); });
  }

  // ---------------- two-sided converging bracket (orthogonal elbow lines) ----------------

  const BW = 196;
  const BH = 46;
  const ROW_OFF = BH / 4;
  const LEAF_H = 58;
  const COL_GAP = 36;
  const BRIDGE_GAP = 48;

  function computeCenters(n) {
    const centers = [];
    let arr = [];
    for (let i = 0; i < n; i++) arr.push(LEAF_H * (i + 0.5));
    centers.push(arr);
    while (arr.length > 1) {
      const next = [];
      for (let i = 0; i < arr.length; i += 2) next.push((arr[i] + arr[i + 1]) / 2);
      centers.push(next);
      arr = next;
    }
    return centers;
  }

  function svgBox(x, yCenter, p1, p2, winner, loser, extraClass) {
    const rowCls = (name) => {
      if (name === null) return 'pl-row bye';
      if (name === winner) return 'pl-row winner';
      if (name === loser) return 'pl-row loser';
      return 'pl-row';
    };
    const rowTxt = (name) => (name === null ? 'بای (استراحت)' : escapeHtml(name));
    const rowTitle = (name) => (name === null ? 'بای' : escapeHtml(name));
    return `
      <foreignObject x="${x}" y="${yCenter - BH / 2}" width="${BW}" height="${BH}">
        <div xmlns="http://www.w3.org/1999/xhtml" class="match-box ${extraClass || ''}">
          <div class="${rowCls(p1)}" title="${rowTitle(p1)}">${rowTxt(p1)}</div>
          <div class="${rowCls(p2)}" title="${rowTitle(p2)}">${rowTxt(p2)}</div>
        </div>
      </foreignObject>
    `;
  }

  function elbowPath(x1, y1, x2, y2) {
    const midX = (x1 + x2) / 2;
    return `<path d="M ${x1} ${y1} H ${midX} V ${y2} H ${x2}" fill="none" stroke="var(--line)" stroke-width="1.8" stroke-linejoin="round"/>`;
  }

  function renderBracket() {
    const wrap = document.getElementById('bracket');
    const roundCount = state.roundCount;
    const totalRoundMatches = state.rounds[0].length;

    if (totalRoundMatches === 1) {
      const m = state.rounds[0][0];
      const h = BH + 20;
      wrap.innerHTML = `<svg viewBox="0 0 ${BW + 20} ${h}" width="${BW + 20}" height="${h}">
        ${svgBox(10, h / 2, m.p1, m.p2, m.winner, m.loser, 'final-box')}
      </svg>`;
      return;
    }

    const n0 = totalRoundMatches / 2;
    const centers = computeCenters(n0);
    const roundsPerSide = centers.length;
    const totalHeight = LEAF_H * n0;

    const leftColsSpan = roundsPerSide * BW + (roundsPerSide - 1) * COL_GAP;
    const finalX = leftColsSpan + BRIDGE_GAP;
    const totalWidth = finalX + BW + BRIDGE_GAP + leftColsSpan;

    const xL = (r) => r * (BW + COL_GAP);
    const xR = (r) => finalX + BW + BRIDGE_GAP + (roundsPerSide - 1 - r) * (BW + COL_GAP);

    const finalCenterY = totalHeight / 2;
    const finalMatch = state.rounds[roundCount - 1][0];

    let boxesHtml = '';
    let linesHtml = '';
    let labelsHtml = '';

    function buildSide(dir) {
      const xOf = (r) => (dir === 1 ? xL(r) : xR(r));
      const outEdge = (r) => (dir === 1 ? xOf(r) + BW : xOf(r));
      const inEdge = (r) => (dir === 1 ? xOf(r) : xOf(r) + BW);

      for (let r = 0; r < roundsPerSide; r++) {
        const roundMatches = state.rounds[r];
        const half = roundMatches.length / 2;
        const matches = dir === 1 ? roundMatches.slice(0, half) : roundMatches.slice(half);
        labelsHtml += `<text class="round-label" x="${xOf(r) + BW / 2}" y="14">دور ${r + 1}</text>`;

        matches.forEach((m, i) => {
          const cy = centers[r][i] + 24;
          boxesHtml += svgBox(xOf(r), cy, m.p1, m.p2, m.winner, m.loser);

          const ex = outEdge(r);
          if (r < roundsPerSide - 1) {
            const targetY = centers[r + 1][Math.floor(i / 2)] + 24;
            linesHtml += elbowPath(ex, cy, inEdge(r + 1), targetY);
          } else {
            const targetY = dir === 1 ? finalCenterY - ROW_OFF + 24 : finalCenterY + ROW_OFF + 24;
            const finalEdgeX = dir === 1 ? finalX : finalX + BW;
            linesHtml += elbowPath(ex, cy, finalEdgeX, targetY);
          }
        });
      }
    }

    buildSide(1);
    buildSide(-1);

    boxesHtml += svgBox(finalX, finalCenterY + 24, finalMatch.p1, finalMatch.p2, finalMatch.winner, finalMatch.loser, 'final-box');
    labelsHtml += `<text class="round-label final-label" x="${finalX + BW / 2}" y="14">فینال</text>`;

    const svgHeight = totalHeight + 48;
    wrap.innerHTML = `<svg viewBox="0 0 ${totalWidth} ${svgHeight}" width="${totalWidth}" height="${svgHeight}">
      ${labelsHtml}
      <g>${linesHtml}</g>
      ${boxesHtml}
    </svg>`;
  }

  // ---------------- leaderboard table ----------------

  function renderLeaderboardTable(leaderboard) {
    const el = document.getElementById('leaderboard');
    const entries = Object.entries(leaderboard || {})
      .map(([name, val]) => {
        if (typeof val === 'number') {
          return [name, { score: val, wins: 0, losses: 0, championships: 0, appearances: 0 }];
        }
        return [name, val];
      })
      .sort((a, b) => (b[1].score || 0) - (a[1].score || 0) || (b[1].wins || 0) - (a[1].wins || 0));

    if (entries.length === 0) {
      el.innerHTML = `<div class="note">هنوز کسی در حالت جدی بازی نکرده است.</div>`;
      return;
    }

    let rows = '';
    entries.forEach(([name, st], i) => {
      const rankCls = i === 0 ? 'rank gold' : 'rank';
      const isChamp = state && state.champion === name ? 'champ-row' : '';
      rows += `
        <tr class="${isChamp}">
          <td class="${rankCls}">${i + 1}</td>
          <td>
            <div class="lb-name-cell">
              ${avatarMarkup(name, 'lb-mini-avatar')}
              <span>${escapeHtml(name)}</span>
            </div>
          </td>
          <td class="score">${st.score || 0}</td>
          <td class="num-cell">${st.wins || 0}</td>
          <td class="num-cell">${st.championships || 0}</td>
        </tr>
      `;
    });

    el.innerHTML = `
      <div tabindex="0" role="region" aria-label="جدول رتبه‌بندی اساتید" class="table-wrapper">
        <table class="leaderboard">
          <caption>جدول رتبه‌بندی کلی اساتید</caption>
          <thead>
            <tr>
              <th>رتبه</th>
              <th>استاد</th>
              <th style="text-align:left">امتیاز</th>
              <th style="text-align:left">برد واقعی</th>
              <th style="text-align:left">قهرمانی</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  // ---------------- standalone leaderboard view ----------------

  async function renderLeaderboardView() {
    state = null;
    app.innerHTML = `
      <div class="topbar">
        <div class="eyebrow">رتبه‌بندی تجمیعی &middot; دانشکده مهندسی برق امیرکبیر</div>
        <button type="button" class="btn ghost sm" id="backHomeBtn">← بازگشت</button>
      </div>
      <h1>جدول <span>رتبه‌بندی</span> کلی اساتید</h1>
      <div class="sub">در حال بارگذاری آمار...</div>
    `;
    document.getElementById('backHomeBtn').onclick = renderStart;

    const info = await fetchLeaderboard();
    const localDs = readLocalDataset();
    const totalRunsText = info.totalRuns ? `${info.totalRuns} دوره ثبت‌شده` : 'هنوز دوره‌ای ثبت نشده';

    app.innerHTML = `
      <div class="topbar">
        <div class="eyebrow">رتبه‌بندی تجمیعی &middot; ${totalRunsText}</div>
        <button type="button" class="btn ghost sm" id="backHomeBtn">← بازگشت</button>
      </div>
      <h1>جدول <span>رتبه‌بندی</span> کلی اساتید</h1>
      <div class="sub">بر اساس مجموع امتیازهای ثبت‌شده در حالت «رتبه‌بندی جدی».</div>

      <div id="leaderboard"></div>

      <div class="dataset-bar">
        <button type="button" class="btn ghost sm" id="dlJsonBtn" ${localDs.runs.length === 0 ? 'disabled' : ''}>⬇ دانلود دیتاست محلی (JSON)</button>
        <button type="button" class="btn ghost sm" id="dlMatchesBtn" ${localDs.runs.length === 0 ? 'disabled' : ''}>⬇ دانلود مقایسه‌های جفتی (CSV)</button>
        <button type="button" class="btn ghost sm" id="dlLbBtn" ${Object.keys(info.leaderboard || {}).length === 0 ? 'disabled' : ''}>⬇ دانلود جدول رتبه‌بندی (CSV)</button>
      </div>

      <div class="btn-row">
        <button type="button" class="btn" id="playSeriousFromLb">${cachedVoterMeta && cachedVoterMeta.hasVoted ? 'شروع بازی سرگرمی' : 'شروع بازی جدی'}</button>
      </div>
    `;

    document.getElementById('backHomeBtn').onclick = renderStart;
    document.getElementById('playSeriousFromLb').onclick = () =>
      newGame(cachedVoterMeta && cachedVoterMeta.hasVoted ? 'fun' : 'serious');
    document.getElementById('dlJsonBtn').onclick = exportDatasetJson;
    document.getElementById('dlMatchesBtn').onclick = exportMatchesCsv;
    document.getElementById('dlLbBtn').onclick = () => exportLeaderboardCsv(info.leaderboard);
    renderLeaderboardTable(info.leaderboard);
  }

  // ---------------- start screen ----------------

  async function renderStart() {
    state = null;
    const voterMeta = await loadVoterMeta();
    const alreadyVoted = Boolean(voterMeta && voterMeta.hasVoted);
    // پیش‌محاسبه آرام فینگرپرینت در پس‌زمینه
    computeDeviceFingerprint().catch(() => {});

    const storageMode = getStorageMode();
    const storageLabel =
      storageMode === 'api'
        ? 'متصل به دیتاست آنلاین مشترک'
        : storageMode === 'claude'
        ? 'حافظه مشترک Claude'
        : 'ذخیره محلی + خروجی دیتاست JSON/CSV';

    const localDs = readLocalDataset();
    const savedProgress = readProgress();
    const showResume = savedProgress && !(savedProgress.mode === 'serious' && alreadyVoted);
    const resumeHtml = showResume
      ? `<div class="resume-banner">
          <div>
            <strong>بازی ناتمام ذخیره شده است</strong>
            <span>${savedProgress.mode === 'serious' ? 'حالت جدی' : 'حالت سرگرمی'} &middot; ${savedProgress.decidedMatches} از ${savedProgress.totalMatches} انتخاب</span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn sm" id="resumeGameBtn">▶ ادامه بازی قبلی</button>
            <button type="button" class="btn ghost sm" id="discardGameBtn">شروع از اول</button>
          </div>
        </div>`
      : '';

    const seriousCardHtml = alreadyVoted
      ? `<div class="mode-card serious is-locked" aria-disabled="true">
          <div class="locked-pill">✓ رأی جدیت ثبت شده</div>
          <h3>رتبه‌بندی جدی (ثبت در دیتاست)</h3>
          <p>هر نفر فقط یک بار می‌تونه در حالت جدی رأی بده${voterMeta.votedChampion ? ` (قهرمان ثبت‌شده‌ی تو: <strong>${escapeHtml(voterMeta.votedChampion)}</strong>)` : ''}. برای بازی دوباره از «فقط برای سرگرمی» استفاده کن!</p>
        </div>`
      : `<button type="button" class="mode-card serious" id="serious">
          <h3>رتبه‌بندی جدی (ثبت در دیتاست)</h3>
          <p>بر اساس دور حذف امتیاز ثبت می‌شود (دور اول = ۱ تا قهرمانی = ۷) و تک‌تک مقایسه‌های جفتی در دیتاست ذخیره می‌شوند. (هر نفر ۱ بار)</p>
        </button>`;

    app.innerHTML = `
      <div class="topbar">
        <div class="eyebrow">تورنمنت حذفی &middot; دانشکده مهندسی برق امیرکبیر</div>
        <div class="status-pill">
          <span class="status-dot ${storageMode === 'local' ? 'local' : ''}"></span>
          ${storageLabel}
        </div>
      </div>
      <h1>مسابقه <span>محبوبیت</span> اساتید برق</h1>
      <div class="sub">
        در هر مرحله بین دو استاد، محبوب‌تر را انتخاب کن تا قهرمان نهایی از میان <strong>${PROFESSORS.length} استاد</strong> مشخص شود.
      </div>
      ${resumeHtml}

      <div class="mode-grid">
        <button type="button" class="mode-card" id="fun">
          <h3>فقط برای سرگرمی</h3>
          <p>یک دور کامل بازی می‌کنی، افکت حذف اساتید و براکت نهایی را می‌بینی، اما نتیجه‌ای در دیتاست و رتبه‌بندی ثبت نمی‌شود.</p>
        </button>
        ${seriousCardHtml}
      </div>

      <div class="start-meta">
        <span>تعداد کل اساتید: <strong>${PROFESSORS.length}</strong> &middot; تعداد انتخاب‌ها در هر دور: <strong>${PROFESSORS.length - 1}</strong></span>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn ghost sm" id="viewLbBtn">🏆 مشاهده رتبه‌بندی کلی</button>
          ${localDs.runs.length > 0 && storageMode !== 'api' ? `<button type="button" class="btn ghost sm" id="startDlJson">⬇ دانلود دیتاست (${localDs.runs.length} دوره)</button>` : ''}
        </div>
      </div>
    `;

    document.getElementById('fun').onclick = () => newGame('fun');
    const seriousBtn = document.getElementById('serious');
    if (seriousBtn) seriousBtn.onclick = () => newGame('serious');
    document.getElementById('viewLbBtn').onclick = renderLeaderboardView;
    const resumeBtn = document.getElementById('resumeGameBtn');
    if (resumeBtn) resumeBtn.onclick = resumeSavedGame;
    const discardBtn = document.getElementById('discardGameBtn');
    if (discardBtn) {
      discardBtn.onclick = () => {
        clearProgress();
        renderStart();
      };
    }
    const dlBtn = document.getElementById('startDlJson');
    if (dlBtn) dlBtn.onclick = exportDatasetJson;
  }

  renderStart();
})();
