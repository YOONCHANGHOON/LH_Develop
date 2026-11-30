// ─── 동의율 집계 (/api/trend) ───
// 11/30부터: 동의 = 지난 공모(1차) 190명 + 이번 명부(2차) 줄 수. 중복·이름·번호는 가리지 않고 명부에 적힌 수 그대로 센다.
// 날짜는 명부 '날짜' 칸을 그대로 쓰고, 번지별 수는 주소의 지번만 보고 나눈다. 지번으로 구역을 알 수 없는 줄은 '번지 미확인'(전체에만 들어감).
// 응답에는 개수만 나간다(이름·주소·번호 없음).

// 지난 공모 신청서에 적힌 의향 인원 190명의 번지별 수. 두 구역 이상에 집이 있는 분은 명단에 먼저 적힌 집으로 센다.
// 지번이 틀린 줄은 등기로 바로잡은 집을 쓰고, 끝내 알 수 없는 4명(18·90·96·173번)은 미확인.
export const FIRST = { "343": 18, "344": 6, "345": 12, "346-A": 26, "346-B": 30, "346-C": 22, "346-D": 8, "346-E": 5,
  "347": 10, "348-A": 0, "348-B": 7, "422": 7, "423": 27, "426": 8 };
export const FIRST_UNKNOWN = 4;
export const FIRST_DAY = "2026-10-19"; // 그래프 시작점 — 이번 명부 접수를 시작한 날

// 명부 주소 → 구역. 지번 → 부속 지번 → 도로명 → 건물 이름 순. 지번이 목록에 없어도 앞번호가 그대로 구역이면(343·345·347 등, 346·348은 나뉘어 있어 안 됨) 그 구역으로 본다.
export function zoneOf(text, A) {
  const s = String(text || "");
  const m = s.match(/(?<!\d)(\d{3})\s*[-–]\s*(\d{1,3})/);
  if (m) {
    const lot = m[1] + "-" + Number(m[2]);
    const z = A.lots[lot] || A.lots[(A.atch || {})[lot]];
    if (z) return z;
    return Object.values(A.lots).includes(m[1]) ? m[1] : null;
  }
  const r = s.replace(/(로|길)\s+(?=\d+[가-힣]*길)/g, "$1").match(/([가-힣\d]+(?:로|길))\s*(\d+)(?:\s*-\s*(\d+))?/);
  const road = r && (A.roads[r[1] + r[2] + (r[3] ? "-" + r[3] : "")] || A.roads[r[1] + r[2]]);
  if (road) return A.lots[road] || null;
  const flat = s.replace(/\s+/g, "");
  const zs = new Set(Object.keys(A.names || {}).filter((n) => flat.includes(n.replace(/\s+/g, ""))).flatMap((n) => A.names[n]).map((l) => A.lots[l]).filter(Boolean));
  return zs.size === 1 ? [...zs][0] : null;
}

// 명부 '날짜' 칸 → 'YYYY-MM-DD'. "11/3"·"10-30"·"10/20~21"(끝 날짜)을 읽는다. 못 읽거나 오늘보다 뒤면 null.
export function dayOf(text, today) {
  const m = String(text || "").replace(/^\s*20\d\d\s*[/.\-년]\s*/, "").match(/(\d{1,2})\s*[/.\-월]\s*(\d{1,2})(?:\s*~\s*(\d{1,2})(?!\s*[/\d]))?/);
  if (!m) return null;
  const mo = +m[1], d = +(m[3] || m[2]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const day = `${mo >= 10 ? 2026 : 2027}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return day > today ? null : day;
}

// rows = 명부 시트 줄(첫 줄 머리글). 이름이나 주소가 적힌 줄을 한 명으로 센다.
export function tally(rows, A, today) {
  const head = (rows[0] || []).map((t) => t.trim());
  const at = (name, fallback) => (head.includes(name) ? head.indexOf(name) : fallback);
  const c = { name: at("성명", 1), addr: at("토지등 물건의 주소", 2), date: at("날짜", 5) };
  const zones = { ...FIRST }, byDay = {};
  let roster = 0, unknown = FIRST_UNKNOWN, prev = FIRST_DAY;
  for (const r of rows.slice(1)) {
    const addr = (r[c.addr] || "").trim();
    if (!(r[c.name] || "").trim() && !addr) continue;
    roster++;
    const z = zoneOf(addr, A);
    if (z in zones) zones[z]++;
    else unknown++;
    prev = dayOf(r[c.date], today) || prev; // 날짜가 비었거나 못 읽는 줄은 바로 윗줄 날짜로 친다
    byDay[prev] = (byDay[prev] || 0) + 1;
  }
  if (!roster) throw new Error("명부에서 읽은 줄이 없음");
  const first = Object.values(FIRST).reduce((a, b) => a + b, FIRST_UNKNOWN);
  let agree = first;
  byDay[FIRST_DAY] ||= 0;
  const points = Object.keys(byDay).sort().map((day) => ({ day, agree: (agree += byDay[day]) }));
  return { points, first, roster, zones, unknown };
}
