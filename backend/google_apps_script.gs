/**
 * Google Apps Script Backend برای «مسابقه محبوبیت اساتید برق امیرکبیر»
 *
 * نحوه راه‌اندازی رایگان (کمتر از ۲ دقیقه):
 * 1. یه Google Sheet جدید بساز.
 * 2. از منوی Extensions -> Apps Script رو باز کن.
 * 3. کل این کد رو جایگزین کن و ذخیره کن.
 * 4. بالا روی Deploy -> New deployment -> نوع: Web app
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 5. لینک Web App (شبیه https://script.google.com/macros/s/.../exec) رو کپی کن
 *    و توی فایل config.js در مقدار API_URL قرار بده.
 *
 * دو شیت خودکار ساخته می‌شه:
 *  - Runs: خلاصه هر دوره بازی در حالت جدی (زمان، قهرمان، امتیاز هر استاد)
 *  - Matches: دیتاست کامل تک‌تک مقایسه‌های جفتی (برای تحلیل Elo / Bradley-Terry)
 *  - Leaderboard: جدول تجمیعی امتیاز، برد، قهرمانی و تعداد بازی هر استاد
 */

const ADMIN_TOKEN_PROP = 'ADMIN_TOKEN'; // از Project Settings -> Script Properties قابل تنظیم
const MIN_DURATION_MS = 35000; // ۵۵ انیمیشن خودش ~۳۱ ثانیه‌ست؛ زیر ۳۵ ثانیه یعنی اسپم/دور زدن
const MIN_THINK_MS = 10000; // حداقل ۱۰ ثانیه زمان تصمیم‌گیری واقعی (جدا از انیمیشن)
const MAX_FAST_CLICK_RATIO = 0.75; // حداکثر ۷۵٪ کلیک‌ها زیر ۲۲۰ میلی‌ثانیه
const FP_COOLDOWN_MS = 15 * 60 * 1000; // ۱۵ دقیقه کول‌داون برای فینگرپرینت یکسان (ضد Incognito فوری)
const MAX_COUNTED_PER_FP = 2; // سقف رأی شمارش‌شده برای دستگاه‌های با فینگرپرینت کاملاً یکسان
const MIN_MATCHES = 45;
const MAX_MATCHES = 70;

function getOrCreateSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  let runs = ss.getSheetByName('Runs');
  const runHeaders = [
    'run_id',
    'timestamp_iso',
    'champion',
    'total_matches',
    'scores_json',
    'duration_ms',
    'skipped_count',
    'client_id',
    'fp_hash',
    'counted',
    'think_ms',
  ];
  if (!runs) {
    runs = ss.insertSheet('Runs');
    runs.appendRow(runHeaders);
  } else {
    // افزودن هدرهای جدید به شیت‌های قبلی بدون آسیب به داده‌های موجود
    for (let c = 0; c < runHeaders.length; c++) {
      if (!runs.getRange(1, c + 1).getValue()) {
        runs.getRange(1, c + 1).setValue(runHeaders[c]);
      }
    }
  }

  let matches = ss.getSheetByName('Matches');
  if (!matches) {
    matches = ss.insertSheet('Matches');
    matches.appendRow(['run_id', 'timestamp_iso', 'round', 'winner', 'loser', 'skipped']);
  }

  let lb = ss.getSheetByName('Leaderboard');
  if (!lb) {
    lb = ss.insertSheet('Leaderboard');
    lb.appendRow(['name', 'total_score', 'wins', 'losses', 'championships', 'appearances']);
  }

  return { ss, runs, matches, lb };
}

function readLeaderboardMap(lbSheet) {
  const values = lbSheet.getDataRange().getValues();
  const map = {};
  for (let i = 1; i < values.length; i++) {
    const [name, score, wins, losses, champs, apps] = values[i];
    if (!name) continue;
    map[name] = {
      score: Number(score) || 0,
      wins: Number(wins) || 0,
      losses: Number(losses) || 0,
      championships: Number(champs) || 0,
      appearances: Number(apps) || 0,
    };
  }
  return map;
}

function writeLeaderboardMap(lbSheet, map) {
  const rows = [['name', 'total_score', 'wins', 'losses', 'championships', 'appearances']];
  Object.keys(map)
    .sort((a, b) => map[b].score - map[a].score)
    .forEach((name) => {
      const m = map[name];
      rows.push([name, m.score, m.wins, m.losses, m.championships, m.appearances]);
    });
  lbSheet.clearContents();
  lbSheet.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function countValidRuns(runsSheet) {
  const lastRow = runsSheet.getLastRow();
  if (lastRow <= 1) return 0;
  const lastCol = Math.min(runsSheet.getLastColumn(), 11);
  const rows = runsSheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  let count = 0;
  for (let i = 0; i < rows.length; i++) {
    const countedVal = lastCol >= 10 ? rows[i][9] : true;
    if (countedVal === false || String(countedVal).toUpperCase() === 'FALSE') continue;
    count += 1;
  }
  return count;
}

function checkDuplicateVote(runsSheet, clientId, fpHash, nowMs) {
  const lastRow = runsSheet.getLastRow();
  if (lastRow <= 1) return { clientDup: false, fpShadowDup: false };
  const lastCol = Math.min(runsSheet.getLastColumn(), 11);
  if (lastCol < 8) return { clientDup: false, fpShadowDup: false };

  const rows = runsSheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  let fpCount = 0;
  let fpRecent = false;

  for (let i = 0; i < rows.length; i++) {
    const rowTs = Date.parse(rows[i][1]) || 0;
    const rowClient = String(rows[i][7] || '').trim();
    const rowFp = lastCol >= 9 ? String(rows[i][8] || '').trim() : '';
    const rowCounted = lastCol >= 10 ? rows[i][9] : true;
    const isCounted = !(rowCounted === false || String(rowCounted).toUpperCase() === 'FALSE');

    if (clientId && rowClient && rowClient === clientId && isCounted) {
      return { clientDup: true, fpShadowDup: false };
    }
    if (fpHash && rowFp && rowFp === fpHash && isCounted) {
      fpCount += 1;
      if (rowTs > 0 && nowMs - rowTs < FP_COOLDOWN_MS) {
        fpRecent = true;
      }
    }
  }

  return {
    clientDup: false,
    fpShadowDup: fpRecent || fpCount >= MAX_COUNTED_PER_FP,
  };
}

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'leaderboard';
  const { runs, lb } = getOrCreateSheets();

  if (action === 'leaderboard') {
    const map = readLeaderboardMap(lb);
    const totalRuns = countValidRuns(runs);
    return jsonOut({ ok: true, totalRuns, leaderboard: map });
  }

  return jsonOut({ ok: false, error: 'unknown_action' });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000); // جلوگیری از Race Condition هنگام ثبت همزمان

  try {
    const body = JSON.parse(e.postData.contents || '{}');
    const action = body.action || 'submit_run';
    const { runs, matches, lb } = getOrCreateSheets();

    if (action === 'submit_run') {
      const runId = body.runId || Utilities.getUuid();
      const ts = body.timestamp || new Date().toISOString();
      const champion = String(body.champion || '').trim();
      const matchList = Array.isArray(body.matches) ? body.matches : [];
      const durationMs = Number(body.durationMs);
      const totalThinkMs = Number(body.totalThinkMs);
      const fastClickCount = Number(body.fastClickCount) || 0;
      const clientId = String(body.clientId || '').trim().slice(0, 80);
      const fpHash = String(body.fpHash || '').trim().slice(0, 80);

      // ۱. اعتبارسنجی تعداد مسابقات و قهرمان
      if (!champion || matchList.length < MIN_MATCHES || matchList.length > MAX_MATCHES) {
        return jsonOut({ ok: false, error: 'invalid_payload' });
      }

      // ۲. جلوگیری از اسپم کلیک‌های خیلی سریع (زمان کل + زمان تفکر واقعی + نسبت کلیک‌های زیر ۲۲۰ms)
      if (
        !isFinite(durationMs) ||
        durationMs < MIN_DURATION_MS ||
        (isFinite(totalThinkMs) && totalThinkMs < MIN_THINK_MS) ||
        fastClickCount > Math.floor(matchList.length * MAX_FAST_CLICK_RATIO)
      ) {
        return jsonOut({ ok: false, error: 'too_fast' });
      }

      // ۳. بررسی تکرار (قفل client_id + فیلتر خاموش با fingerprint)
      const dupCheck = checkDuplicateVote(runs, clientId, fpHash, Date.now());
      if (dupCheck.clientDup) {
        const mapExisting = readLeaderboardMap(lb);
        return jsonOut({
          ok: false,
          error: 'already_voted',
          totalRuns: countValidRuns(runs),
          leaderboard: mapExisting,
        });
      }

      // ۴. بازمحاسبه و اعتبارسنجی کامل امتیازها روی سرور از روی matchList
      // (جلوگیری از دستکاری scores سمت کلاینت مثل scores: {"X": 9999})
      const verifiedScores = {};
      let maxRound = 0;
      let skippedCount = 0;

      for (let i = 0; i < matchList.length; i++) {
        const m = matchList[i] || {};
        const round = Number(m.round);
        const winner = String(m.winner || '').trim();
        const loser = String(m.loser || '').trim();
        if (!winner || !loser || winner === loser) {
          return jsonOut({ ok: false, error: 'invalid_match' });
        }
        if (!Number.isInteger(round) || round < 1 || round > 7) {
          return jsonOut({ ok: false, error: 'invalid_round' });
        }
        // در تورنمنت تک‌حذفی هر استاد حداکثر یک بار می‌تواند حذف شود
        if (Object.prototype.hasOwnProperty.call(verifiedScores, loser)) {
          return jsonOut({ ok: false, error: 'duplicate_loser' });
        }
        verifiedScores[loser] = round;
        if (round > maxRound) maxRound = round;
        if (m.skipped) skippedCount += 1;
      }

      const finalMatches = matchList.filter((m) => Number(m.round) === maxRound);
      if (
        finalMatches.length !== 1 ||
        String(finalMatches[0].winner || '').trim() !== champion ||
        Object.prototype.hasOwnProperty.call(verifiedScores, champion)
      ) {
        return jsonOut({ ok: false, error: 'invalid_champion' });
      }
      verifiedScores[champion] = maxRound + 1;

      // اگر فیلتر خاموش تشخیص داد تکراری است، در Runs با counted=FALSE ثبت می‌شود ولی روی Leaderboard اثر نمی‌گذارد
      const shouldCount = !dupCheck.fpShadowDup;

      runs.appendRow([
        runId,
        ts,
        champion,
        matchList.length,
        JSON.stringify(verifiedScores),
        Math.round(durationMs),
        skippedCount,
        clientId,
        fpHash,
        shouldCount,
        isFinite(totalThinkMs) ? Math.round(totalThinkMs) : 0,
      ]);

      const map = readLeaderboardMap(lb);

      if (shouldCount) {
        if (matchList.length > 0) {
          const matchRows = matchList.map((m) => [
            runId,
            ts,
            Number(m.round) || 0,
            String(m.winner || '').trim(),
            String(m.loser || '').trim(),
            Boolean(m.skipped),
          ]);
          matches
            .getRange(matches.getLastRow() + 1, 1, matchRows.length, 6)
            .setValues(matchRows);
        }

        const ensure = (n) => {
          if (!map[n]) map[n] = { score: 0, wins: 0, losses: 0, championships: 0, appearances: 0 };
          return map[n];
        };

        Object.keys(verifiedScores).forEach((name) => {
          const entry = ensure(name);
          entry.score += verifiedScores[name];
          entry.appearances += 1;
        });
        ensure(champion).championships += 1;

        matchList.forEach((m) => {
          if (m.skipped) return;
          const w = String(m.winner || '').trim();
          const l = String(m.loser || '').trim();
          if (w) ensure(w).wins += 1;
          if (l) ensure(l).losses += 1;
        });

        writeLeaderboardMap(lb, map);
      }

      const totalRuns = countValidRuns(runs);
      return jsonOut({ ok: true, runId, totalRuns, leaderboard: map });
    }

    return jsonOut({ ok: false, error: 'unknown_action' });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}
