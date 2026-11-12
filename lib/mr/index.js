"use strict"
/**
 * MR 执行器编排（MR-EXECUTOR §3 index.js / §6 阶段机）：
 *
 *   execute(spec, opts)  纯管线：JobSpec → 织入 → 沙箱 → javac → jar → [提交] → RunReport
 *   runDoc(md, opts)     文档入口：collect（fm 结构 + 块收集）→ spec 门禁 → execute
 *
 * 任何阶段失败都返回 RunReport（stage 指明死在哪），不抛异常——与引擎「失败走契约」
 * 铁律一致。stage 映射：fm 问题→spec、块问题→collect、织入→scaffold、javac/jar→build
 * （诊断 kind 区分）、提交→submit。job 的 code/stdout/stderr 是 local 后端的进程观测
 * （M4 observe 收口）。
 */
const fs = require("fs")
const path = require("path")
const { emptyReport, addDiagnostic, failAt } = require("./report")
const { parseDoc, jobSpecOf } = require("./collect")
const { weaveBody } = require("./scaffolds/body")
const { remap } = require("./scaffolds/remap")
const { jdkOf, hadoopHomeOf, classPathOf, hermeticConf } = require("./env")
const { prepareWorkdir, materializeFiles } = require("./workdir")
const { compile, pack } = require("./build")
const { submit } = require("./backend/local")

/**
 * 纯管线。spec 须为完整 JobSpec（sources/fixtures 已注入——runDoc 路径由 collect 完成）。
 * @param {{compileOnly?, jdkHome?, hadoopHome?, timeoutMs?, workdir?, docDir?,
 *          onChunk?, onStage?}} opts
 * @returns {Promise<object>} RunReport
 */
const execute = async (spec, opts = {}) => {
  const r = emptyReport(spec)
  const workdir = opts.workdir ?? path.join(opts.docDir ?? process.cwd(), ".mdjob")
  r.artifacts.workdir = workdir

  // scaffold：织入（fail-closed）
  const w = weaveBody(spec)
  if (!w.ok) {
    for (const p of w.problems) addDiagnostic(r, { kind: "scaffold", message: p })
    return failAt(r, "scaffold")
  }

  // 沙箱：整删重建 → hermetic conf → fixtures 物化 → 织入产物落 src/
  prepareWorkdir(workdir)
  hermeticConf(workdir)
  materializeFiles(spec.fixtures, workdir)
  const fileNames = []
  for (const [name, f] of Object.entries(w.files)) {
    fs.writeFileSync(path.join(workdir, "src", name), f.code + "\n", "utf8")
    fileNames.push(name)
  }
  r.artifacts.sources = fileNames
  opts.onStage?.("weave", { files: fileNames, workdir })

  // build：环境解析 → javac → jar（诊断经 remap 回映片段行号）
  const jdk = jdkOf(opts.jdkHome)
  if (!jdk) {
    addDiagnostic(r, { kind: "env", message: "找不到 JDK：请设 MDX_JDK_HOME 或 JAVA_HOME" })
    return failAt(r, "build")
  }
  const hadoopHome = hadoopHomeOf(opts.hadoopHome)
  const cp = classPathOf(w.classpath, hadoopHome)
  if (!cp) {
    addDiagnostic(r, { kind: "env", message: "找不到 hadoop 客户端 jar：MDX_HADOOP_HOME / HADOOP_HOME 须指向完整发行版（含 share/hadoop），或在 mr-job.classpath 里写 jar 位置" })
    return failAt(r, "build")
  }
  const classes = path.join(workdir, "classes")
  const srcs = fileNames.map(n => path.join(workdir, "src", n))
  const c = await compile(jdk, cp, classes, srcs, { onChunk: opts.onChunk })
  if (c.code !== 0) {
    for (const line of remap(w, c.stderr || c.stdout)) addDiagnostic(r, { kind: "javac", message: line })
    return failAt(r, "build")
  }
  const jarPath = path.join(workdir, w.jar)
  const j = await pack(jdk, jarPath, w.mainClass, classes)
  if (j.code !== 0) {
    for (const line of (j.stderr || j.stdout).split("\n").filter(Boolean)) addDiagnostic(r, { kind: "jar", message: line })
    return failAt(r, "build")
  }
  r.artifacts.jar = jarPath
  if (opts.compileOnly) return r

  // submit：本地后端（yarn 是 M6 的事）
  const s = await submit(w, { workdir, jdk, hadoopHome, cp, timeoutMs: opts.timeoutMs, onChunk: opts.onChunk, onStage: opts.onStage })
  r.artifacts.output = s.outDir
  r.job = {
    counters: {},                        // counter 采集归 observe（M4）；local 后端先空着
    durationMs: s.durationMs,
    outputFiles: s.outputFiles.map(f => f.path),
    bytes: s.bytes,
    code: s.code, stdout: s.stdout, stderr: s.stderr,
  }
  if (s.code !== 0) return failAt(r, "submit")
  return r
}

/**
 * 文档入口：collect → 门禁（spec 层问题 → stage "spec"，块层问题 → stage "collect"）→ execute。
 * @param {string} md 讲义全文
 * @param {object} opts 同 execute，另支持 { id? }（覆盖从 name 派生的作业标识）
 */
const runDoc = async (md, opts = {}) => {
  const parsed = parseDoc(md)
  const job = jobSpecOf(parsed, { id: opts.id })
  const r = emptyReport(job.spec ?? undefined)
  const specProblems = [...(parsed.problems ?? []), ...job.problems]
  if (specProblems.length) {
    for (const p of specProblems) addDiagnostic(r, { kind: "spec", message: p })
    return failAt(r, "spec")
  }
  if (job.blockProblems.length) {
    for (const p of job.blockProblems) addDiagnostic(r, { kind: "collect", message: p })
    return failAt(r, "collect")
  }
  return execute(job.spec, opts)
}

module.exports = { execute, runDoc, parseDoc, jobSpecOf, weaveBody, remap }
