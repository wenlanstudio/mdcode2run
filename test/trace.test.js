"use strict"
/**
 * trace sidecar 测试（DESIGN §7）——纯函数三件套（serialize/parse/plan）+ journal 合并。
 * 全部离线零 I/O；引擎文件落盘/重演循环由真机冒烟覆盖（见 README 手册）。
 *
 * v2（2026-11-23）：journal 全文档单桶，n 全文档递增，条目无 ch。项目未上线，
 * v1（带 ch、n 按章重置）直接拒载，不保留兼容迁移——架构不向已废弃的不合理文档妥协。
 *
 * 测试壳铁律：异步用例必须 await（照 sessions.test.js / session-run.test.js 的壳）。
 */
const assert = require("assert")
const { serializeTrace, parseTrace, planTrace } = require("../lib/trace")
const { createJournal } = require("../lib/journal")
const { fnv1a } = require("../lib/chapter")

let passed = 0
const failures = []
const pending = []
const t = (name, fn) => {
  const p = (async () => { await fn(); passed += 1 })().catch(e => failures.push(`${name}\n    ${e.message}`))
  pending.push(p)
}

const fakeEntry = over => ({ n: 1, family: "python", line: 20, hash: fnv1a("x"), ok: true, ts: 1000, src: "run", ...over })

t("serialize：首行头 v2 + 扁平逐条，无 ch", () => {
  const entries = [
    fakeEntry({ n: 1 }),
    fakeEntry({ n: 2, line: 30, src: "replay" }),
    fakeEntry({ n: 3, family: "java", line: 55 }),
  ]
  const all = serializeTrace(entries, "D:/t/lec3.md")
  const lines = all.split("\n").filter(Boolean)
  assert.equal(lines.length, 4)
  assert.deepEqual(JSON.parse(lines[0]), { v: 2, doc: "D:/t/lec3.md" })
  assert.equal(JSON.parse(lines[1]).ch, undefined, "v2 条目无 ch")
  assert.equal(JSON.parse(lines[1]).n, 1)
  assert.equal(JSON.parse(lines[2]).src, "replay")
})

t("parse：v2 正常 + 版本不符 + 文档归属不符 + 坏行计数", () => {
  const good = ['{"v":2,"doc":"a.md"}', '{"n":1,"family":"python","line":5,"hash":"h","ok":true,"ts":1}', '{"n":2,"family":"java","line":9,"hash":"h2"}'].join("\n")
  const r = parseTrace(good, "a.md")
  assert.equal(r.ok, true)
  assert.equal(r.entries.length, 2)
  assert.equal(r.entries[1].src, "run", "缺 src 补默认 run")
  assert.equal(r.entries[1].ch, undefined, "v2 不产出 ch")
  // 不受支持版本
  assert.equal(parseTrace('{"v":9,"doc":"a.md"}').ok, false)
  // 归属
  const mis = parseTrace('{"v":2,"doc":"b.md"}\n{"n":1,"line":5}', "a.md")
  assert.equal(mis.ok, false)
  assert.match(mis.error, /b\.md/)
  // 坏行只计数
  const bad = parseTrace('{"v":2,"doc":"a.md"}\n不是json\n{"n":1}\n{"n":2,"line":7}', "a.md")
  assert.equal(bad.ok, true)
  assert.equal(bad.bad, 2, "不是json + 缺 line 的行都算坏行")
  assert.equal(bad.entries.length, 1)
})

t("v1 sidecar 直接拒载：不保留兼容迁移", () => {
  const v1 = [
    '{"v":1,"doc":"a.md"}',
    '{"ch":0,"n":1,"family":"python","line":5,"hash":"h","ok":true,"ts":1}',
    '{"ch":40,"n":1,"family":"java","line":55,"hash":"h","ok":true,"ts":3}',
  ].join("\n")
  const r = parseTrace(v1, "a.md")
  assert.equal(r.ok, false, "v1 必须被拒载")
  assert.equal(r.entries.length, 0)
  assert.match(r.error, /v1/)
  assert.match(r.error, /仅支持 v2/)
})

t("round-trip：serialize → parse 还原等价", () => {
  const entries = [
    fakeEntry({ n: 1 }),
    fakeEntry({ n: 2, ok: false, src: "trace", ts: 2000 }),
    fakeEntry({ n: 3, family: "shell", line: 99 }),
  ]
  const { ok, entries: back } = parseTrace(serializeTrace(entries, "d.md"), "d.md")
  assert.equal(ok, true)
  assert.equal(back.length, 3)
  assert.deepEqual(back.map(e => e.n), [1, 2, 3])
  assert.equal(back[1].ok, false)
  assert.equal(back[1].src, "trace")
})

t("planTrace：src=document 的整份作业运行标 skip，不按块判 stale", () => {
  const parsed = { blocks: [], fences: [] }
  const entries = [fakeEntry({ src: "document", line: -1, hash: fnv1a("整篇文档") })]
  const plan = planTrace(entries, parsed)
  assert.equal(plan[0].action, "skip")
  assert.equal(plan[0].blockIndex, -1)
  // 与块级条目混排时互不干扰
  const mixed = planTrace([
    ...entries,
    fakeEntry({ line: 10, hash: fnv1a("x"), src: "run" }),
  ], { blocks: [{ line: 10, runnable: true }], fences: [{ code: "x" }] })
  assert.deepEqual(mixed.map(s => s.action), ["skip", "run"])
})

t("parse/round-trip：document 来源不被回落成 run", () => {
  const one = serializeTrace([fakeEntry({ n: 1, src: "document", line: -1 })], "d.md")
  assert.equal(JSON.parse(one.split("\n")[1]).src, "document")
  const { ok, entries } = parseTrace(one, "d.md")
  assert.equal(ok, true)
  assert.equal(entries[0].src, "document")
})

t("planTrace：hash 一致 run；源码变了/块没了/不可执行 → stale", () => {
  const codeA = "print(1)"
  const codeB = "print(2)"
  const parsed = {
    blocks: [
      { line: 10, index: 0, runnable: true },
      { line: 20, index: 1, runnable: false },   // demo 块（录制后改成了 demo）
      // line 30 的块被删了
    ],
    fences: [{ code: codeA }, { code: codeB }],
  }
  const entries = [
    fakeEntry({ line: 10, hash: fnv1a(codeA) }),   // 一致 → run
    fakeEntry({ line: 10, hash: fnv1a("已改") }),   // 源码变了 → stale
    fakeEntry({ line: 20, hash: fnv1a(codeB) }),   // 不可执行 → stale
    fakeEntry({ line: 30, hash: fnv1a(codeB) }),   // 块没了 → stale
  ]
  const plan = planTrace(entries, parsed)
  assert.deepEqual(plan.map(s => s.action), ["run", "stale", "stale", "stale"])
})

t("journal.merge：同 n 判重跳过；乱序合入按 n 排序", () => {
  const j = createJournal()
  assert.equal(j.record({ family: "python", line: 1, hash: "a", ok: true, ts: 1 }), 1)
  assert.equal(j.record({ family: "python", line: 2, hash: "b", ok: true, ts: 2 }), 2)
  assert.equal(j.merge(fakeEntry({ n: 2 })), false, "同 n 判重")
  assert.equal(j.merge(fakeEntry({ n: 3, line: 3 })), true)
  assert.equal(j.of().length, 3)
  assert.deepEqual(j.of().map(e => e.n), [1, 2, 3])
})

t("journal.all：全文档扁平视图，按 n 升序", () => {
  const j = createJournal()
  j.record({ family: "python", line: 20, hash: "h", ok: true, ts: 1 })
  j.record({ family: "java", line: 55, hash: "h", ok: true, ts: 2 })
  const all = j.all()
  assert.equal(all.length, 2)
  assert.equal(all[0].n, 1)
  assert.equal(all[0].line, 20)
  assert.equal(all[1].family, "java")
})

;(async () => {
  await Promise.all(pending)   // 异步用例的断言全部落定后才许汇总（测试壳铁律）
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})()
