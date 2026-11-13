"use strict"
/**
 * P1 第四刀：todo 角色（仅 project 档）+ 回填 + 实验报告（TEACHING-SPEC §3.5）。
 *
 * 全离线：files 直接喂给纯函数，零 JDK / 零 Hadoop；门面段用 projectFiles 注入。
 * 测试壳铁律：异步用例必须 await。
 */
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { createEngine } = require("..")
const { parseFenceInfo } = require("../lib/fences")
const { extractMethod, fillTodoBlocks, todoBlocks, fillTodos, buildLabReport } = require("../lib/mr/todo")

let passed = 0
const failures = []
const pending = []
const t = (name, fn) => {
  const p = (async () => { await fn(); passed += 1 })().catch(e => failures.push(`${name}\n    ${e.message}`))
  pending.push(p)
}

const PROJECT = `---
title: t
mr-job:
  scaffold: project
  name: WordCount
  mainClass: WordCountMain
  projectDir: code
  input: data/a.txt
  output: out/wc
---

# 实验

<!--step id=s1-->
\`\`\`java todo class=WordCountMapper
（占位：请在工程中完成 WordCountMapper）
\`\`\`

\`\`\`java todo class=WordCountReducer method=reduce
（占位：只回填 reduce 方法）
\`\`\`

\`\`\`java todo file=src/Driver.java
（占位）
\`\`\`
`

const MAPPER = "package cn.lab;\npublic class WordCountMapper extends Mapper {\n  public void map(LongWritable k, Text v, Context c) { c.write(v, one); }\n}\n"
const REDUCER = "public class WordCountReducer {\n  public void reduce(Text k, Iterable<IntWritable> vs, Context c) throws IOException {\n    int n = 0;\n    for (IntWritable v : vs) n += v.get();\n    c.write(k, new IntWritable(n));\n  }\n}\n"
const filesOf = over => [
  { path: "WordCountMapper.java", content: MAPPER },
  { path: "WordCountReducer.java", content: REDUCER },
  { path: "src/Driver.java", content: "public class Driver {}" },
  ...(over ?? []),
]

t("parseFenceInfo：todo 是独立角色，class=/file= 不与通用文件块冲突", () => {
  const a = parseFenceInfo("java todo class=WordCountMapper")
  assert.strictEqual(a.lang, "java")
  assert.strictEqual(a.meta.role, "todo")
  assert.deepStrictEqual(a.meta.todo, { class: "WordCountMapper" })
  assert.deepStrictEqual(a.meta.problems, [])
  const b = parseFenceInfo("java todo file=src/Driver.java method=main")
  assert.deepStrictEqual(b.meta.todo, { file: "src/Driver.java", method: "main" })
  // 通用 file= 仍是数据块角色，没被 todo 词表污染（无语言标注的 file= 块是 mr 体裁自析的）
  assert.strictEqual(parseFenceInfo("bash file=data/a.txt").meta.role, "file")
})

t("todo 词汇校验：class/file 二选一、空值、路径逃逸、未知标注", () => {
  const bad = [
    "java todo", "java todo class=A file=B.java", "java todo class=",
    "java todo file=../x.java", "java todo method=reduce", "java todo foo=bar",
  ].map(s => parseFenceInfo(s).meta.problems.join("；"))
  assert.ok(bad.every(p => p.length > 0), JSON.stringify(bad))
  assert.ok(bad[0].includes("class="))
  assert.ok(bad[1].includes("二选一"))
  assert.ok(bad[3].includes("相对路径"))
})

t("parse()：todo 块 fillable 但不 runnable（▶ 是回填不是执行）", () => {
  const engine = createEngine()
  const parsed = engine.parse(PROJECT)
  assert.strictEqual(parsed.kind, "mr")
  const todos = parsed.blocks.filter(b => b.role === "todo")
  assert.strictEqual(todos.length, 3)
  assert.ok(todos.every(b => b.fillable && !b.runnable))
  assert.strictEqual(todos[0].todo.class, "WordCountMapper")
  assert.strictEqual(todos[1].todo.method, "reduce")
  assert.strictEqual(engine.locate(PROJECT, { line: todos[0].line }), null)
})

t("extractMethod：方法级抽取；找不到时返回 null（调用方回退整文件）", () => {
  const m = extractMethod(REDUCER, "reduce")
  assert.ok(m && m.includes("public void reduce") && m.includes("c.write(k, new IntWritable(n));"))
  assert.ok(!m.includes("public class WordCountReducer"), "不把整个类带进来")
  assert.strictEqual(extractMethod(REDUCER, "noSuchMethod"), null)
  assert.strictEqual(extractMethod("new reduce();", "reduce"), null, "调用不是声明")
})

t("todoBlocks：守卫形态① 读得到每块声明的类与其 step 行号", () => {
  const blocks = todoBlocks(PROJECT)
  assert.deepStrictEqual(blocks.map(b => b.todo.class ?? null), ["WordCountMapper", "WordCountReducer", null])
  assert.ok(blocks.every(b => b.line > 0 && b.end > b.line))
})

t("fillTodoBlocks：整文件 / 方法级 / file= 三种回填都替换块体", () => {
  const { md, fills, problems } = fillTodoBlocks(PROJECT, filesOf())
  assert.deepStrictEqual(problems, [])
  assert.deepStrictEqual(fills.map(f => f.status), ["filled", "filled", "filled"])
  assert.ok(md.includes("public class WordCountMapper") && !md.includes("请在工程中完成"))
  assert.ok(md.includes("public void reduce") && !md.includes("只回填 reduce 方法"))
  assert.ok(!md.includes("public class WordCountReducer"), "方法级回填不带整类")
  assert.ok(md.includes("public class Driver {}"))
  assert.strictEqual(fills[1].path, "WordCountReducer.java")
  assert.strictEqual(fills[2].path, "src/Driver.java")
})

t("fillTodoBlocks：探针失败回退整文件；找不到源保持占位 + 人话诊断", () => {
  const md2 = PROJECT.replace("class=WordCountReducer method=reduce", "class=WordCountReducer method=nope")
  const r = fillTodoBlocks(md2, filesOf())
  assert.strictEqual(r.fills[1].status, "fallback")
  assert.ok(r.md.includes("public class WordCountReducer"), "回退整文件")
  const miss = fillTodoBlocks(PROJECT, [])
  assert.strictEqual(miss.fills.filter(f => f.status === "missing").length, 3)
  assert.ok(miss.md.includes("请在工程中完成"), "占位保持原样")
  assert.ok(miss.problems.every(p => p.includes("找不到")))
})

t("fillTodoBlocks：previous 比对 sourceHash → 工程变更标 stale", () => {
  const first = fillTodoBlocks(PROJECT, filesOf())
  const same = fillTodoBlocks(PROJECT, filesOf(), { previous: first.fills })
  assert.ok(same.fills.every(f => !f.stale))
  const changed = filesOf().map(f => f.path === "WordCountMapper.java" ? { ...f, content: f.content + "\n// 改过\n" } : f)
  const next = fillTodoBlocks(PROJECT, changed, { previous: first.fills })
  assert.strictEqual(next.fills[0].stale, true)
  assert.strictEqual(next.fills[1].stale, false, "只标动过的那个文件")
})

t("fillTodos / buildLabReport：仅 project 档；报告把 TODO 围栏改成普通代码块", () => {
  const r = fillTodos(PROJECT, { projectFiles: filesOf() })
  assert.deepStrictEqual(r.problems, [])
  assert.strictEqual(r.fills.length, 3)
  const report = buildLabReport(PROJECT, { projectFiles: filesOf() })
  assert.deepStrictEqual(report.problems, [])
  assert.ok(!report.md.includes("todo class="), "info 改写成普通代码块")
  assert.ok(report.md.includes("```java") && report.md.includes("public class WordCountMapper"))
  assert.ok(report.md.includes("<!--step id=s1-->"), "讲义原文保留")
  const body = PROJECT.replace("  scaffold: project\n", "")
    .replace("  projectDir: code\n", "")
  const nonProject = fillTodos(body, { projectFiles: filesOf() })
  assert.ok(nonProject.problems.some(p => p.includes("仅 project 档")))
  assert.strictEqual(nonProject.md, body, "拒绝时原样不动")
})

t("门面 fillTodos / labReportOf：从真工程目录读文件，行尾不串味", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrx-todo-"))
  const code = path.join(dir, "code")
  fs.mkdirSync(path.join(code, "src"), { recursive: true })
  fs.writeFileSync(path.join(code, "WordCountMapper.java"), MAPPER)
  fs.writeFileSync(path.join(code, "WordCountReducer.java"), REDUCER)
  fs.writeFileSync(path.join(code, "src", "Driver.java"), "public class Driver {}")
  const engine = createEngine({ documentPath: path.join(dir, "lab.md"), documentDir: dir })
  const r = engine.fillTodos(PROJECT)
  assert.deepStrictEqual(r.problems, [])
  assert.strictEqual(r.fills.length, 3)
  assert.ok(r.md.includes("public class WordCountMapper"))
  const rep = engine.labReportOf(PROJECT)
  assert.ok(!rep.md.includes("todo class="))
})

;(async () => {
  await Promise.all(pending)
  console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length ? 1 : 0)
})()
