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

function getOrCreateSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  let runs = ss.getSheetByName('Runs');
  if (!runs) {
    runs = ss.insertSheet('Runs');
    runs.appendRow(['run_id', 'timestamp_iso', 'champion', 'total_matches', 'scores_json']);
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

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'leaderboard';
  const { runs, lb } = getOrCreateSheets();

  if (action === 'leaderboard') {
    const map = readLeaderboardMap(lb);
    const totalRuns = Math.max(0, runs.getLastRow() - 1);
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
      const champion = String(body.champion || '');
      const scores = body.scores || {};
      const matchList = Array.isArray(body.matches) ? body.matches : [];

      // اعتبارسنجی پایه برای جلوگیری از دیتای جعلی
      if (!champion || matchList.length < 10 || matchList.length > 200) {
        return jsonOut({ ok: false, error: 'invalid_payload' });
      }

      runs.appendRow([runId, ts, champion, matchList.length, JSON.stringify(scores)]);

      if (matchList.length > 0) {
        const matchRows = matchList.map((m) => [
          runId,
          ts,
          Number(m.round) || 0,
          String(m.winner || ''),
          String(m.loser || ''),
          Boolean(m.skipped),
        ]);
        matches
          .getRange(matches.getLastRow() + 1, 1, matchRows.length, 6)
          .setValues(matchRows);
      }

      const map = readLeaderboardMap(lb);
      const ensure = (n) => {
        if (!map[n]) map[n] = { score: 0, wins: 0, losses: 0, championships: 0, appearances: 0 };
        return map[n];
      };

      Object.keys(scores).forEach((name) => {
        const entry = ensure(name);
        entry.score += Number(scores[name]) || 0;
        entry.appearances += 1;
      });
      if (champion) {
        ensure(champion).championships += 1;
      }
      matchList.forEach((m) => {
        if (m.skipped) return;
        if (m.winner) ensure(m.winner).wins += 1;
        if (m.loser) ensure(m.loser).losses += 1;
      });

      writeLeaderboardMap(lb, map);
      const totalRuns = Math.max(0, runs.getLastRow() - 1);
      return jsonOut({ ok: true, runId, totalRuns, leaderboard: map });
    }

    return jsonOut({ ok: false, error: 'unknown_action' });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}
