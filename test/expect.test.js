/**
 * expect= 断言验收——零依赖，`node expect.test.js`。
 * 两层：checkExpect 纯函数（三形态 + 归一语义）用临时章工作目录；
 * session-run 编排（setup 中止 / 重放首败即停）用假会话 + 真实章工作目录。
 */
const assert = require("assert")
const fs = require("fs")
const path = require("path")
const { checkExpect, expectError } = require("../lib/expect")
const { sessionRun, chapterWorkdir } = require("../lib/session-run")
const { parseFences, parseChapters } = require("../lib/fences")

let passed = 0
const failures = []
const pending = []
/** 同步当场计数；async 进 pending，汇总前必须 await 全部（测试壳铁律）。 */
const t = (name, fn) => {
  try {
    const r = fn()
    if (r && typeof r.then === "function") {
      pending.push(r.then(
        () => { passed += 1 },
        e => failures.push(`${name}\n    ${e.message}`),
      ))
      return
    }
    passed += 1
  } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

;(async () => {
  // ── checkExpect 纯函数 ──
  const workdir = chapterWorkdir("expect-t1#0")
  fs.rmSync(workdir, { recursive: true, force: true })
  fs.mkdirSync(workdir, { recursive: true })

  t("stdout 形态：stdout 包含 → 通过", () => {
    assert.equal(checkExpect("world", { ok: true, stdout: "hello world\n", text: "" }, workdir), null)
  })
  t("输出面合并：尾表达式回显在 text 里（python-session 事实）也能命中", () => {
    assert.equal(checkExpect("6", { ok: true, stdout: "", text: "6" }, workdir), null)
  })
  t("归一：CRLF 与首尾空白不参与包含判定", () => {
    assert.equal(checkExpect("a\nb", { ok: true, stdout: "  a\r\nb  ", text: "" }, workdir), null)
  })
  t("expected 原样不 trim：写什么比什么", () => {
    const fail = checkExpect("hello ", { ok: true, stdout: "hello", text: "" }, workdir)
    assert.ok(fail && fail.target === "stdout")
  })
  t("stdout 不包含 → 失败结构 {target, expected, actual}", () => {
    const fail = checkExpect("42", { ok: true, stdout: "6", text: "" }, workdir)
    assert.deepEqual(fail, { target: "stdout", expected: "42", actual: "6" })
  })
  t("@路径：存在且非空 → 通过；缺失 / 为空 / 目录 → 失败人话", () => {
    fs.writeFileSync(path.join(workdir, "ok.txt"), "x", "utf8")
    assert.equal(checkExpect("@ok.txt", { ok: true }, workdir), null)
    assert.ok(checkExpect("@nope.txt", { ok: true }, workdir).actual.includes("不存在"))
    fs.writeFileSync(path.join(workdir, "empty.txt"), "", "utf8")
    assert.ok(checkExpect("@empty.txt", { ok: true }, workdir).actual.includes("为空"))
    fs.mkdirSync(path.join(workdir, "subdir"), { recursive: true })
    assert.ok(checkExpect("@subdir", { ok: true }, workdir).actual.includes("不是普通文件"))
  })
  t("@路径:串：内容包含 → 通过；不含 → 失败（文件内容归一后逐行可比）", () => {
    fs.writeFileSync(path.join(workdir, "part.txt"), "a\r\nb", "utf8")
    assert.equal(checkExpect("@part.txt:a", { ok: true }, workdir), null)
    assert.equal(checkExpect("@part.txt:a\nb", { ok: true }, workdir), null)
    const fail = checkExpect("@part.txt:zzz", { ok: true }, workdir)
    assert.ok(fail.actual.includes("内容不含"), fail.actual)
  })
  t("expectError：两种目标的人话", () => {
    assert.ok(expectError({ target: "stdout", expected: "42", actual: "6" }).includes('输出应包含 "42"'))
    assert.ok(expectError({ target: "file", expected: "@x", actual: "文件 x 不存在" }).includes("文件 x 不存在"))
  })

  // ── session-run 编排：setup 中止 / 重放首败即停 ──
  /** 假会话：eval 把源码当 stdout 回显（expect 可对准源码子串）；memory 由 sessionRun 自建。 */
  const fakeSession = () => ({
    evals: [],
    eval(source) {
      this.evals.push(source)
      return Promise.resolve({ ok: true, kind: "text", stdout: source, text: "", error: "" })
    },
  })
  const ctxOf = (md, position, workdirKey) => {
    const fences = parseFences(md)
    const chapter = parseChapters(md, fences)[0]
    return {
      key: `${workdirKey}#python`, workdirKey,
      chapter: chapter.title, fences: chapter.fences, position, langs: ["python", "py"],
    }
  }
  const managerOf = () => { let s = null; return { acquire: async (k, f) => (s ??= await f()) } }

  t("setup 挂 expect= 失败 → 中止会话建立，签名未提交（下次重试仍重跑引导）", async () => {
    const wk = "expect-t2#0"
    const md = "# 章\n```python setup expect=NOPE\nSETUP_CODE\n```\n```python\nBODY\n```"
    const ctx = ctxOf(md, 1, wk)
    const manager = managerOf()
    const r = await sessionRun({ manager, ctx, create: fakeSession, source: "BODY", opts: {} })
    assert.equal(r.ok, false)
    assert.ok(r.error.includes("引导块（setup）断言未通过"), r.error)
    assert.ok(r.expect, "失败应带 expect 结构")
    const session = manager.acquire && (await manager.acquire(""))
    assert.equal(session.memory.setupSignature, "", "断言失败不得提交 setup 签名")
  })

  t("setup 挂 expect= 通过 → 会话正常建立，签名提交", async () => {
    const wk = "expect-t3#0"
    const md = "# 章\n```python setup expect=SETUP\nSETUP_CODE\n```\n```python\nBODY\n```"
    const ctx = ctxOf(md, 1, wk)
    const manager = managerOf()
    const r = await sessionRun({ manager, ctx, create: fakeSession, source: "BODY", opts: {} })
    assert.equal(r.ok, true, r.error)
    const session = await manager.acquire("")
    assert.ok(session.memory.setupSignature.length > 0, "通过后应提交签名")
  })

  t("重放：中块断言失败 → 首败即停，error 点名第几块", async () => {
    const wk = "expect-t4#0"
    const md = "# 章\n```python expect=ONE\nBLOCK_ONE\n```\n```python expect=MISS\nBLOCK_TWO\n```"
    const ctx = ctxOf(md, 1, wk)
    const r = await sessionRun({ manager: managerOf(), ctx, create: fakeSession, source: "BLOCK_TWO", opts: { replay: true } })
    assert.equal(r.ok, false)
    assert.ok(r.error.includes("重放在第 2 块失败"), r.error)
    assert.ok(r.error.includes("断言未通过"), r.error)
    assert.ok(r.expect, "失败应带 expect 结构")
  })

  t("重放：断言全通过 → 正常完成", async () => {
    const wk = "expect-t5#0"
    const md = "# 章\n```python expect=ONE\nBLOCK_ONE\n```\n```python expect=TWO\nBLOCK_TWO\n```"
    const ctx = ctxOf(md, 1, wk)
    const r = await sessionRun({ manager: managerOf(), ctx, create: fakeSession, source: "BLOCK_TWO", opts: { replay: true } })
    assert.equal(r.ok, true, r.error)
  })

  await Promise.all(pending)   // 异步用例的断言全部落定后才许汇总（测试壳铁律）
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})().catch(e => { console.error("脚本自身失败:", e); process.exit(1) })
