"use strict"
/**
 * src="present"（放映态）验收——真执行、共享会话，但不落执行记录。
 *
 * 语义：老师放映讲台点 ▶，与文视图 ▶ 走同一会话（同章同语言共享变量），
 * 但不产生 journal/trace 事实——评判链读的是学生自己 ▶ 的记录，放映不该污染。
 *
 * 用 bash（shell 家族，真实可跑、零解释器门槛）作执行载体：
 *   - run(src 缺省)  → 记账（journalOf 有条目）
 *   - run(src=present) → 真执行、结果正常，但 journalOf 仍为空、localRuns 无事实
 * `node present-src.test.js`
 */
const assert = require("assert")
const path = require("path")
const os = require("os")
const { createEngine } = require("..")

const failures = []
const test = (name, fn) => Promise.resolve()
  .then(fn)
  .then(() => console.log(`  ✓ ${name}`))
  .catch(e => { failures.push(name); console.error(`  ✗ ${name}\n    ${e?.message ?? e}`) })

const DOC_DIR = os.tmpdir()
const DOC_PATH = path.join(DOC_DIR, "mdcode2run-present-test.md")

// 两章，第一章一个 bash 块（会话执行载体）
const DOC = `# 第一章

\`\`\`bash
echo hello-present
\`\`\`

# 第二章

\`\`\`bash
echo chapter-two
\`\`\`
`

const lineOf = needle => {
  const idx = DOC.split("\n").findIndex(l => l.includes(needle))
  assert.ok(idx >= 0, `fixture 找不到行：${needle}`)
  return idx
}

const main = async () => {
  const engine = createEngine({ documentPath: DOC_PATH, documentDir: DOC_DIR })

  await test("src 缺省（文视图 ▶）：真执行并记账", async () => {
    const ctx = engine.locate(DOC, { line: lineOf("echo hello-present") })
    const r = await engine.run(ctx)
    assert.strictEqual(r.ok, true, r.error)
    assert.ok(r.stdout.includes("hello-present"), r.stdout)
    // 第一章有记录
    const ch = lineOf("# 第一章")
    const entries = engine.journalOf(ch)
    assert.strictEqual(entries.length, 1, "文视图 ▶ 应记一条")
    assert.strictEqual(entries[0].src, "run")
  })

  await test("src=present（放映态 ▶）：真执行但不记账", async () => {
    const ctx = engine.locate(DOC, { line: lineOf("echo chapter-two") })
    const ch = lineOf("# 第二章")
    assert.strictEqual(engine.journalOf(ch).length, 0, "第二章应尚无记录")
    const r = await engine.run(ctx, { src: "present" })
    assert.strictEqual(r.ok, true, r.error)
    assert.ok(r.stdout.includes("chapter-two"), r.stdout)
    // 关键：放映态不落记录
    assert.strictEqual(engine.journalOf(ch).length, 0, "放映态 ▶ 不该记账")
  })

  await test("src=present：不进 localRuns（学生执行事实不被放映污染）", () => {
    // 全部章节的 localRuns：只有第一章那条 run，第二章 present 不产生事实
    const runs = engine.localRuns()
    const presentRuns = runs.filter(e => e.src === "present")
    assert.strictEqual(presentRuns.length, 0, "present 不该进入 localRuns")
    // 第一章那条 run 仍在（评判链数据完整）
    assert.strictEqual(runs.filter(e => e.src === "run").length, 1, "文视图 ▶ 那条 run 应保留")
    assert.strictEqual(runs[0].family, "shell")
  })

  await test("src=present：traceEntries 亦无 present 条目", () => {
    const entries = engine.traceEntries()
    assert.strictEqual(entries.filter(e => e.src === "present").length, 0)
  })

  engine.dispose()
  console.log(failures.length ? `\n失败 ${failures.length} 项：\n  - ${failures.join("\n  - ")}` : "\n全部通过")
  process.exit(failures.length ? 1 : 0)
}

main().catch(e => { console.error("脚本自身失败:", e); process.exit(1) })
