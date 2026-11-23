"use strict"
/**
 * P1 第一刀：runDocument 接入 journal/trace（MR-EXECUTOR §11 第 2 项）。
 *
 * 全离线：故意用 fm 词汇错误的文档让管线停在 stage=spec，零 JDK / 零 Hadoop。
 * 验的是「整份作业运行进同一条时间线」这件事，不是作业能不能跑通。
 *
 * v2（2026-11-23）：journal 全文档单桶，n 全文档递增，无 ch 分片。项目未上线，
 * v1 sidecar 直接拒载，不保留兼容迁移。
 *
 * 测试壳铁律：异步用例必须 await（照 sessions.test.js / trace.test.js 的壳）。
 */
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { createEngine } = require("..")

let passed = 0
const failures = []
const pending = []
const t = (name, fn) => {
  const p = (async () => { await fn(); passed += 1 })().catch(e => failures.push(`${name}\n    ${e.message}`))
  pending.push(p)
}

/** 合法骨架 + 一个拼错的 fm 键：spec 门禁即拦，不碰编译。 */
const DOC = `---
title: t
mr-job:
  name: WordCount
  mode: unit
  types:
    in: LongWritable, Text
    map-out: Text, IntWritable
    out: Text, IntWritable
  input: data/bigdata.txt
  output: out/wordcount
---

# 作业

\`\`\`java map
context.write(new Text("a"), new IntWritable(1));
\`\`\`
`
const BAD = DOC.replace("  mode: unit", "  moden: unit")

const mk = extra => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-trace-"))
  const documentPath = path.join(dir, "lab.md")
  return { dir, documentPath, engine: createEngine({ documentPath, documentDir: dir, ...extra }) }
}

t("runDocument：失败路径也记一条文档级 journal（src=document）", async () => {
  const { engine } = mk()
  const r = await engine.runDocument(BAD)
  assert.strictEqual(r.ok, false)
  assert.strictEqual(r.stage, "spec")
  const entries = engine.journalOf()
  assert.strictEqual(entries.length, 1)
  const e = entries[0]
  assert.strictEqual(e.n, 1)
  assert.strictEqual(e.family, "hadoop")
  assert.strictEqual(e.line, -1)
  assert.strictEqual(e.src, "document")
  assert.strictEqual(e.ok, false, "『跑过』是事实，ok 跟着 report 走")
  assert.ok(typeof e.hash === "string" && e.hash.length > 0)
  assert.ok(typeof e.ts === "number" && e.ts > 0)
})

t("runDocument：连跑两次 = 两条新序号（append 不覆盖）", async () => {
  const { engine } = mk()
  await engine.runDocument(BAD)
  await engine.runDocument(BAD + "\n<!-- 改过讲义 -->\n")
  const entries = engine.journalOf()
  assert.deepStrictEqual(entries.map(e => e.n), [1, 2])
  assert.notStrictEqual(entries[0].hash, entries[1].hash, "hash 取整篇 md，改过即变")
})

t("traceEntries：全文档扁平，按 n 升序；文档级与块级混排", async () => {
  const { documentPath, engine } = mk()
  // v2 sidecar：文档级（n=1）+ 块级 shell（n=2），加载到空引擎。
  const jsonl = [
    JSON.stringify({ v: 2, doc: documentPath }),
    JSON.stringify({ n: 1, family: "hadoop", line: -1, hash: "h", ok: true, ts: 0, src: "document" }),
    JSON.stringify({ n: 2, family: "shell", line: 20, hash: "h", ok: true, ts: 1, src: "run" }),
  ].join("\n")
  const loaded = engine.traceLoad(jsonl)
  assert.deepStrictEqual(loaded, { ok: true, loaded: 2, skipped: 0 })
  const all = engine.traceEntries()
  assert.deepStrictEqual(all.map(e => e.n), [1, 2])
  assert.strictEqual(all[0].src, "document")
  assert.strictEqual(all[1].family, "shell")
  assert.strictEqual(all[0].ch, undefined, "v2 视图无 ch")
})

t("traceLoad：v1 sidecar 直接拒载", async () => {
  const { documentPath, engine } = mk()
  const v1 = [
    JSON.stringify({ v: 1, doc: documentPath }),
    JSON.stringify({ ch: 12, n: 1, family: "shell", line: 20, hash: "h", ok: true, ts: 1, src: "run" }),
  ].join("\n")
  const loaded = engine.traceLoad(v1)
  assert.strictEqual(loaded.ok, false, "v1 必须被拒载")
  assert.strictEqual(loaded.loaded, 0)
  assert.match(loaded.error, /v1/)
  assert.strictEqual(engine.traceEntries().length, 0, "拒载后 journal 仍为空")
})

t("traceOf / traceLoad：v2 文档级条目可持久化、可合并到新引擎", async () => {
  const { documentPath, dir, engine } = mk()
  await engine.runDocument(BAD)
  const text = engine.traceOf()
  assert.ok(text.includes('"src":"document"'), text)
  assert.strictEqual(JSON.parse(text.split("\n")[0]).v, 2)
  assert.ok(JSON.parse(text.split("\n")[0]).doc === documentPath)
  const other = createEngine({ documentPath, documentDir: dir })
  assert.deepStrictEqual(other.traceLoad(text), { ok: true, loaded: 1, skipped: 0 })
  assert.strictEqual(other.traceEntries()[0].src, "document")
  assert.strictEqual(other.traceLoad(text).loaded, 0, "同 n 判重")
})

t("tracePath sidecar：记账即落盘 v2，新引擎启动自动加载", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-trace-"))
  const documentPath = path.join(dir, "lab.md")
  const tracePath = documentPath + ".trace"
  const a = createEngine({ documentPath, documentDir: dir, tracePath })
  await a.runDocument(BAD)
  assert.ok(fs.existsSync(tracePath), "首次 append 自愈头行")
  const lines = fs.readFileSync(tracePath, "utf8").split("\n").filter(Boolean)
  assert.strictEqual(lines.length, 2)
  assert.strictEqual(JSON.parse(lines[0]).v, 2)
  assert.strictEqual(JSON.parse(lines[1]).src, "document")
  const b = createEngine({ documentPath, documentDir: dir, tracePath })
  assert.strictEqual(b.traceEntries().length, 1, "启动自动加载合并")
  assert.strictEqual(b.traceEntries()[0].src, "document")
})

t("replayTrace：文档级条目不参与重演、不计入 total/stale", async () => {
  const { engine } = mk()
  await engine.runDocument(BAD)
  const res = await engine.replayTrace(BAD, { onMismatch: "stop" })
  assert.deepStrictEqual(res, { total: 0, ran: 0, stale: [], stoppedAt: null })
})

t("RunReport 原样：记账不塞计分位；无 step 标记时 steps 为空", async () => {
  const { engine } = mk()
  const r = await engine.runDocument(BAD)
  assert.ok(!("score" in r))
  assert.ok(Array.isArray(r.steps) && r.steps.length === 0, "P1 steps 接线但标本无 <!--step-->")
  assert.ok(Array.isArray(r.diagnostics) && r.asserts)
})

;(async () => {
  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})()
