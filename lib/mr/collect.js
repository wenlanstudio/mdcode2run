"use strict"
/**
 * collect——mr-job 文档的读取与收集（MR-EXECUTOR §3）：md → {fm, blocks} → JobSpec。
 *
 * 职责边界：只读文档事实——fm 的 YAML 子集**结构**、围栏块的角色/阶段/问题；
 * 词汇封闭校验（未知键、types 形状）归 lib/mr/spec.js，片段语义校验归 scaffolds。
 * 与主引擎 lib/fences.js 刻意分开：mr-job 是独立文档体裁（`java map` 片段块、
 * 无语言标注的 file= 块），stage 词汇不进通用围栏词表；M5 接 runDocument 时再议汇合。
 */
const fs = require("fs")
const path = require("path")
const { specFromFrontMatter } = require("./spec")

const STAGES = ["map", "combine", "partition", "reduce", "driver"]

// file= 必须是作业工作目录内的相对路径：禁空、禁绝对、禁 .. 逃逸（与 fences.js 同款判定）
const badRelPath = p => !p || /^[\\/]/.test(p) || /^[A-Za-z]:/.test(p) || p.split(/[\\/]/).includes("..")

// 引号值解码 \n \t 转义——golden.content 等多行内容靠它进 YAML 单行（本 genre 的极简子集）
const unquote = s => String(s ?? "").trim()
  .replace(/^"([^"]*)"$/, "$1").replace(/^'([^']*)'$/, "$1")
  .replace(/\\n/g, "\n").replace(/\\t/g, "\t")

/**
 * 扫描全部围栏代码块。与主引擎 parseFences 的差异只有一点：保留完整 info 串——
 * 片段阶段（`java map`）写在 info 的第二个词里，通用版不保留它。
 * @returns {{info: string, code: string, line: number, end: number}[]}
 */
const parseFences = md => {
  const lines = String(md ?? "").split(/\r?\n/)
  const out = []
  let i = 0
  while (i < lines.length) {
    const open = /^(\s{0,3})(`{3,}|~{3,})[ \t]*(.*)/.exec(lines[i])
    if (!open) { i += 1; continue }
    const openLine = i
    const indent = open[1]
    const fence = open[2]
    const closeRe = new RegExp(`^\\s{0,3}${fence[0]}{${fence.length},}[ \\t]*$`)
    const body = []
    i += 1
    for (; i < lines.length; i++) {
      if (closeRe.test(lines[i])) { i += 1; break }
      body.push(indent && lines[i].startsWith(indent) ? lines[i].slice(indent.length) : lines[i])
    }
    out.push({ info: open[3].trim(), code: body.join("\n"), line: openLine, end: i })
  }
  return out
}

/**
 * front-matter 里的 `mr-job:` 段读取（缩进映射子集 + 一层列表）。
 * 只管结构：键的封闭校验归 spec.js（KNOWN_JOB / KNOWN_TYPES）。
 * @returns {{fm: object, problems: string[]}}   problems 仅结构问题（子键与列表并存、行无法解析）
 */
const readMrJobFm = md => {
  const lines = String(md ?? "").split(/\r?\n/)
  const empty = { fm: {}, problems: [] }
  if ((lines[0] ?? "").trim() !== "---") return empty
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (/^(---|\.\.\.)[ \t]*$/.test(lines[i])) { end = i; break }
  }
  if (end < 0) return empty
  let start = -1
  for (let i = 1; i < end; i++) {
    if (/^mr-job:[ \t]*$/.test(lines[i])) { start = i; break }
  }
  if (start < 0) return empty
  const fm = {}
  const problems = []
  const stack = [{ indent: -1, obj: fm }]
  let pending = null                                   // 空值键：可能是子映射，也可能是列表头
  for (let i = start + 1; i < end; i++) {
    const text = lines[i]
    if (!text.trim()) continue
    const kv = /^([ \t]*)([A-Za-z][\w-]*):(?:[ \t]*(.*))?$/.exec(text)
    if (kv) {
      const indent = kv[1].replace(/\t/g, "  ").length
      if (indent === 0) break                          // 离开了 mr-job 段
      const key = kv[2]
      const raw = (kv[3] ?? "").trim()
      while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
      const parent = stack[stack.length - 1].obj
      if (pending && pending.obj === parent && indent > pending.indent) {
        if (Object.keys(pending.obj).length) problems.push(`mr-job 键 “${pending.key}” 同时有子键和列表，只支持其一`)
      }
      if (raw === "") {
        parent[key] = {}
        stack.push({ indent, obj: parent[key] })
        pending = { parent, key, indent, obj: parent[key] }
      } else {
        parent[key] = unquote(raw)
        pending = null
      }
      continue
    }
    const item = /^([ \t]*)-[ \t]*(.*)$/.exec(text)
    if (item) {
      if (!pending) { problems.push(`mr-job 第 ${i + 1} 行：列表缺少归属键：${text.trim()}`); continue }
      if (!Array.isArray(pending.parent[pending.key])) pending.parent[pending.key] = []
      pending.parent[pending.key].push(unquote(item[2]))
      continue
    }
    problems.push(`mr-job 第 ${i + 1} 行无法解析：${text.trim()}`)
  }
  return { fm, problems }
}

/**
 * 整篇解析：fm 结构读取 + 块清单。
 * @returns {{fm: object, blocks: object[], problems: string[]}}
 *   blocks[i]: { lang, role, stage?, file?, code, line, end, problems }
 *   role ∈ stage | file | job | demo | setup | code
 */
const parseDoc = md => {
  const { fm, problems } = readMrJobFm(md)
  const blocks = []
  for (const f of parseFences(md)) {
    const tokens = f.info.split(/[ \t]+/).filter(Boolean)
    // 首个 token 含 = （如 file=data/x.txt）是标注不是语言——file= 块没有语言标注
    let lang = ""
    if (tokens.length && !/^[A-Za-z][\w-]*=/.test(tokens[0])) lang = tokens.shift().toLowerCase()
    const b = { lang, role: "code", code: f.code, line: f.line, end: f.end, problems: [] }
    const conflict = what => b.problems.push(`角色冲突：${b.role} + ${what}`)
    for (const t of tokens) {
      const eq = /^([A-Za-z][\w-]*)=(.*)$/.exec(t)
      if (eq) {
        const key = eq[1].toLowerCase()
        if (key === "file") {
          if (b.role !== "code") conflict("file=")
          else {
            b.role = "file"
            b.file = eq[2]
            if (badRelPath(eq[2])) b.problems.push(`file= 须为作业工作目录内的相对路径：${eq[2] || "(空)"}`)
          }
        } else b.problems.push(`未知标注 ${key}=`)
        continue
      }
      const word = t.toLowerCase()
      if (STAGES.includes(word)) {
        if (b.role !== "code") conflict(word)
        else { b.role = "stage"; b.stage = word }
      } else if (["job", "demo", "setup"].includes(word)) {
        if (b.role !== "code") conflict(word)
        else b.role = word
      } else b.problems.push(`未知标注 “${t}”（片段阶段：${STAGES.join(" / ")}）`)
    }
    blocks.push(b)
  }
  return { fm, blocks, problems }
}

/**
 * 解析结果 → JobSpec：fm 走 specFromFrontMatter（词汇/必填校验在那），
 * stage 块 → sources、file= 块 → fixtures；同阶段重复在此点名（带行号）。
 * fail-closed 只及于**被消费的块**（stage/file）——mr 文档是混合体，普通 bash/java
 * 块归主引擎辖区（expect= 等标注在那里生效），它们的问题不拦作业。
 * @returns {{ok, spec?: object, problems: string[], blockProblems: string[]}}
 *   ok=false 时 problems/blockProblems 至少一个非空；spec 在 ok=true 时已注入 sources/fixtures
 */
const jobSpecOf = (parsed, { id } = {}) => {
  const spec = specFromFrontMatter(parsed.fm, { id })
  const blockProblems = []
  const sources = []
  const fixtures = []
  const seenStage = new Map()                          // stage → 首次出现的行号
  for (const b of parsed.blocks) {
    if (b.role !== "stage" && b.role !== "file") continue
    if (b.problems.length) { blockProblems.push(`第 ${b.line + 1} 行：${b.problems.join("；")}`); continue }
    if (b.role === "stage") {
      if (seenStage.has(b.stage)) {
        blockProblems.push(`${b.stage} 片段重复（第 ${seenStage.get(b.stage) + 1} 与第 ${b.line + 1} 行）——一文档一作业，每阶段一个片段`)
        continue
      }
      seenStage.set(b.stage, b.line)
      sources.push({ role: b.stage, code: b.code })
    } else if (b.role === "file") {
      fixtures.push({ path: b.file, content: b.code })
    }
  }
  const problems = spec.ok ? [] : spec.problems
  const out = spec.ok ? spec.spec : null
  if (out) { out.sources = sources; out.fixtures = fixtures }   // collect 的产出就位——execute 只收 spec
  return { ok: spec.ok && !blockProblems.length, spec: out, problems, blockProblems }
}

/**
 * project 档（目录外置，2026-11-13 裁决）：扫学生工程目录收 .java。
 * 相对路径正斜杠化、排序保证确定性；只收 .java（资源文件不进编译链路）。
 * @param {string} absDir 工程目录绝对路径（runDoc 已按 docDir + job.projectDir 解析）
 * @returns {{files: {path: string, content: string}[], problems: string[]}}
 */
const collectProjectDir = absDir => {
  const files = []
  const problems = []
  let stat = null
  try { stat = fs.statSync(absDir) } catch { /* 下面统一报 */ }
  if (!stat || !stat.isDirectory()) {
    return { files, problems: [`project 目录不存在或不是目录：${absDir}`] }
  }
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name)
      if (fs.statSync(p).isDirectory()) walk(p)
      else if (name.toLowerCase().endsWith(".java")) {
        files.push({ path: path.relative(absDir, p).split(path.sep).join("/"), content: fs.readFileSync(p, "utf8") })
      }
    }
  }
  try { walk(absDir) } catch (e) { problems.push(`project 目录读取失败：${e.message}`) }
  return { files, problems }
}

module.exports = { STAGES, parseFences, parseDoc, readMrJobFm, jobSpecOf, collectProjectDir }
