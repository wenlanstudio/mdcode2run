"use strict"
/**
 * P1 第二刀：step 归组锚点 + RunReport.steps 按 trace 序（MR-EXECUTOR §11 第 3 项）。
 *
 * 核心回归：步骤顺序**只**来自教师录制 trace，不是 `<!--step-->` 在文档里的先后；
 * trace 可乱序可重复；executed 只查「做过且成功」的事实，不校验 hash / 代码内容。
 * 全部离线零 JDK。
 *
 * 测试壳铁律：异步用例必须 await。
 */
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { createEngine } = require("..")
const { parseSteps, stepsFromTrace } = require("../lib/mr/steps")

let passed = 0
const failures = []
const pending = []
const t = (name, fn) => {
  const p = (async () => { await fn(); passed += 1 })().catch(e => failures.push(`${name}\n    ${e.message}`))
  pending.push(p)
}

const LAB = `---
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

# 实验

<!--step id=s1 name=建目录 point=5-->
\`\`\`bash
hdfs dfs -mkdir -p /input
\`\`\`

<!--step id=s2 name=上传 point=9-->
\`\`\`bash expect=ok
hdfs dfs -put data/a.txt /input
\`\`\`

<!--step id=s3 name=复查-->
\`\`\`java todo class=WordCountMapper
（占位）
\`\`\`
`
const lineOf = needle => LAB.split("\n").findIndex(l => l.includes(needle))
const L1 = lineOf("hdfs dfs -mkdir") - 1      // 围栏开启行
const L2 = lineOf("hdfs dfs -put") - 1
const L3 = lineOf("class=WordCountMapper")
const BAD = LAB.replace("  mode: unit", "  moden: unit")

const entry = (line, ok, n, over = {}) => ({
  ch: 10, n, family: "shell", line, hash: "录制时的hash（故意与当前源码不符）",
  ok, ts: 1000 + n, src: "run", ...over,
})

t("parseSteps：id/name/point 载体 + 块/断言/todo 归属最近 step", () => {
  const { steps, problems, orphanBlocks } = parseSteps(LAB)
  assert.deepStrictEqual(problems, [])
  assert.deepStrictEqual(orphanBlocks, [])
  assert.deepStrictEqual(steps.map(s => s.id), ["s1", "s2", "s3"])
  assert.strictEqual(steps[0].name, "建目录")
  assert.strictEqual(steps[0].point, 5)
  assert.strictEqual(steps[1].point, 9)
  assert.strictEqual(steps[2].point, 7, "point 默认 7（TEACHING-SPEC §3.1）")
  assert.deepStrictEqual(steps[0].blockLines, [L1])
  assert.deepStrictEqual(steps[1].blockLines, [L2])
  assert.strictEqual(steps[1].assertLines.length, 1, "expect= 块是断言事实")
  assert.deepStrictEqual(steps[2].todoLines, [L3])
  assert.ok(steps[0].end > steps[0].line && steps[0].end === steps[1].line, "点标记，下一个 step 即本步结束")
})

t("parseSteps：首个 step 前的断言拒绝归属；围栏内的假 step 不误判", () => {
  const md = [
    "# 章",
    "```match-output run=java",
    "expected",
    "```",
    "```bash",
    "echo '<!--step id=fake-->'",
    "```",
    "<!--step id=s1-->",
    "```bash",
    "echo hi",
    "```",
  ].join("\n")
  const { steps, problems } = parseSteps(md)
  assert.strictEqual(steps.length, 1, "围栏内注释不是 step 标记")
  assert.ok(problems.some(p => p.includes("首个")), JSON.stringify(problems))
})

t("stepsFromTrace：按 trace 序输出（乱序可重复），与文档序不同", () => {
  const entries = [
    entry(L2, true, 1),      // s2 先做
    entry(L1, false, 2),     // 再回 s1，但失败
    entry(L2, true, 3),      // s2 重复
    { ch: -1, n: 1, family: "hadoop", line: -1, hash: "h", ok: true, ts: 9, src: "document" },
  ]
  const { steps, problems } = stepsFromTrace(LAB, entries)
  assert.deepStrictEqual(problems, [])
  assert.deepStrictEqual(steps.map(s => s.stepId), ["s2", "s1", "s3"], "s2 首次出现最早；s3 未开始补位在尾")
  assert.strictEqual(steps[0].executed, true)
  assert.deepStrictEqual(steps[0].outputSummary.runs, 2, "同一 step 重复执行记进 runs，不复制成两条")
  assert.strictEqual(steps[1].executed, false, "该步唯一一次执行失败")
  assert.deepStrictEqual(steps[1].outputSummary.okCount, 0)
  assert.strictEqual(steps[2].executed, false)
})

t("stepsFromTrace：executed 不校验 hash、不比对源码（学生版是派生剥离版）", () => {
  const { steps } = stepsFromTrace(LAB, [entry(L1, true, 1, { hash: "任意不匹配的hash" })])
  assert.strictEqual(steps[0].executed, true)
})

t("stepsFromTrace：assertsByStep 精确归因，未给的 step 不留臆测", () => {
  const assertsByStep = { s1: [{ kind: "counter", passed: true }] }
  const { steps } = stepsFromTrace(LAB, [entry(L1, true, 1)], { assertsByStep })
  assert.deepStrictEqual(steps[0].asserts, [{ kind: "counter", passed: true }])
  assert.deepStrictEqual(steps[2].asserts, [])
})

t("stepsOf / runDocument：门面按录制 trace 出 steps，无计分位", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-steps-"))
  const documentPath = path.join(dir, "lab.md")
  const engine = createEngine({ documentPath, documentDir: dir })
  const jsonl = [
    JSON.stringify({ v: 1, doc: documentPath }),
    JSON.stringify(entry(L2, true, 1, { ch: 10 })),
    JSON.stringify(entry(L1, true, 2, { ch: 12 })),
  ].join("\n")
  assert.strictEqual(engine.traceLoad(jsonl).loaded, 2)
  const out = engine.stepsOf(LAB)
  assert.deepStrictEqual(out.steps.map(s => s.stepId), ["s2", "s1", "s3"])
  const r = await engine.runDocument(BAD)
  assert.strictEqual(r.stage, "spec")
  assert.deepStrictEqual(r.steps.map(s => s.stepId), ["s2", "s1", "s3"])
  assert.ok(!("score" in r))
  for (const s of r.steps) assert.ok(!("score" in s) && !("passed" in s), "只报事实不算分")
})

t("无 step 标记：steps 为空，不臆造步骤", () => {
  const { steps } = stepsFromTrace("# 章\n```bash\necho hi\n```\n", [entry(2, true, 1)])
  assert.deepStrictEqual(steps, [])
})

;(async () => {
  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})()
