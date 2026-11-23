"use strict"
/**
 * 引擎级测试（index.js 门面）：解析/定位/一次性执行/事件流/会话执行/重放/销毁。
 * 真实解释器用例沿用原项目约定门控：MDX_PYTHON（默认 anaconda）、MDX_JDK_HOME
 * （默认 jdk-17 路径）；解释器不存在时跳过对应段，不算失败。
 * `node engine.test.js`
 */
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { createEngine } = require("..")
const { fnv1a } = require("../lib/chapter")

const failures = []
const test = (name, fn) => Promise.resolve()
  .then(fn)
  .then(() => console.log(`  ✓ ${name}`))
  .catch(e => { failures.push(name); console.error(`  ✗ ${name}\n    ${e?.message ?? e}`) })

const PYTHON = process.env.MDX_PYTHON || "D:/ProgramData/anaconda3/python.exe"
const JDK = process.env.MDX_JDK_HOME || "D:/Program Files/Java/jdk-17.0.20.1"

// 文档身份用真实存在的目录：本机执行的 cwd / 会话 key 都靠它（tmp 下稳定存在）
const DOC_DIR = os.tmpdir()
const DOC_PATH = path.join(DOC_DIR, "mdcode2run-engine-test.md")

// ── 标本：两章、多语言、带角色标注与 front-matter ──
const DOC = `---
title: 引擎测试
code-exec:
  python:
    PYTHON_PATH: ${PYTHON}
---

# 第一章

\`\`\`bash
echo hello-mdcode2run
\`\`\`

\`\`\`python demo
x = 1  # 示意
\`\`\`

\`\`\`python
x = 40
\`\`\`

# 第二章

\`\`\`python
print(x + 2)
\`\`\`

\`\`\`xml
<not-executable/>
\`\`\`
`

const lineOf = needle => {
  const idx = DOC.split("\n").findIndex(l => l.includes(needle))
  assert.ok(idx >= 0, `fixture 找不到行：${needle}`)
  return idx
}

const main = async () => {
  console.log("== 引擎：解析与定位 ==")
  const engine = createEngine({ documentPath: DOC_PATH, documentDir: DOC_DIR })

  await test("parse：块清单带语言族 / 角色 / 可执行性", () => {
    const parsed = engine.parse(DOC)
    const byLang = Object.fromEntries(parsed.blocks.map(b => [b.lang, b]))
    assert.strictEqual(parsed.blocks.length, 5)
    assert.strictEqual(byLang.bash.family, "shell")
    assert.strictEqual(byLang.bash.runnable, true)
    assert.strictEqual(byLang.python.role, "code")     // 两个 python 块同名，取第一个
    assert.strictEqual(byLang.xml.supported, false)
    assert.strictEqual(byLang.xml.runnable, false)
    // demo 角色的 python 块：语言支持但不可执行
    const demo = parsed.blocks.find(b => b.role === "demo")
    assert.ok(demo && !demo.runnable)
  })

  await test("parse：章与 front-matter（无围栏的隐式首章被过滤）", () => {
    const parsed = engine.parse(DOC)
    assert.deepStrictEqual(parsed.chapters.map(c => c.title), ["第一章", "第二章"])
    assert.strictEqual(parsed.fm.codeExec.python.PYTHON_PATH, PYTHON)
  })

  await test("parse：expect 标注进块视图；expect 与 file= 冲突 → invalid 不可执行", () => {
    const md = "# 章\n```python expect=42\n1 + 2\n```\n```text file=a.txt expect=@a\nx\n```"
    const parsed = engine.parse(md)
    assert.strictEqual(parsed.blocks[0].expect, "42")
    assert.strictEqual(parsed.blocks[0].runnable, true)
    assert.strictEqual(parsed.blocks[1].role, "invalid")
    assert.strictEqual(parsed.blocks[1].runnable, false)
  })

  await test("parse/locate：file=../ 标 document 作用域，会话带 docDir", () => {
    const md = "# 章\n```java file=../code/Main.java\nclass X {}\n```\n```java\n1 + 1\n```"
    const parsed = engine.parse(md)
    assert.strictEqual(parsed.blocks[0].fileScope, "document")
    assert.strictEqual(parsed.blocks[1].fileScope, "chapter")
    const ctx = engine.locate(md, { code: "1 + 1", lang: "java" })
    assert.ok(ctx)
    assert.strictEqual(ctx.session.docDir, DOC_DIR)
  })

  await test("file 块可点自执行：text/csv 标记也 runnable，▶ 只写自己不建会话", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "md2r-file-run-"))
    const docPath = path.join(dir, "doc.md")
    const md = [
      "# 章",
      "```text file=../code/data.csv",
      "a,b",
      "1,2",
      "```",
      "```csv file=other.csv",
      "x,y",
      "```",
    ].join("\n")
    fs.writeFileSync(docPath, md, "utf8")
    const engine = createEngine({ documentPath: docPath, documentDir: path.join(dir, "doc") })
    const parsed = engine.parse(md)
    assert.strictEqual(parsed.blocks[0].runnable, true, "text 标记的 file 块应可点")
    assert.strictEqual(parsed.blocks[0].family, "file")
    assert.strictEqual(parsed.blocks[1].runnable, true, "csv 标记的 file 块应可点")

    const a = engine.locate(md, { line: parsed.blocks[0].line })
    const b = engine.locate(md, { line: parsed.blocks[1].line })
    assert.ok(a && b, "两个 file 块都该能 locate")
    await engine.run(a)
    const targetA = path.resolve(dir, "code/data.csv")
    assert.ok(fs.existsSync(targetA), "点 ▶ 应写文档同级 code/data.csv")
    assert.strictEqual(fs.readFileSync(targetA, "utf8").trim(), "a,b\n1,2")
    assert.ok(!fs.existsSync(path.join(os.tmpdir(), "md-exec-chapters", "other.csv")), "未点的块不应被顺带物化")

    await engine.run(b)
    const targetB = path.join(os.tmpdir(), "md-exec-chapters", fnv1a(docPath), "other.csv")
    assert.ok(fs.existsSync(targetB), "点第二个 file 块写文档工作目录里的 other.csv")
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test("locate（按行）：会话身份 = 文档路径 + 语言族；journal 全文档单桶", () => {
    const ctx = engine.locate(DOC, { line: lineOf("print(x + 2)") })
    assert.ok(ctx, "应定位到块")
    assert.strictEqual(ctx.family, "python")
    assert.strictEqual(ctx.meta.role, "code")
    assert.strictEqual(ctx.session.key, `${DOC_PATH}#python`)
    assert.strictEqual(ctx.session.workdirKey, DOC_PATH)   // 工作目录全文档一份
    assert.strictEqual(ctx.session.chapter, "第二章")
    // 全文档 fences：第二章的块在整篇里排第 4 个围栏（bash / demo-py / py / py）
    assert.strictEqual(ctx.session.fences.length, DOC.match(/```/g).length / 2)
    assert.strictEqual(ctx.session.position, 3)
  })

  await test("locate：demo 块与不支持语言返回 null", () => {
    assert.strictEqual(engine.locate(DOC, { line: lineOf("x = 1  # 示意") }), null)
    assert.strictEqual(engine.locate(DOC, { line: lineOf("<not-executable/>") }), null)
  })

  console.log("== 引擎：一次性执行与事件 ==")

  await test("run：bash 一次性执行，stdout 流式外发 + started/done 事件", async () => {
    const ctx = engine.locate(DOC, { line: lineOf("echo hello-mdcode2run") })
    const chunks = []
    const events = []
    engine.events.on("started", d => events.push(["started", d.family]))
    engine.events.on("chunk", d => events.push(["chunk", d.stream]))
    engine.events.on("done", d => events.push(["done", d.ok]))
    const result = await engine.run(ctx, { onChunk: c => chunks.push(c) })
    assert.strictEqual(result.ok, true, result.error)
    assert.ok(result.stdout.includes("hello-mdcode2run"), result.stdout)
    assert.ok(chunks.some(c => c.stream === "stdout" && c.text.includes("hello")), "onChunk 应收到流")
    assert.deepStrictEqual(events[0], ["started", "shell"])
    assert.strictEqual(events[events.length - 1][0], "done")
    assert.strictEqual(events[events.length - 1][1], true)
  })

  await test("run：checkRuntime 失败走契约（不抛异常）——文档无前言时配置层说了算", async () => {
    const cold = createEngine({
      config: { python: { PYTHON_PATH: "D:/不存在的/python.exe" } },
      documentPath: path.join(DOC_DIR, "mdcode2run-engine-cold.md"),
    })
    const md = "# 章\n```python\nx = 1\n```"
    const ctx = cold.locate(md, { line: 2 })
    const result = await cold.run(ctx)
    assert.strictEqual(result.ok, false)
    assert.ok(result.error.includes("PYTHON_PATH"), result.error)
  })

  await test("run：seq 全族回填——一次性族/file 块结果也带 session.seq，同章跨族一条时间线", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "md2r-seq-"))
    const docPath = path.join(dir, "doc.md")
    const md = [
      "# 章",
      "```bash",
      "echo one",
      "```",
      "```text file=out.csv",
      "a,b",
      "```",
      "```bash",
      "echo three",
      "```",
    ].join("\n")
    fs.writeFileSync(docPath, md, "utf8")
    fs.mkdirSync(path.join(dir, "doc"), { recursive: true })
    const e = createEngine({ documentPath: docPath, documentDir: path.join(dir, "doc") })
    try {
      const parsed = e.parse(md)
      const runAt = i => e.run(e.locate(md, { line: parsed.blocks[i].line }))
      const r1 = await runAt(0)
      assert.strictEqual(r1.ok, true, r1.error)
      assert.strictEqual(r1.session?.seq, 1, "shell 一次性族应带章内序号")
      const r2 = await runAt(1)
      assert.strictEqual(r2.session?.seq, 2, "file 块也记账，跨族同一章同一条时间线")
      const r3 = await runAt(2)
      assert.strictEqual(r3.session?.seq, 3)
      assert.ok(!("stale" in (r3.session ?? {})), "一次性族不装会话 HUD 字段")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // ── 真实解释器：会话执行 / 重放 / 销毁（解释器缺失时整段跳过） ──
  if (!fs.existsSync(PYTHON)) {
    console.log(`== 跳过会话执行段：解释器不存在 ${PYTHON}（可用 MDX_PYTHON 覆盖）==`)
  } else {
    console.log("== 引擎：文档会话（真实 python）==")
    // 配置层给解释器（与 DOC 前言同一台 anaconda）——无前言的 md 也能跑
    const pyEngine = createEngine({ config: { python: { PYTHON_PATH: PYTHON } }, documentPath: DOC_PATH })

    await test("run：一篇 md 一个 notebook——跨章共享命名空间；journal 全文档单桶", async () => {
      // 先清掉旧会话：上轮测试可能留下了第一章的 x
      const ctx0 = pyEngine.locate(DOC, { line: lineOf("x = 40") })
      pyEngine.resetSession(ctx0)
      const ctx1 = pyEngine.locate(DOC, { line: lineOf("x = 40") })
      const r1 = await pyEngine.run(ctx1)
      assert.strictEqual(r1.ok, true, r1.error)
      assert.ok(r1.session, "会话结果应带 session 信息")
      assert.strictEqual(r1.session.chapter, "第一章")
      assert.strictEqual(typeof r1.session.seq, "number", "会话族也带章内序号（▶ ran #N）")
      // 第二章直接跑：变量跨章共享（一篇 md = 一个 notebook，章不是会话边界）
      const ctx2 = pyEngine.locate(DOC, { line: lineOf("print(x + 2)") })
      const r2 = await pyEngine.run(ctx2)
      assert.strictEqual(r2.ok, true, r2.error)
      assert.ok(r2.stdout.includes("42"), r2.stdout)
      assert.ok(r2.session.ran >= 1)
      // journal 全文档单桶：两条记录同在一条时间线（n 连续递增）
      assert.strictEqual(pyEngine.journalOf().length >= 2, true)
    })

    await test("replay：从本文档第一个可跑块连跑到目标块，只有最后一块进 onChunk", async () => {
      const md2 = "# 章\n```python\nx = 40\n```\n```python\nprint(x + 2)\n```\n```python\nprint(x * 2)\n```"
      const lines = md2.split("\n")
      const ctx = pyEngine.locate(md2, { line: lines.findIndex(l => l.includes("print(x * 2)")) })
      const chunks = []
      const r = await pyEngine.replay(ctx, { onChunk: c => chunks.push(c.text) })
      assert.strictEqual(r.ok, true, r.error)
      assert.strictEqual(r.session.replayed, true)
      assert.strictEqual(r.session.total, 3)
      assert.ok(r.stdout.includes("80"), r.stdout)   // 重放语义：只有最后一块的输出进结果（42 是中间块，不进）
      // 中间块的流不进终端（重放的意义是"恢复状态"）：42 不得出现在 chunk 里
      assert.ok(chunks.some(t => t.includes("80")), "最后一块的输出应流式外发")
      assert.ok(!chunks.some(t => t.includes("42")), "中间块的输出不该流式外发")
    })

    await test("replay：跨章连跑——前章变量在会话里累积，重演跨章不断链", async () => {
      const three = [
        "# 第一章", "```python", "x = 40", "```",
        "# 第二章", "```python", "y = x + 2", "```",
        "# 第三章", "```python", "y * 2", "```",
      ].join("\n")
      const at = needle => three.split("\n").findIndex(l => l.includes(needle))
      const ctx = pyEngine.locate(three, { line: at("y * 2") })
      assert.strictEqual(ctx.session.fences.length, 3)
      const r = await pyEngine.replay(ctx)
      assert.strictEqual(r.ok, true, r.error)
      assert.ok(r.text.includes("84"), `跨章变量累积应回显 84：${r.text}`)   // 40 → 42 → 84
      assert.strictEqual(r.session.total, 3)
    })

    await test("resetSession：销毁后状态归零", async () => {
      const md3 = "# 章\n```python\ny = 7\n```\n```python\nprint(y)\n```"
      const lines = md3.split("\n")
      const ctx = pyEngine.locate(md3, { line: lines.findIndex(l => l === "y = 7") })
      assert.strictEqual((await pyEngine.run(ctx)).ok, true)
      const ctx2 = pyEngine.locate(md3, { line: lines.findIndex(l => l === "print(y)") })
      assert.strictEqual((await pyEngine.run(ctx2)).ok, true)
      pyEngine.resetSession(ctx2)
      const r = await pyEngine.run(ctx2)
      assert.strictEqual(r.ok, false, "销毁会话后 y 应不存在")
    })

    await test("expect=：输出面命中 ok:true；不命中 ok:false + expect 结构", async () => {
      const md = "# 章\n```python expect=42\n40 + 2\n```\n```python expect=999\n1 + 1\n```"
      const lines = md.split("\n")
      const hit = pyEngine.locate(md, { line: lines.findIndex(l => l.includes("40 + 2")) })
      const r1 = await pyEngine.run(hit)
      assert.strictEqual(r1.ok, true, r1.error)
      const miss = pyEngine.locate(md, { line: lines.findIndex(l => l.includes("1 + 1")) })
      const r2 = await pyEngine.run(miss)
      assert.strictEqual(r2.ok, false)
      assert.ok(r2.expect, "不命中应带 expect 结构")
      assert.strictEqual(r2.expect.target, "stdout")
      assert.strictEqual(r2.expect.expected, "999")
      assert.ok(r2.expect.actual.includes("2"), r2.expect.actual)
      assert.ok(r2.error.includes("断言未通过"), r2.error)
    })

    await test("expect=@路径：文件产物存在非空核对（会话 cwd 即章工作目录）", async () => {
      const md = "# 章\n```python expect=@out.txt\nopen(\"out.txt\", \"w\").write(\"hello\")\n```"
      const ctx = pyEngine.locate(md, { line: 2 })
      const r = await pyEngine.run(ctx)
      assert.strictEqual(r.ok, true, r.error)
      const md2 = "# 章\n```python expect=@nope.txt\nx = 1\n```"
      const ctx2 = pyEngine.locate(md2, { line: 2 })
      const r2 = await pyEngine.run(ctx2)
      assert.strictEqual(r2.ok, false)
      assert.ok(r2.expect.actual.includes("不存在"), r2.expect.actual)
    })

    await test("run line：会话族逐行执行共享变量（放映态，2026-11-17）", async () => {
      const md = "# 章\n```python\nx = 10\ny = x * 2\nprint(y)\n```"
      const ctx = pyEngine.locate(md, { line: 2 })
      assert.ok(ctx.session, "会话族应有会话上下文")
      // 逐行追加：第 0 行定义 x、第 1 行引用 x、第 2 行打印 y —— 共享命名空间
      assert.strictEqual((await pyEngine.run(ctx, { src: "present", line: 0 })).ok, true)
      assert.strictEqual((await pyEngine.run(ctx, { src: "present", line: 1 })).ok, true)
      const r2 = await pyEngine.run(ctx, { src: "present", line: 2 })
      assert.strictEqual(r2.ok, true, r2.error)
      assert.ok(r2.stdout.includes("20"), `共享变量应打印 20，实际：${r2.stdout}`)
    })

    await test("run line：行号越界走契约、非会话族拒绝", async () => {
      const md = "# 章\n```python\nx = 1\n```"
      const ctx = pyEngine.locate(md, { line: 2 })
      const bad = await pyEngine.run(ctx, { src: "present", line: 99 })
      assert.strictEqual(bad.ok, false)
      assert.ok(bad.error.includes("行号越界"), bad.error)
      // 非会话族（无章上下文的一次性 bash）→ 拒绝逐行
      const bashMd = "```bash\necho hi\n```"
      const bashCtx = pyEngine.locate(bashMd, { line: 1 })
      const rb = await pyEngine.run(bashCtx, { src: "present", line: 0 })
      assert.strictEqual(rb.ok, false)
      assert.ok(rb.error.includes("会话族"), rb.error)
    })
  }

  // ── 真实 JDK：一次性 eval（缺失时跳过） ──
  const javaExe = ["bin/java", "bin/java.exe"].map(p => `${JDK}/${p}`).find(p => fs.existsSync(p))
  if (!javaExe) {
    console.log(`== 跳过 java 段：JDK 不存在 ${JDK}（可用 MDX_JDK_HOME 覆盖）==`)
  } else {
    console.log("== 引擎：java 一次性 eval（真实 JDK）==")
    await test("run：jshell 表达式回显值", async () => {
      const javaEngine = createEngine({ config: { java: { JAVA_HOME: JDK } }, documentPath: path.join(DOC_DIR, "mdcode2run-engine-j.md") })
      const md = "# 章\n```jshell\n1 + 1;\n```"
      const ctx = javaEngine.locate(md, { line: 2 })
      assert.ok(ctx && ctx.family === "java")
      const r = await javaEngine.run(ctx, { timeout: 120000 })
      assert.strictEqual(r.ok, true, r.error)
      assert.ok((r.stdout + r.text).includes("2"), `${r.stdout} / ${r.text}`)
    })
  }

  engine.dispose()
  console.log(failures.length ? `\n失败 ${failures.length} 项：\n  - ${failures.join("\n  - ")}` : "\n全部通过")
  process.exit(failures.length ? 1 : 0)
}

main().catch(e => { console.error("脚本自身失败:", e); process.exit(1) })
