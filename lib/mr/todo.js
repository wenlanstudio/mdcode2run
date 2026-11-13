"use strict"
/**
 * TODO 块回填与实验报告（TEACHING-SPEC §3.5 / MR-EXECUTOR §11 第 1 项）。
 *
 * **仅 project 档**：只有它有「md 之外的学生工程」这个实体，回填才有来源；其余三档
 * 代码片段本来就在 md 里，学生直接在块内填写、块内 ▶ 执行，零新语法。
 *
 * ▶ = 回填：只读学生工程，按 class=（类名，姓名包名无关）/ file=（工程内相对路径）
 * 定位；method= 做方法级括号配对抽取，探针失败回退整文件。块内容替换为学生代码，
 * 工程文件变更由 sourceHash 比对标 stale。**回填的唯一目的是生成实验报告留存**
 * （归档 / 教师批阅），不参与判分——判分只对比结果，步步对比。
 *
 * 纯函数与 I/O 分层：fillTodoBlocks 零 I/O（收 files 数组，可单测），fillTodos /
 * buildLabReport 才去解析 projectDir 与读目录。
 */
const path = require("path")
const { parseFences } = require("../fences")
const { fnv1a } = require("../chapter")
const { parseDoc, jobSpecOf, collectProjectDir } = require("./collect")
const { hasClass } = require("./requires")

const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const isFenceClose = s => /^\s{0,3}(`{3,}|~{3,})[ \t]*$/.test(s ?? "")

/** 文档里全部 TODO 占位块（守卫形态① 也用它读「第 >i 步声明了哪些类」）。 */
const todoBlocks = md => parseFences(md)
  .filter(f => f.meta.role === "todo")
  .map(f => ({ line: f.line, end: f.end, lang: f.lang, info: f.info, todo: f.meta.todo ?? {}, problems: f.meta.problems }))

/**
 * 方法级抽取（轻量探针）：找 `name(` → 参数括号闭合 → 第一个 `{` → 花括号配对到 `}`，
 * 返回从声明行首到 `}` 的完整文本。找不到/不配对一律返回 null，调用方回退整文件
 * （§3.5：失败回退，绝不把半截方法塞进报告）。不解析字符串字面量里的花括号——
 * 这是探针不是 Java parser。
 */
const extractMethod = (code, name) => {
  if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) return null
  const src = String(code ?? "")
  const re = new RegExp(`\\b${escapeRe(name)}\\s*\\(`, "g")
  let m
  while ((m = re.exec(src))) {
    const lineStart = src.lastIndexOf("\n", m.index) + 1
    const open = src.indexOf("(", m.index)
    let depth = 0
    let close = -1
    for (let i = open; i < src.length; i++) {
      if (src[i] === "(") depth += 1
      else if (src[i] === ")" && --depth === 0) { close = i; break }
    }
    if (close < 0) continue
    const brace = src.indexOf("{", close)
    if (brace < 0 || src.slice(close + 1, brace).includes(";")) continue   // 调用 / 抽象方法
    let d = 0
    let end = -1
    for (let i = brace; i < src.length; i++) {
      if (src[i] === "{") d += 1
      else if (src[i] === "}" && --d === 0) { end = i; break }
    }
    if (end < 0) continue
    const decl = src.slice(lineStart, end + 1).trimEnd()
    if (/\b(?:class|interface|enum|record)\s+/.test(decl.slice(0, 160))) continue
    return decl
  }
  return null
}

/** class= 按类型声明定位；file= 按工程内相对路径定位（路径分隔符归一）。 */
const locateSource = (files, todo) => {
  if (todo.class) return (files ?? []).find(f => hasClass([f], todo.class)) ?? null
  const target = String(todo.file ?? "").split(path.sep).join("/")
  return (files ?? []).find(f => String(f.path ?? "").split(path.sep).join("/") === target) ?? null
}

/**
 * 档位校验 + 工程文件收集。opts.projectFiles 可由宿主直接给（跳过 I/O）。
 * @returns {{files: object[], problems: string[], dir: string}}
 */
const projectFilesOf = (md, opts = {}) => {
  const parsed = parseDoc(md)
  const job = jobSpecOf(parsed)
  if (!job.spec) return { files: [], problems: job.problems, dir: "" }
  if (job.spec.scaffold !== "project") {
    return { files: [], problems: [`todo 回填仅 project 档开放（当前 scaffold=${job.spec.scaffold}）：其余档直接在块内填写、块内 ▶ 执行`], dir: "" }
  }
  if (Array.isArray(opts.projectFiles)) return { files: opts.projectFiles, problems: [], dir: "" }
  const dir = path.resolve(opts.docDir ?? process.cwd(), job.spec.job.projectDir ?? ".")
  const c = collectProjectDir(dir)
  return { files: c.files, problems: c.problems, dir }
}

/**
 * 纯回填：零 I/O，只吃 files 数组。从后往前替换，行号不漂移；保留原换行风格。
 * @param {object} [opts] { previous?: fills[], report?: boolean }
 *   previous = 上次回填的 fills，用于把工程文件变更标 stale；
 *   report = 同时把 TODO 围栏的 info 改写成普通代码块（实验报告自包含）。
 * @returns {{md: string, fills: object[], problems: string[]}}
 *   fills[i] = { line, path, status: filled|fallback|missing|invalid, sourceHash, stale, todo, code? }
 */
const fillTodoBlocks = (md, files, { previous = [], report = false } = {}) => {
  const text = String(md ?? "")
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const lines = text.split(/\r?\n/)
  const prev = new Map((previous ?? []).map(p => [p.line, p]))
  const problems = []
  const fills = []
  const edits = []

  for (const b of todoBlocks(text)) {
    const at = `第 ${b.line + 1} 行：`
    if (b.problems.length) {
      problems.push(`${at}${b.problems.join("；")}`)
      fills.push({ line: b.line, status: "invalid", todo: { ...b.todo }, stale: false })
      continue
    }
    const src = locateSource(files, b.todo)
    if (!src) {
      const what = b.todo.class ? `类 ${b.todo.class}` : `文件 ${b.todo.file}`
      problems.push(`${at}学生工程里找不到 ${what}，占位保持原样`)
      fills.push({ line: b.line, status: "missing", todo: { ...b.todo }, stale: false })
      continue
    }
    let code = String(src.content ?? "").replace(/\s+$/, "")
    let status = "filled"
    if (b.todo.method) {
      const method = extractMethod(src.content, b.todo.method)
      if (method) code = method
      else status = "fallback"                 // 探针失败 → 整文件（§3.5）
    }
    const sourceHash = fnv1a(src.content)
    const old = prev.get(b.line)
    fills.push({
      line: b.line, path: src.path, status, sourceHash,
      stale: !!old && old.sourceHash !== sourceHash,
      todo: { ...b.todo }, code,
    })
    edits.push({ line: b.line, end: b.end, code, lang: b.lang })
  }

  for (const e of edits.sort((a, b) => b.line - a.line)) {
    const bodyStart = e.line + 1
    const bodyEnd = isFenceClose(lines[e.end - 1]) ? e.end - 2 : e.end - 1
    const count = Math.max(0, bodyEnd - bodyStart + 1)
    lines.splice(bodyStart, count, ...e.code.split(/\r?\n/))
    if (report) lines[e.line] = `\`\`\`${e.lang}`     // 报告里 TODO 占位改写成普通代码块
  }
  return { md: lines.join(eol), fills, problems }
}

/** 门面：档位/目录解析 + 回填。 */
const fillTodos = (md, opts = {}) => {
  const { files, problems, dir } = projectFilesOf(md, opts)
  if (problems.length && !files.length) return { md, fills: [], problems, dir }
  const out = fillTodoBlocks(md, files, opts)
  return { ...out, problems: [...problems, ...out.problems], dir }
}

/** 实验报告 = 讲义原文 + 全部 TODO 块替换为回填的学生代码。仅留存，不参与判分。 */
const buildLabReport = (md, opts = {}) => {
  const r = fillTodos(md, { ...opts, report: true })
  return { md: r.md, problems: r.problems }
}

module.exports = { todoBlocks, extractMethod, locateSource, projectFilesOf, fillTodoBlocks, fillTodos, buildLabReport }
