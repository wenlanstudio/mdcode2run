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
const { emptyReport, addDiagnostic, addAssert, failAt } = require("./report")
const { parseDoc, jobSpecOf, collectProjectDir } = require("./collect")
const { scaffoldOf } = require("./scaffolds/index")
const { weaveBody } = require("./scaffolds/body")     // 再导出：回归测试与宿主直调 L1 织入
const { validateFor } = require("./validate/index")
const { remap } = require("./scaffolds/remap")
const { jdkOf, hadoopHomeOf, classPathOf, hermeticConf } = require("./env")
const { prepareWorkdir, materializeFiles, runDirOf, pruneRuns } = require("./workdir")
const { compile, pack } = require("./build")
const { submit } = require("./backend/local")
const { unitDriver, runUnit } = require("./backend/unit")
const { parseCounters } = require("./observe")
const { runAsserts } = require("./asserts/index")
const { checkRequires } = require("./requires")

/**
 * 纯管线。spec 须为完整 JobSpec（sources/fixtures 已注入——runDoc 路径由 collect 完成）。
 * @param {{compileOnly?, jdkHome?, hadoopHome?, timeoutMs?, workdir?, docDir?,
 *          onChunk?, onStage?}} opts —— hadoopHome 仅供引擎 API 兼容，面板不传；
 *        常规走 HADOOP_HOME。原生层 bin = hadoopHome/bin。
 * @returns {Promise<object>} RunReport
 */
const execute = async (spec, opts = {}) => {
  const r = emptyReport(spec)
  // 每次运行全新沙箱目录（见 workdir.runDirOf 的注释：Windows delete-pending 锁
  // 让"删旧建新"不可靠，重跑即炸）；显式 opts.workdir 供测试/特殊宿主钉死目录。
  const base = path.join(opts.docDir ?? process.cwd(), ".mdjob")
  const workdir = opts.workdir ?? runDirOf(base)
  r.artifacts.workdir = workdir

  // scaffold：按档分派织入（fail-closed）
  const adapter = scaffoldOf(spec.scaffold)
  if (!adapter) {
    addDiagnostic(r, { kind: "scaffold", message: `未知 scaffold：${spec.scaffold}` })
    return failAt(r, "scaffold")
  }
  const w = adapter(spec, opts)
  if (!w.ok) {
    for (const p of w.problems) addDiagnostic(r, { kind: "scaffold", message: p })
    return failAt(r, "scaffold")
  }

  // validate：按档静态校验（L2 签名陷阱 / L3 类形 / L4 主类探测——都赶在 javac 之前）
  const vdiag = validateFor(spec, w)
  if (vdiag.length) {
    for (const d of vdiag) addDiagnostic(r, d)
    return failAt(r, "validate")
  }

  // unit 模式（M3）：unit 驱动入编译集（与栈同源 stub，无需 Hadoop 运行时）；project 档无 stub 可织
  if (spec.mode === "unit") {
    if (spec.scaffold === "project") {
      addDiagnostic(r, { kind: "backend", message: "unit 模式仅限 body/method/class 档——project 档学生自带 Driver，无 stub 对象可织" })
      return failAt(r, "submit")
    }
    const driver = unitDriver(spec, w)
    if (!driver) {
      addDiagnostic(r, { kind: "backend", message: "unit 模式需要类型信息：mr-job.types 未声明，且无法从完整类泛型回读（class 档需 Mapper/Reducer 完整类各带 extends 泛型）" })
      return failAt(r, "scaffold")
    }
    w.files["MdUnitDriver.java"] = driver
  }

  // 沙箱：整删重建 → hermetic conf → fixtures 物化 → 产物落 src/（project 档带子目录）。
  // 文件系统故障（目录被占用等）走诊断而不是裸抛——上课时炸栈比报错更糟。
  const fileNames = []
  try {
    prepareWorkdir(workdir)
    hermeticConf(workdir)
    materializeFiles(spec.fixtures, workdir)
    for (const [name, f] of Object.entries(w.files)) {
      const target = path.join(workdir, "src", name)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, f.code + "\n", "utf8")
      fileNames.push(name)
    }
    r.artifacts.sources = fileNames
    opts.onStage?.("weave", { files: fileNames, workdir })
    if (!opts.workdir) pruneRuns(base, path.basename(workdir))
  } catch (e) {
    addDiagnostic(r, { kind: "workdir", message: `作业工作目录准备失败：${e.message}` })
    return failAt(r, "collect")
  }

  // build：环境解析 → javac → jar（诊断经 remap 回映片段行号）
  const jdk = jdkOf(opts.jdkHome)
  if (!jdk) {
    addDiagnostic(r, { kind: "env", message: "找不到 JDK：请在偏好设置「代码执行」指定 JDK 目录，或设系统 JAVA_HOME" })
    return failAt(r, "build")
  }
  const hadoopHome = hadoopHomeOf(opts.hadoopHome)
  const cp = classPathOf(w.classpath, hadoopHome)
  if (!cp) {
    addDiagnostic(r, { kind: "env", message: "找不到 hadoop 客户端 jar：系统 HADOOP_HOME 须指向完整发行版（含 share/hadoop），或在 mr-job.classpath 里写 jar 位置" })
    return failAt(r, "build")
  }
  const classes = path.join(workdir, "classes")
  const srcs = fileNames.map(n => path.join(workdir, "src", n))
  const c = await compile(jdk, cp, classes, srcs, { onChunk: opts.onChunk })
  if (c.code !== 0) {
    // project 档零织入：javac 的 file:line 就是学生行号，不经 remap——只把沙箱绝对路径
    // 改写成工程内相对路径（学生看到 WordCountReducer.java:12，不是 .mdjob 里的一长串）
    const srcRoot = path.join(workdir, "src") + path.sep
    const lines = spec.scaffold === "project"
      ? String(c.stderr || c.stdout).split(/\r?\n/).filter(x => x.trim())
        .map(x => x.split(srcRoot).join("").split(`${workdir}/src/`).join(""))
      : remap(w, c.stderr || c.stdout)
    for (const line of lines) addDiagnostic(r, { kind: "javac", message: line })
    return failAt(r, "build")
  }
  let jarPath = null
  if (spec.mode !== "unit") {            // unit 模式不出 jar：classes 直启 MdUnitDriver
    jarPath = path.join(workdir, w.jar)
    const j = await pack(jdk, jarPath, w.mainClass, classes)
    if (j.code !== 0) {
      for (const line of (j.stderr || j.stdout).split("\n").filter(Boolean)) addDiagnostic(r, { kind: "jar", message: line })
      return failAt(r, "build")
    }
    r.artifacts.jar = jarPath
  }
  if (opts.compileOnly) return r

  // submit：后端按 mode 分派（yarn 属 M6，先如实报未实现）
  let s
  if (spec.mode === "unit") {
    s = await runUnit(w, { workdir, jdk, cp, timeoutMs: opts.timeoutMs, onChunk: opts.onChunk, onStage: opts.onStage })
  } else if (spec.mode === "local") {
    s = await submit(w, { workdir, jdk, hadoopHome, cp, timeoutMs: opts.timeoutMs, onChunk: opts.onChunk, onStage: opts.onStage })
  } else {
    addDiagnostic(r, { kind: "backend", message: `mode=${spec.mode} 的执行后端尚未实现（yarn 属 M6）` })
    return failAt(r, "submit")
  }
  r.artifacts.output = s.outDir
  r.job = {
    counters: parseCounters(s.stdout),   // observe（M4）：本地提交的 Counters 段；unit 恒 {}
    durationMs: s.durationMs,
    outputFiles: s.outputFiles.map(f => f.path),
    bytes: s.bytes,
    code: s.code, stdout: s.stdout, stderr: s.stderr,
  }
  if (s.code !== 0) return failAt(r, "submit")

  // asserts（M4）：逐条核对，失败记录照收、stage="assert"——只报事实不算分
  const records = runAsserts(spec, { workdir, job: r.job, w })
  for (const rec of records) addAssert(r, rec)
  const failed = records.filter(rec => rec.passed === false)
  if (failed.length) {
    addDiagnostic(r, { kind: "assert", message: `断言未全通过：${failed.map(f => f.kind).join("、")}` })
    return failAt(r, "assert")
  }
  return r
}

/**
 * 文档入口：collect → 门禁（spec 层问题 → stage "spec"，块层问题 → stage "collect"）→ execute。
 * project 档（目录外置）在此收外部工程目录（docDir + job.projectDir）。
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
  if (job.spec.scaffold === "project") {
    const dir = path.resolve(opts.docDir ?? process.cwd(), job.spec.job.projectDir ?? ".")
    const c = collectProjectDir(dir)
    if (c.problems.length) {
      for (const p of c.problems) addDiagnostic(r, { kind: "collect", message: p })
      return failAt(r, "collect")
    }
    opts.projectFiles = c.files
    // §3.6 骨架依赖前置检查：实验 2+ 的讲义显式声明依赖实验 1 自建的骨架，
    // 缺了就回实验 1，不进编译提交（这里拦，validate/javac 都还没开始）
    const req = checkRequires(job.spec.requires, { files: c.files, dir })
    if (req.length) {
      for (const p of req) addDiagnostic(r, { kind: "requires", message: p })
      return failAt(r, "collect")
    }
  }
  return execute(job.spec, opts)
}

module.exports = { execute, runDoc, parseDoc, jobSpecOf, weaveBody, remap }
