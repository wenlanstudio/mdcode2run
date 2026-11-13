"use strict"
/**
 * mr 体裁接线（M5a）验收——`node mr-genre.test.js`。
 * 核心：体裁是加法不是减法——mr 文档里普通 bash/java 块照旧可执行（Hadoop 讲义本来
 * 就是混合体），只有管线自营块（stage 片段/job 提交）收口到 runDocument；jobSpecOf
 * 的 fail-closed 只及被消费块。runDocument 走引擎门面（事件流 + RunReport 原样）。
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
  try {
    const r = fn()
    if (r && typeof r.then === "function") {
      pending.push(r.then(() => { passed += 1 }, e => failures.push(`${name}\n    ${e.message}`)))
      return
    }
    passed += 1
  } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

const HADOOP_DEFAULT = process.env.MDX_HADOOP_HOME || "D:/bigdata/hadoop/hadoop-3.1.3"
const HAS_HADOOP = fs.existsSync(path.join(HADOOP_DEFAULT, "share", "hadoop", "common"))
const HAS_JDK = (() => {
  const home = process.env.MDX_JDK_HOME || process.env.JAVA_HOME || ""
  const bin = /[\\/]bin$/.test(home) ? home : path.join(home, "bin")
  return fs.existsSync(path.join(bin, process.platform === "win32" ? "javac.exe" : "javac"))
})()

const DOC = process.env.MDX_JDK_HOME || process.env.JAVA_HOME ? "" : ""

/** 混合体标本：hdfs bash + jshell 基础 + 片段 + 提交块 + 数据块。 */
const MIXED = `---
title: t
mr-job:
  name: WordCount
  mode: unit
  types:
    in: LongWritable, Text
    map-out: Text, IntWritable
    out: Text, IntWritable
  combine: reduce
  input: data/bigdata.txt
  output: out/wordcount
---

# 准备

\`\`\`bash
hdfs dfs -mkdir -p /input
\`\`\`

\`\`\`java
System.out.println("java 基础");
\`\`\`

# 作业

\`\`\`file=data/bigdata.txt
a
a b
a b c
\`\`\`

\`\`\`java map
for (String w : value.toString().split(" ")) {
    context.write(new Text(w), new IntWritable(1));
}
\`\`\`

\`\`\`java reduce
int count = 0;
for (IntWritable v : values) count += v.get();
context.write(key, new IntWritable(count));
\`\`\`

\`\`\`bash job
hadoop jar wordcount.jar WordCountMain data/bigdata.txt out/wordcount
\`\`\`
`

const engine = createEngine({ documentDir: os.tmpdir(), documentPath: path.join(os.tmpdir(), "mr-genre.md") })

;(async () => {
  t("parse：kind=mr；普通块 runnable、管线自营块收口（加法不是减法）", () => {
    const parsed = engine.parse(MIXED)
    assert.strictEqual(parsed.kind, "mr")
    const by = f => parsed.blocks.find(b => b.lang === f && (f !== "java" || b.role === "code"))
    const bash = parsed.blocks.find(b => b.lang === "bash" && b.role === "code")
    const java = parsed.blocks.find(b => b.lang === "java" && b.role === "code")
    const map = parsed.blocks.find(b => b.stage === "map")
    const reduce = parsed.blocks.find(b => b.stage === "reduce")
    const job = parsed.blocks.find(b => b.mrOwned && b.stage === null && b.job)
    assert.ok(bash && bash.runnable, "hdfs bash 块照旧可执行")
    assert.ok(java && java.runnable, "java 基础块照旧可执行")
    assert.ok(map && !map.runnable && map.mrOwned, "map 片段收口")
    assert.ok(reduce && !reduce.runnable && reduce.mrOwned)
    assert.ok(job && !job.runnable, "提交块收口（管线自管提交）")
    // 主引擎视角：无语言的 file= 块 lang 是整串（mr 管线自析不受影响），不可执行即可
    const fileBlock = parsed.blocks.find(b => b.lang.startsWith("file="))
    assert.ok(fileBlock && !fileBlock.runnable && !fileBlock.supported, "file= 块在清单且不执行")
  })

  t("parse：无 mr-job: 的文档 kind=generic，`java map` 行为不变（现状保留）", () => {
    const parsed = engine.parse("# 章\n```java map\nx\n```\n```bash\necho hi\n```")
    assert.strictEqual(parsed.kind, "generic")
    assert.strictEqual(parsed.blocks[0].stage, null)
    assert.strictEqual(parsed.blocks[0].mrOwned, false)
    assert.strictEqual(parsed.blocks[0].runnable, true)
  })

  t("locate：管线自营块返回 null（防误投 jshell），普通块照常", () => {
    const lines = MIXED.split("\n")
    const at = needle => lines.findIndex(l => l.includes(needle))
    assert.strictEqual(engine.locate(MIXED, { line: at("context.write(new Text(value.toString().split") }), null, "map 片段")
    assert.strictEqual(engine.locate(MIXED, { line: at("hadoop jar wordcount.jar") }), null, "提交块")
    const ctx = engine.locate(MIXED, { line: at("hdfs dfs -mkdir") })
    assert.ok(ctx && ctx.family === "shell", "hdfs bash 块照常定位")
  })

  t("runDocument：fm 词汇错误 → stage=spec（事件照发，RunReport 原样）", async () => {
    const events = []
    engine.events.on("started", d => events.push(["started", d.family]))
    engine.events.on("done", d => events.push(["done", d.ok]))
    const bad = MIXED.replace("  combine: reduce", "  combien: reduce")
    const r = await engine.runDocument(bad)
    assert.strictEqual(r.stage, "spec")
    assert.strictEqual(r.ok, false)
    assert.deepStrictEqual(events[0], ["started", "hadoop"])
    assert.strictEqual(events[events.length - 1][0], "done")
    assert.strictEqual(events[events.length - 1][1], false)
  })

  t("runDocument：普通块带主引擎标注（expect=）不拦作业（辖区收窄）", async () => {
    const bad = MIXED.replace("```bash\nhdfs dfs -mkdir -p /input", "```bash expect=ok\nhdfs dfs -mkdir -p /input")
    const r = await engine.runDocument(bad)
    assert.notStrictEqual(r.stage, "collect", `普通块问题不得拦作业: ${JSON.stringify(r.diagnostics)}`)
  })

  t("jobSpecOf：被消费块拼错（map reduce 冲突）→ stage=collect 照拦", async () => {
    const bad = MIXED.replace("```java map", "```java map reduce")
    const r = await engine.runDocument(bad)
    assert.strictEqual(r.stage, "collect")
    assert.ok(r.diagnostics.some(d => d.message.includes("冲突")), JSON.stringify(r.diagnostics))
  })

  if (!HAS_JDK || !HAS_HADOOP) {
    console.log("  - 跳过 runDocument 实跑段（需 JDK + hadoop 客户端 jar）")
  } else {
    console.log("== runDocument 实跑（unit 后端，无 winutils）==")
    await t("runDocument：混合文档 unit 模式整份作业跑通，普通块不掺和", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-genre-"))
      const r = await engine.runDocument(MIXED, { docDir: dir, hadoopHome: HADOOP_DEFAULT, timeoutMs: 120000 })
      assert.strictEqual(r.ok, true, `失败：${JSON.stringify(r.diagnostics)}\n${(r.job?.stderr || "").slice(-1000)}`)
      const part = fs.readFileSync(path.join(r.artifacts.output, "part-r-00000"), "utf8")
      assert.ok(/a\t3/.test(part) && /b\t2/.test(part) && /c\t1/.test(part), part)
      assert.ok(r.artifacts.sources.every(s => !s.startsWith("hdfs")), "管线只消费 stage/file 块")
    })
  }

  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})().catch(e => { console.error("脚本自身失败:", e); process.exit(1) })
