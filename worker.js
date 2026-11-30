import { tally } from "./tally.mjs";

// 방문·클릭 전수 집계. Cloudflare 방문 통계(Web Analytics)는 10건 중 1건만 표본으로 남겨서 따로 센다.
// D1 데이터베이스 hwagok-stats 의 hits 테이블에 한 줄씩 쌓는다. 조회는 대시보드 D1 > Console 에서 SQL로.
// IP·전체 브라우저 정보는 저장하지 않는다 — 기기 종류(휴대폰/PC)·앱 종류·국가만 남긴다.
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/hit") {
      if (request.method === "POST") {
        const body = await request.text();
        ctx.waitUntil(record(body, request, env, url.host).catch(() => {}));
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/api/schedule") {
      return schedule(request, env, url.host).catch(
        (e) => json({ error: "잠시 후 다시 시도해 주세요" }, 500)
      );
    }
    // 검색 사이트 소유 확인 파일(google….html·naver….html)은 정적 파일 처리가 .html 없는 주소로
    // 307 이동시켜서 확인이 실패할 수 있다 → .html 주소 그대로 200으로 내준다.
    if (/^\/(google|naver)[0-9a-z]+\.html$/.test(url.pathname)) {
      const res = await env.ASSETS.fetch(new Request(new URL(url.pathname.slice(0, -5), url), request));
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
    // '내 동의서 등록 조회하기'(/check/)는 11/30에 없앴다. 카톡 등에 남은 옛 주소는 첫 화면으로 보낸다.
    if (/^\/check(\/|$)/.test(url.pathname)) return Response.redirect(new URL("/", url), 302);
    if (url.pathname === "/api/trend") {
      return trend(env, ctx, url).catch((e) => {
        console.error("trend:", e && e.message);
        return json({ error: "잠시 후 다시 시도해 주세요" }, 500);
      });
    }
    if (url.pathname === "/api/cheer") {
      return cheerApi(request, env, url.host).catch((e) => {
        console.error("cheer:", e && e.message);
        return json({ error: "잠시 후 다시 시도해 주세요" }, 500);
      });
    }
    return env.ASSETS.fetch(request);
  },
};

// ─── 동의율 (/api/trend): 첫 화면 '지금 N%', /volunteer/ 전체·번지별·날짜별 그래프 ───
// 명부 시트를 읽어 줄 수를 센다(계산은 tally.mjs). 저장소가 공개라 시트 주소는 코드에 넣지 않는다 → Worker 비밀값 ROSTER_SHEET_ID.
// 명부 내용은 저장하지 않는다. 개수만 D1 tally 에 한 줄 남겨, 시트를 못 읽을 때 마지막 값으로 답한다.
// (11/30 전 방식의 날짜별 저장값은 D1 trend 테이블에 그대로 남아 있다 — 지금은 쓰지 않음)
const ROSTER_GID = 532487739; // 명부 탭
const TALLY_TTL = 2 * 60e3;   // 명부를 다시 읽는 간격
const SHEET_TIMEOUT = 10e3;   // 시트 읽기 제한 시간
let tallyCache = null, tallyLoading = null;

async function trend(env, ctx, url) {
  if (!tallyCache || Date.now() - tallyCache.at > TALLY_TTL) {
    tallyLoading ||= buildTally(env, ctx, url).finally(() => { tallyLoading = null; });
    try {
      tallyCache = await tallyLoading;
    } catch (e) {
      console.error("trend: 명부를 읽지 못함", e && e.message);
      tallyCache ||= await savedTally(env);
      if (!tallyCache) throw e;
      tallyCache.at = Date.now() - TALLY_TTL + 30e3; // 30초 동안은 마지막 값으로 답하고 다시 읽는다
    }
  }
  return new Response(tallyCache.body, {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60" },
  });
}

async function buildTally(env, ctx, url) {
  const id = String(env.ROSTER_SHEET_ID || "").trim(); // 비밀값을 명령줄로 넣으면 끝에 줄바꿈이 붙을 수 있다
  const [sheet, addr] = await Promise.all([
    fetch(`https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${ROSTER_GID}`, { signal: AbortSignal.timeout(SHEET_TIMEOUT) }),
    env.ASSETS.fetch(new URL("/volunteer/addr.json", url)),
  ]);
  if (!sheet.ok) throw new Error("명부 " + sheet.status);
  const body = JSON.stringify(tally(parseCsvRows(await sheet.text()), await addr.json(), kstDay(0)));
  if (!tallyCache || tallyCache.body !== body) ctx.waitUntil(saveTally(env, body).catch((e) => console.error("trend: 저장 실패", e && e.message)));
  return { at: Date.now(), body };
}

function saveTally(env, body) {
  return env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS tally (id INTEGER PRIMARY KEY, body TEXT NOT NULL, at TEXT NOT NULL)"),
    env.DB.prepare("INSERT OR REPLACE INTO tally (id, body, at) VALUES (1, ?, ?)").bind(body, new Date().toISOString()),
  ]);
}
async function savedTally(env) {
  const body = await env.DB.prepare("SELECT body FROM tally WHERE id = 1").first("body").catch(() => null);
  return body ? { at: 0, body } : null;
}

async function record(body, request, env, host) {
  let d;
  try {
    d = JSON.parse(body);
  } catch (e) {
    return;
  }
  if (!d || (d.k !== "view" && d.k !== "click")) return;
  const ua = request.headers.get("user-agent") || "";
  if (/bot|crawler|spider/i.test(ua)) return;
  const cut = (v, n) => String(v ?? "").slice(0, n);
  await env.DB.prepare(
    "INSERT INTO hits (ts, host, kind, name, path, sid, device, app, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(
      new Date().toISOString(),
      host,
      d.k,
      cut(d.n, 60),
      cut(d.p, 60),
      cut(d.s, 16),
      /Mobi|Android|iPhone|iPad/i.test(ua) ? "mobile" : "desktop",
      appOf(ua),
      (request.cf && request.cf.country) || ""
    )
    .run();
}

// 어느 앱·브라우저로 열었는지만 대략 나눈다(카톡 안 브라우저 비율을 보려는 목적).
function appOf(ua) {
  if (/KAKAOTALK/i.test(ua)) return "kakao";
  if (/NAVER\(/.test(ua)) return "naver";
  if (/SamsungBrowser/.test(ua)) return "samsung";
  if (/; wv\)/.test(ua)) return "webview";
  if (/Edg\//.test(ua)) return "edge";
  if (/CriOS|Chrome\//.test(ua)) return "chrome";
  if (/Safari\//.test(ua)) return "safari";
  return "other";
}

// ─── 봉사 일정 (/schedule/ 페이지) ───
// shifts: 봉사자가 직접 넣는 예약(1시간 단위, OPEN~CLOSE시 = 10~22시). 취소용 숫자 4자리는 소금+해시로만 저장.
// presence: 위원장님·부동산 대표님이 계신 시간. day = 'w0'~'w6'(매주 요일 기본) 또는 'YYYY-MM-DD'(그날만).
//   그날만 값이 있으면 요일 기본보다 우선. start=end=0 은 '안 계심'.
// host 로 나눠서 미리보기 주소에서 시험한 예약이 실제 사이트에 섞이지 않게 한다.
// 위원장·대표 시간 고치기와 아무 예약 지우기는 Worker 비밀값 ADMIN_KEY 가 있어야 한다.
const TASKS = ["접수 안내", "전단", "전화", "가가호호 방문"];
const BOOK_DAYS = 21; // 오늘부터 며칠 뒤까지 예약 가능
const OPEN = 10, CLOSE = 22; // 봉사 시간 10~22시(저녁 10시까지 봉사함). schedule/app.js 의 H0·H1 과 같아야 한다
// 홈페이지 '접수 장소' 안내 문구 기준(위원장님 월·화·목·금 11:30부터, 대표님 오후 3시경).
// 그 밖의 요일(일요일 등)은 비워 두고 위원장님이 #admin 에서 직접 정한다.
const PRESENCE_SEED = [
  ["chair", "w1", 11.5, 19], ["chair", "w2", 11.5, 19], ["chair", "w4", 11.5, 19], ["chair", "w5", 11.5, 19],
  ["owner", "w1", 15, 19], ["owner", "w2", 15, 19], ["owner", "w3", 15, 19],
  ["owner", "w4", 15, 19], ["owner", "w5", 15, 19], ["owner", "w6", 15, 19],
];

let tablesReady = null;
function ensureTables(env) {
  tablesReady ||= env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS shifts (id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT, day TEXT, start INTEGER, end INTEGER, name TEXT, task TEXT, pin TEXT, fails INTEGER DEFAULT 0, created TEXT)"
    ),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS presence (host TEXT, who TEXT, day TEXT, start REAL, end REAL, PRIMARY KEY (host, who, day))"
    ),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY)"),
  ]).then(() => migrate(env)).catch((e) => {
    tablesReady = null;
    throw e;
  });
  return tablesReady;
}

// 한 번만 하는 데이터 정리. meta 에 이름을 남겨서 다시 돌지 않게 한다(한 batch = 한 트랜잭션).
function migrate(env) {
  return env.DB.batch([
    // 10/29: 처음 넣었던 위원장님 일요일 16~19시 기본값은 근거가 없어 지운다 → 위원장님이 직접 설정
    env.DB.prepare(
      "DELETE FROM presence WHERE who = 'chair' AND day = 'w0' AND start = 16 AND end = 19 AND NOT EXISTS (SELECT 1 FROM meta WHERE k = 'drop-chair-sunday-seed')"
    ),
    env.DB.prepare("INSERT OR IGNORE INTO meta (k) VALUES ('drop-chair-sunday-seed')"),
  ]);
}

async function schedule(request, env, host) {
  await ensureTables(env);
  const today = kstDay(0);
  if (request.method === "GET") {
    let presence = (await env.DB.prepare("SELECT who, day, start, end FROM presence WHERE host = ?").bind(host).all()).results;
    if (!presence.length) {
      await env.DB.batch(
        PRESENCE_SEED.map((r) =>
          env.DB.prepare("INSERT OR IGNORE INTO presence (host, who, day, start, end) VALUES (?, ?, ?, ?, ?)").bind(host, ...r)
        )
      );
      presence = PRESENCE_SEED.map(([who, day, start, end]) => ({ who, day, start, end }));
    }
    const shifts = (
      await env.DB.prepare("SELECT id, day, start, end, name, task FROM shifts WHERE host = ? AND day >= ? ORDER BY day, start, id")
        .bind(host, today)
        .all()
    ).results;
    return json({ today, bookDays: BOOK_DAYS, tasks: TASKS, presence, shifts });
  }
  if (request.method !== "POST") return json({ error: "잘못된 요청" }, 405);

  let d;
  try {
    d = await request.json();
  } catch (e) {
    return json({ error: "잘못된 요청" }, 400);
  }
  if (!d || typeof d !== "object") return json({ error: "잘못된 요청" }, 400);
  const isAdmin = !!env.ADMIN_KEY && d.key === env.ADMIN_KEY;

  if (d.op === "check") return isAdmin ? json({ ok: true }) : json({ error: "관리 비밀번호가 맞지 않습니다" }, 403);

  if (d.op === "add") {
    const name = String(d.name ?? "").trim().slice(0, 20);
    const start = Number(d.start), end = Number(d.end);
    if (!validDay(d.day, today, BOOK_DAYS)) return json({ error: "신청할 수 없는 날짜입니다" }, 400);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < OPEN || end > CLOSE || start >= end)
      return json({ error: "시간을 다시 골라 주세요" }, 400);
    // 오늘 이미 지난 시간은 받지 않는다(지금 시각이 든 칸부터 신청 가능 — 화면의 회색 칸 기준과 같음)
    if (d.day === today && start < kstHour()) return json({ error: "이미 지난 시간입니다. 시간을 다시 골라 주세요" }, 400);
    if (!name) return json({ error: "이름을 적어 주세요" }, 400);
    if (!TASKS.includes(d.task)) return json({ error: "할 일을 골라 주세요" }, 400);
    if (!/^\d{4}$/.test(String(d.pin ?? ""))) return json({ error: "취소용 번호는 숫자 4자리입니다" }, 400);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM shifts WHERE host = ? AND day = ?").bind(host, d.day).first("n");
    if (n >= 40) return json({ error: "이 날은 신청이 너무 많습니다. 위원장님께 문의해 주세요" }, 400);
    await env.DB.prepare("INSERT INTO shifts (host, day, start, end, name, task, pin, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(host, d.day, start, end, name, d.task, await hashPin(String(d.pin)), new Date().toISOString())
      .run();
    return json({ ok: true });
  }

  if (d.op === "cancel") {
    const row = await env.DB.prepare("SELECT id, pin, fails FROM shifts WHERE host = ? AND id = ?").bind(host, Number(d.id)).first();
    if (!row) return json({ ok: true }); // 이미 지워짐
    if (!isAdmin) {
      if (row.fails >= 5) return json({ error: "번호를 여러 번 틀려 잠겼습니다. 위원장님께 문의해 주세요" }, 403);
      if (!(await checkPin(String(d.pin ?? ""), row.pin))) {
        await env.DB.prepare("UPDATE shifts SET fails = fails + 1 WHERE id = ?").bind(row.id).run();
        return json({ error: "취소용 번호가 맞지 않습니다" }, 403);
      }
    }
    await env.DB.prepare("DELETE FROM shifts WHERE id = ?").bind(row.id).run();
    return json({ ok: true });
  }

  if (d.op === "presence") {
    if (!isAdmin) return json({ error: "관리 비밀번호가 맞지 않습니다" }, 403);
    if (d.who !== "chair" && d.who !== "owner") return json({ error: "잘못된 요청" }, 400);
    const day = String(d.day ?? "");
    if (!/^w[0-6]$/.test(day) && !validDay(day, today, 60)) return json({ error: "날짜를 다시 골라 주세요" }, 400);
    if (d.start === null) {
      // 그날만 바꾼 값을 지우고 요일 기본으로 되돌림
      await env.DB.prepare("DELETE FROM presence WHERE host = ? AND who = ? AND day = ?").bind(host, d.who, day).run();
      return json({ ok: true });
    }
    const start = Number(d.start), end = Number(d.end);
    const half = (v) => Number.isInteger(v * 2);
    const off = start === 0 && end === 0;
    if (!off && (!half(start) || !half(end) || start < OPEN || end > CLOSE || start >= end))
      return json({ error: "시간을 다시 골라 주세요" }, 400);
    await env.DB.prepare("INSERT OR REPLACE INTO presence (host, who, day, start, end) VALUES (?, ?, ?, ?, ?)")
      .bind(host, d.who, day, start, end)
      .run();
    return json({ ok: true });
  }

  return json({ error: "잘못된 요청" }, 400);
}

// 한국 시간 기준 날짜 'YYYY-MM-DD' (offset 일 뒤)
function kstDay(offset) {
  return new Date(Date.now() + 9 * 3600e3 + offset * 86400e3).toISOString().slice(0, 10);
}

// 한국 시간 기준 지금 몇 시(0~23)
function kstHour() {
  return new Date(Date.now() + 9 * 3600e3).getUTCHours();
}

function validDay(day, today, maxDays) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(day)) && day >= today && day <= kstDay(maxDays);
}

async function hashPin(pin, salt = crypto.randomUUID()) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ":" + pin));
  return salt + ":" + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function checkPin(pin, stored) {
  const salt = String(stored).split(":")[0];
  return (await hashPin(pin, salt)) === stored;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

// 따옴표 안의 쉼표·줄바꿈까지 읽는 CSV 읽기(구글 시트 내보내기용)
function parseCsvRows(text) {
  const rows = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; }
    else if (c !== "\r") cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ─── 동의율 30% 축하: 박수·축하 한마디 (/api/cheer, 첫 화면 cheer/) ───
// 박수는 기기마다 한 번만 센다(cid = 브라우저가 만든 임의 번호). 한마디는 바로 공개하되 전화번호·인터넷 주소·욕설은 받지 않고,
// 같은 기기나 같은 접속에서는 10분에 1개·하루 5개까지만 받는다.
// 문제 글은 대시보드 D1 > Console 에서  UPDATE cheers SET hidden = 1 WHERE id = 번호;  로 숨긴다(지우지 않음).
// IP 는 저장하지 않는다 — 도배 제한용으로 접속별 한 방향 값(who, sha256)만 남긴다.
const CHEER_GAP = 10 * 60e3, CHEER_DAY = 5, CHEER_PAGE = 50, CHEER_NICK = 12, CHEER_MSG = 150, CHEER_AVATARS = 9;
const CHEER_BAD = ["씨발", "시발", "씨바", "ㅅㅂ", "ㅆㅂ", "병신", "븅신", "ㅂㅅ", "개새", "개색", "좆", "지랄", "ㅈㄹ", "니미", "느금", "염병", "미친놈", "미친년", "닥쳐", "새끼", "ㅅㄲ", "썅", "fuck", "shit"];

let cheerReady = null;
function ensureCheer(env) {
  cheerReady ||= env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS cheers (id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL, nick TEXT NOT NULL, av INTEGER NOT NULL, msg TEXT NOT NULL, created TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, cid TEXT, who TEXT)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS cheers_host ON cheers (host, hidden, id)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS claps (host TEXT NOT NULL, cid TEXT NOT NULL, created TEXT NOT NULL, PRIMARY KEY (host, cid))"),
  ]).catch((e) => {
    cheerReady = null;
    throw e;
  });
  return cheerReady;
}

const cheerTidy = (v) => String(v || "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim();

// 받을 수 없는 글이면 이유(화면에 그대로 보임), 괜찮으면 ""
function cheerProblem(s) {
  const flat = s.toLowerCase().replace(/[\s.\-_·,~!?^*()'"]/g, "");
  if (/\d{8,}/.test(flat) || /0\d{1,2}\D{0,2}\d{3,4}\D{0,2}\d{4}/.test(s)) return "전화번호는 적을 수 없어요.";
  if (/https?:|www\.|\.(com|net|kr|org|io|me|ly|link|xyz|co)\b|open\.kakao|@[a-z0-9]/i.test(s)) return "인터넷 주소나 메일 주소는 적을 수 없어요.";
  if (CHEER_BAD.some((w) => flat.includes(w))) return "고운 말로 적어 주세요.";
  return "";
}

async function cheerApi(request, env, host) {
  await ensureCheer(env);
  const count = () => env.DB.prepare("SELECT COUNT(*) AS n FROM cheers WHERE host = ? AND hidden = 0").bind(host).first("n");
  const claps = () => env.DB.prepare("SELECT COUNT(*) AS n FROM claps WHERE host = ?").bind(host).first("n");
  if (request.method === "GET") {
    const before = parseInt(new URL(request.url).searchParams.get("before"), 10) || 0;
    const sql = "SELECT id, nick, av, msg, created AS t FROM cheers WHERE host = ? AND hidden = 0" + (before ? " AND id < ?" : "") + " ORDER BY id DESC LIMIT ?";
    const [list, n, c] = await Promise.all([env.DB.prepare(sql).bind(...(before ? [host, before, CHEER_PAGE] : [host, CHEER_PAGE])).all(), count(), claps()]);
    return json({ count: n, claps: c, items: list.results });
  }
  if (request.method !== "POST") return json({ error: "잘못된 요청" }, 405);
  let d;
  try { d = await request.json(); } catch (e) { return json({ error: "잘못된 요청" }, 400); }
  const cid = String((d && d.cid) || "").replace(/[^0-9a-z]/gi, "").slice(0, 24);
  if (cid.length < 8) return json({ error: "잘못된 요청" }, 400);
  const now = new Date().toISOString();
  if (d.a === "clap") {
    await env.DB.prepare("INSERT OR IGNORE INTO claps (host, cid, created) VALUES (?, ?, ?)").bind(host, cid, now).run();
    return json({ claps: await claps() });
  }
  if (d.a !== "write") return json({ error: "잘못된 요청" }, 400);
  const nick = cheerTidy(d.nick), msg = cheerTidy(d.msg), av = parseInt(d.av, 10);
  if (!nick || [...nick].length > CHEER_NICK) return json({ error: `별명은 ${CHEER_NICK}자까지 적어 주세요.` }, 400);
  if ([...msg].length < 2 || [...msg].length > CHEER_MSG) return json({ error: `한마디는 2~${CHEER_MSG}자로 적어 주세요.` }, 400);
  if (!(av >= 0 && av < CHEER_AVATARS)) return json({ error: "까치를 골라 주세요." }, 400);
  const bad = cheerProblem(nick + " " + msg);
  if (bad) return json({ error: bad }, 400);
  const who = await sha256("cheer|" + host + "|" + (request.headers.get("CF-Connecting-IP") || ""));
  const dayStart = new Date(Date.parse(kstDay(0) + "T00:00:00+09:00")).toISOString();
  const { results: mine } = await env.DB.prepare("SELECT created FROM cheers WHERE host = ? AND (cid = ? OR who = ?) AND created >= ? ORDER BY id DESC")
    .bind(host, cid, who, dayStart).all();
  if (mine.length && Date.now() - Date.parse(mine[0].created) < CHEER_GAP) return json({ error: "한마디는 10분에 하나씩 남길 수 있어요. 조금 뒤에 다시 남겨 주세요." }, 429);
  if (mine.length >= CHEER_DAY) return json({ error: `하루에 ${CHEER_DAY}개까지 남길 수 있어요. 내일 또 남겨 주세요.` }, 429);
  const id = await env.DB.prepare("INSERT INTO cheers (host, nick, av, msg, created, cid, who) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id")
    .bind(host, nick, av, msg, now, cid, who).first("id");
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM cheers WHERE host = ? AND hidden = 0 AND id <= ?").bind(host, id).first("n");
  return json({ item: { id, nick, av, msg, t: now }, n });
}
