#!/usr/bin/env node
"use strict"
/**
 * mrjob CLI——「一文档一作业」讲义的命令行入口（薄壳：引擎在 lib/mr/，M1 起退役）。
 *
 *   node cli.js wordcount.md parse            盘点：骨架 + 块清单 + problems
 *   node cli.js wordcount.md weave            织入：打印全部生成文件（--write 落盘 .mdjob/src）
 *   node cli.js wordcount.md check            物化 + 织入 + javac（不出 jar，不上集群）
 *   node cli.js wordcount.md run              全管线：→ jar → hadoop 提交
 *   通用旗标：--json（结果走契约）/ --timeout 秒
 *
 * check/run 返回 RunReport（lib/mr 的唯一输出契约）；本壳只做翻译：stage → 人话标签、
 * 诊断 → ✗ 行。退出码沿用 0 / 1（失败）/ 2（用法与文档不存在）。
 */
const fs = require("fs")
const path = require("path")
const { parseDoc, jobSpecOf, weaveBody, runDoc } = require("../../lib/mr")

const USAGE = `用法：node cli.js <讲义.md> <parse|weave|check|run> [--json] [--timeout 秒]`

const STAGE_LABEL = { spec: "front-matter 校验", collect: "文档收集", scaffold: "织入", validate: "校验", build: "编译", submit: "提交", assert: "断言" }

const main = async () => {
  const argv = process.argv.slice(2)
  const doc = argv[0]
  const cmd = argv[1]
  const json = argv.includes("--json")
  const write = argv.includes("--write")
  const ti = argv.indexOf("--timeout")
  const timeoutMs = ti > -1 ? Number(argv[ti + 1]) * 1000 : undefined
  if (!doc || !cmd || !["parse", "weave", "check", "run"].includes(cmd)) {
    console.error(USAGE)
    process.exit(2)
  }
  if (!fs.existsSync(doc)) {
    console.error(`找不到文档：${doc}`)
    process.exit(2)
  }

  const failReport = r => {
    if (json) { console.log(JSON.stringify(r, null, 2)); process.exit(1) }
    for (const d of r.diagnostics ?? []) console.error(`  ✗ ${d.message}`)
    console.error(`✗ ${STAGE_LABEL[r.stage] ?? r.stage}阶段未通过（详见上方问题清单）`)
    process.exit(1)
  }

  if (cmd === "parse") {
    const { fm, blocks, problems } = parseDoc(fs.readFileSync(doc, "utf8"))
    if (json) { console.log(JSON.stringify({ fm, blocks, problems }, null, 2)); return }
    console.log("mr-job 骨架：", JSON.stringify(fm, null, 2))
    for (const b of blocks) {
      const tag = b.role === "stage" ? `片段 ${b.stage}` : b.role
      const extra = b.file ? ` → ${b.file}` : ""
      const bad = b.problems.length ? `  ✗ ${b.problems.join("；")}` : ""
      console.log(`  L${String(b.line + 1).padStart(4)}  ${b.lang.padEnd(8)} ${tag}${extra}${bad}`)
    }
    for (const p of problems) console.error(`  ✗ ${p}`)
    return
  }

  if (cmd === "weave") {
    const parsed = parseDoc(fs.readFileSync(doc, "utf8"))
    const job = jobSpecOf(parsed)
    const w = job.ok ? weaveBody(job.spec) : { ok: false, problems: [] }
    const problems = [...job.problems, ...job.blockProblems, ...(w.ok ? [] : w.problems)]
    if (!job.ok || !w.ok) {
      const label = problems.some(p => p.includes("片段") || p.includes("类名") || p.includes("types")) ? "织入" : "front-matter 校验"
      if (json) { console.log(JSON.stringify({ ok: false, stage: "scaffold", diagnostics: problems.map(m => ({ kind: "scaffold", message: m })) }, null, 2)); process.exit(1) }
      for (const p of problems) console.error(`  ✗ ${p}`)
      console.error(`✗ ${label}阶段未通过（详见上方问题清单）`)
      process.exit(1)
    }
    if (json) { console.log(JSON.stringify({ ok: true, files: Object.fromEntries(Object.entries(w.files).map(([n, f]) => [n, f.code])) }, null, 2)); return }
    console.log(`✓ 织入 ${Object.keys(w.files).length} 个文件（主类 ${w.mainClass}，产物 ${w.jar}）`)
    for (const [name, f] of Object.entries(w.files)) {
      console.log(`\n── ${name} ──`)
      console.log(f.code)
      if (write) {
        const target = path.join(path.dirname(path.resolve(doc)), ".mdjob", "src", name)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, f.code + "\n", "utf8")
      }
    }
    if (write) console.log(`\n✓ 已落盘 ${path.join(path.dirname(path.resolve(doc)), ".mdjob", "src")}`)
    return
  }

  const r = await runDoc(fs.readFileSync(doc, "utf8"), {
    docDir: path.dirname(path.resolve(doc)),
    compileOnly: cmd === "check",
    timeoutMs,
    onChunk: json ? null : c => (c.stream === "stdout" ? process.stdout : process.stderr).write(c.text),
    onStage: json ? null : (name, info) => {
      if (name === "weave") console.log(`✓ 织入 ${info.files.join("、")}`)
      if (name === "clean") console.log(`✓ 已清除上次输出：${info.path}`)
      if (name === "notice") console.error(`⚠ ${info.text}`)
    },
  })
  if (!r.ok) failReport(r)
  if (json) {
    const job = r.job ? { ...r.job, stdout: r.job.stdout?.slice(-4000), stderr: r.job.stderr?.slice(-4000) } : null
    console.log(JSON.stringify({ ...r, job }, null, 2))
    process.exit(0)
  }
  if (cmd === "check") console.log(`✓ 编译通过：${r.artifacts.sources.join("、")} → ${r.artifacts.jar}`)
  else console.log(`\n✓ 作业完成，输出在 ${r.artifacts.output}`)
}

main().catch(e => { console.error(e); process.exit(1) })
