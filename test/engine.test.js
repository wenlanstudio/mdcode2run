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

  await test("run：seq 全族回填——file 块结果也带 session.seq，同章跨族一条时间线", async () => {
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
      assert.strictEqual(r1.session?.seq, 1, "shell 会话族应带章内序号")
      const r2 = await runAt(1)
      assert.strictEqual(r2.session?.seq, 2, "file 块也记账，跨族同一章同一条时间线")
      const r3 = await runAt(2)
      assert.strictEqual(r3.session?.seq, 3)
      // 2026-11-24 shell 会话化：bash 块升级为会话族，带完整 HUD 字段（ran/total/stale）
      assert.strictEqual(typeof r3.session?.stale, "number", "shell 会话族带 stale 计数")
      assert.strictEqual(typeof r3.session?.ran, "number", "shell 会话族带 ran 计数")
    } finally {
      // 会话 bash 的 cwd 在文档目录里：必须先销毁会话（杀进程树）再删目录，
      // 否则 Windows 目录锁 EPERM；taskkill 是异步 spawn，再给 rm 一次重试
      try { e.dispose() } catch { /* best effort */ }
      for (let i = 0; i < 5; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break } catch { /* bash 还没死透，稍候重试 */ }
        await new Promise(r => setTimeout(r, 150))
      }
    }
  })

  // ── 真实 bash：会话执行（2026-11-24 shell 会话化；bash 人人都有，不设门控） ──
  console.log("== 引擎：文档会话（真实 bash）==")
  const shEngine = createEngine({ documentPath: path.join(DOC_DIR, "mdcode2run-engine-sh.md") })
  const shSub = path.join(DOC_DIR, "mdcode2run-sh-sess-sub")
  try { fs.mkdirSync(shSub, { recursive: true }) } catch { /* already there */ }

  await test("run：bash 跨块共享 cwd/env（会话化核心语义，2026-11-24）", async () => {
    const md = [
      "# 章",
      "```bash",
      `cd "${shSub.split("\\").join("/")}"`,
      "SESV=hello-session",
      "```",
      "```bash",
      'echo "PWD=$(basename $(pwd)) V=$SESV"',
      "```",
    ].join("\n")
    const lines = md.split("\n")
    const r1 = await shEngine.run(shEngine.locate(md, { line: lines.findIndex(l => l.startsWith("cd ")) }))
    assert.strictEqual(r1.ok, true, r1.error)
    const r2 = await shEngine.run(shEngine.locate(md, { line: lines.findIndex(l => l.includes("PWD=")) }))
    assert.strictEqual(r2.ok, true, r2.error)
    assert.ok(r2.stdout.includes("mdcode2run-sh-sess-sub"), `cwd 应跨块持久：${r2.stdout}`)
    assert.ok(r2.stdout.includes("hello-session"), `env 应跨块持久：${r2.stdout}`)
    assert.ok(r2.session?.ran >= 1, "会话族应带 ran/total HUD")
  })

  await test("run line：bash 逐行共享状态（放映态终端式教学）", async () => {
    const md = "# 章\n```bash\nLMV=line-mode\n```\n```bash\necho LMV=$LMV\n```"
    const lines = md.split("\n")
    const ctx = shEngine.locate(md, { line: lines.findIndex(l => l.includes("LMV=line-mode")) })
    const r0 = await shEngine.run(ctx, { src: "present", line: 0 })
    assert.strictEqual(r0.ok, true, r0.error)
    const r1 = await shEngine.run(shEngine.locate(md, { line: lines.findIndex(l => l.includes("echo LMV")) }), { src: "present", line: 0 })
    assert.strictEqual(r1.ok, true, r1.error)
    assert.ok(r1.stdout.includes("line-mode"), `逐行应共享会话状态：${r1.stdout}`)
  })

  await test("resetSession：bash 会话销毁后状态归零", async () => {
    const md = "# 章\n```bash\nRSV=seven\n```\n```bash\necho RSV=$RSV\n```"
    const lines = md.split("\n")
    const at = needle => lines.findIndex(l => l.includes(needle))
    assert.strictEqual((await shEngine.run(shEngine.locate(md, { line: at("RSV=seven") }))).ok, true)
    const ctx2 = shEngine.locate(md, { line: at("echo RSV") })
    const r1 = await shEngine.run(ctx2)
    assert.ok(r1.stdout.includes("seven"), r1.stdout)
    shEngine.resetSession(ctx2)
    const r2 = await shEngine.run(ctx2)
    assert.strictEqual(r2.ok, true, r2.error)
    assert.ok(!r2.stdout.includes("seven"), `销毁后状态应归零：${r2.stdout}`)
  })

  await test("shell.SESSION=false 关闸 → 退回一次性（存量讲义逃生口）", async () => {
    const off = createEngine({
      config: { shell: { SESSION: false } },
      documentPath: path.join(DOC_DIR, "mdcode2run-engine-sh-off.md"),
    })
    const md = "# 章\n```bash\nOFFV=one\n```\n```bash\necho OFFV=$OFFV\n```"
    const lines = md.split("\n")
    const at = needle => lines.findIndex(l => l.includes(needle))
    assert.strictEqual((await off.run(off.locate(md, { line: at("OFFV=one") }))).ok, true)
    const r = await off.run(off.locate(md, { line: at("echo OFFV") }))
    assert.strictEqual(r.ok, true, r.error)
    assert.ok(!r.stdout.includes("one"), `关闸后一次性执行无跨块状态：${r.stdout}`)
    assert.ok(!("ran" in (r.session ?? {})), "关闸后回到一次性族形状（无 HUD 字段）")
    off.dispose()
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

    await test("run line：行号越界走契约", async () => {
      const md = "# 章\n```python\nx = 1\n```"
      const ctx = pyEngine.locate(md, { line: 2 })
      const bad = await pyEngine.run(ctx, { src: "present", line: 99 })
      assert.strictEqual(bad.ok, false)
      assert.ok(bad.error.includes("行号越界"), bad.error)
      // 未存盘文档也有会话（key = "#python"，空路径仍 truthy）——bash 会话化后
      // anon 文档的 bash 逐行同样可跑，锁定这一既有事实
      const anon = createEngine({})
      const bashMd = "```bash\necho anon-line\n```"
      const bashCtx = anon.locate(bashMd, { line: 1 })
      const rb = await anon.run(bashCtx, { src: "present", line: 0 })
      assert.strictEqual(rb.ok, true, rb.error)
      assert.ok(rb.stdout.includes("anon-line"), rb.stdout)
      anon.dispose()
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

    await test("run：System.exit 杀引擎 → restate 自愈（重跑引导 + 当前块单次重试）", async () => {
      // 5-3-4-Task 场景：main 末尾 System.exit(0) 杀执行引擎，下一块引用 setup
      // 定义的变量——一次点击内完成「探活重建 → 重跑引导 → 重试」
      const javaEngine = createEngine({ config: { java: { JAVA_HOME: JDK } }, documentPath: path.join(DOC_DIR, "mdcode2run-engine-jexit.md") })
      const md = [
        "# 章",
        "```java setup",
        "int sv = 41;",
        "```",
        "```java",
        "System.exit(0);",
        "```",
        "```java",
        "sv + 1;",
        "```",
      ].join("\n")
      const lines = md.split("\n")
      const at = needle => lines.findIndex(l => l.includes(needle))
      const rExit = await javaEngine.run(javaEngine.locate(md, { line: at("System.exit(0);") }), { timeout: 120000 })
      // 死亡异步生效：本请求可能 ok（任务完成不报错）也可能同步失败（人话），两者都合法
      if (!rExit.ok) assert.ok(rExit.error.includes("执行引擎已被用户代码终止"), rExit.error)
      const rUse = await javaEngine.run(javaEngine.locate(md, { line: at("sv + 1;") }), { timeout: 120000 })
      assert.strictEqual(rUse.ok, true, `自愈后应成功：${rUse.error} / ${rUse.text}`)
      assert.ok((rUse.stdout + rUse.text).includes("42"), `${rUse.stdout} / ${rUse.text}`)
      javaEngine.dispose()
    })
  }

  engine.dispose()
  console.log(failures.length ? `\n失败 ${failures.length} 项：\n  - ${failures.join("\n  - ")}` : "\n全部通过")
  process.exit(failures.length ? 1 : 0)
}

main().catch(e => { console.error("脚本自身失败:", e); process.exit(1) })
