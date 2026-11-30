// 동의율 집계(tally.mjs) 시험: node tools/tests/tally_test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";
import { tally, zoneOf, dayOf, FIRST, FIRST_UNKNOWN, FIRST_DAY } from "../../tally.mjs";

const A = JSON.parse(fs.readFileSync(new URL("../../volunteer/addr.json", import.meta.url), "utf8"));
const today = "2026-11-30";

// 지난 공모 = 190명
assert.equal(Object.values(FIRST).reduce((a, b) => a + b, FIRST_UNKNOWN), 190);

// 주소 → 구역
for (const [q, want] of [["346-92 정감타운 301호", "346-A"], ["346-133 정감타운 301", "346-A"], ["345-5호 베스트빌 302", "345"], ["화곡동 343 - 28 한양빌라", "343"],
  ["345-28 강남빌라", "345"], ["347-72", "347"], ["346-5 대우빌라", null], ["246-86", null], ["곰달래로 19나길 15 201호", "346-A"], ["다솜 203호", "422"], ["", null]]) {
  assert.equal(zoneOf(q, A), want, q);
}

// 날짜 칸
for (const [q, want] of [["11/3", "2026-11-03"], ["10-30", "2026-10-30"], ["10/20~21", "2026-10-21"], ["11/29 ", "2026-11-29"], ["11월 5일", "2026-11-05"], ["2026-11-29", "2026-11-29"], ["", null], ["12/29", null], ["13/1", null]]) {
  assert.equal(dayOf(q, today), want, q);
}

// 줄 수 그대로: 같은 사람·같은 집이 또 있어도 한 줄 = 한 명, 빈 줄(순번만)은 세지 않음, 머리글 첫 칸이 바뀌어도 읽음
const row = (n, name, addr, date) => [String(n), name, addr, "", "", date, "", ""];
const rows = [["g", "성명", "토지등 물건의 주소", "주민등록상 주소", "연락처", "날짜", "기타", "시트 연결"],
  row(1, "가", "343-28 한양빌라 401", "10/20~21"), row(2, "가", "343-28 한양빌라 401", "10/22"), row(3, "나", "346-5", "10-22"),
  row(4, "다", "423-7", ""), row(5, "라", "422-3", "12/29"), row(6, "", "", "")];
const t = tally(rows, A, today);
assert.equal(t.roster, 5);
assert.deepEqual(t.points, [{ day: FIRST_DAY, agree: 190 }, { day: "2026-10-21", agree: 191 }, { day: "2026-10-22", agree: 195 }]);
assert.equal(t.zones["343"], FIRST["343"] + 2);
assert.equal(t.unknown, FIRST_UNKNOWN + 1);
assert.equal(Object.values(t.zones).reduce((a, b) => a + b, t.unknown), 195);
assert.throws(() => tally([rows[0]], A, today));
console.log("통과");
