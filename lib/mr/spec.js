"use strict"
/**
 * JobSpec——MR 执行器的唯一输入契约（docs/MR-EXECUTOR.md §4.1）。
 *
 * 职责边界：把外部给的任意形状（旧 mr-job: front-matter、未来 TEACHING-SPEC 载荷围栏
 * 的归一产物）收拢成一份**带默认值的合法 JobSpec**。词汇封闭：未知键一律记 problem
 * 不静默（无歧义原则）。纯函数零 I/O——不碰文件系统、不碰 Hadoop；学生源码的收集
 * （collect）与代码语义校验（validate/）分属后续里程碑，这里只管形状与在场性。
 *
 * types 按 scaffold 定必填集（2026-11-13 裁决）：
 *   body/method  map-out/out 必填——骨架生成的依据与签名校验的基准，学生片段里
 *                没有类型信息可推断；in 默认 LongWritable, Text（TextInputFormat 标准位）
 *   class        types 可选——类型已在学生代码里，可回读弱化
 *   project      零织入——job 只认 projectDir（必填，目录外置；相对讲义目录，新布局
 *                允许单层 ../ 指向同级 code/）/mainClass（可省，validate 主类探测）
 *                /input/output/jar，骨架词汇出现即 problem
 *
 * 框架族边界：asserts kind 集合可随 specVersion 扩展（平行族 lib/spark/ 复用骨架），
 * 当前未知 kind 仍报 problem。
 */
const { badRelPath } = require("../fences")

/**
 * project 档的工程目录：默认仍是讲义目录内的相对路径；课程工作区新布局里讲义在
 * `{course}/doc/`、工程是同级那一个 `{course}/code/`，故额外放行**单层** `../`。
 * 只放一层是硬边界——讲义来自服务端，不能借 `../../` 把 collect 引到任意目录去读/
 * 打包系统里的 .java。段内再出现 `..`、`.`、绝对路径、盘符一律拒。
 */
const badProjectDir = p => {
  if (typeof p !== "string" || !p.trim()) return true
  if (/^[\\/]/.test(p) || /^[A-Za-z]:/.test(p)) return true
  const parts = p.trim().split(/[\\/]/).filter(Boolean)
  let ups = 0
  while (parts[0] === "..") { parts.shift(); ups++ }
  return ups > 1 || !parts.length || parts.some(s => s === ".." || s === ".")
}

const SCAFFOLDS = ["body", "method", "class", "project"]
const MODES = ["unit", "local", "yarn"]
const SOURCE_ROLES = ["map", "combine", "partition", "reduce", "driver"]
const KNOWN_TOP = new Set(["specVersion", "id", "scaffold", "mode", "job", "sources", "fixtures", "golden", "asserts", "requires", "limits"])
const KNOWN_JOB = new Set(["name", "types", "combine", "input", "output", "jar", "imports", "classpath", "mainClass", "projectDir"])
const KNOWN_TYPES = new Set(["in", "map-out", "out"])
const KNOWN_LIMITS = new Set(["timeoutMs", "maxOutputBytes"])
const ASSERT_KINDS = ["match-output", "counter", "check-file", "static-rule"]
// TEACHING-SPEC v0 断言词汇的归一处：check-file 原样收、check-code 降级 static-rule
// （代码比对归服务端，执行器只做禁用 API 类静态规则）、match-output 收 run/path/stdin/expected
const KNOWN_ASSERT_KEYS = {
  "match-output": new Set(["kind", "run", "path", "stdin", "expected"]),
  counter: new Set(["kind", "name", "gte", "lte", "eq"]),
  "check-file": new Set(["kind", "path", "mode"]),
  "static-rule": new Set(["kind", "rule", "pattern"]),
}
const GOLDEN_COMPARES = ["exact", "sorted-lines"]
const DEFAULT_LIMITS = { timeoutMs: 20000, maxOutputBytes: 1048576 }

const isStr = v => typeof v === "string"
const nonEmpty = v => isStr(v) && v.trim() !== ""

/** 泛型槽位：'A, B' | ['A','B'] → ['A','B'] */
const typeList = (v, label, problems, origin) => {
  const parts = (Array.isArray(v) ? v : String(v).split(","))
    .map(s => String(s).trim())
    .filter(Boolean)
  if (!parts.length) problems.push(`${origin}：${label} 不能为空`)
  return parts
}

const strList = (v, label, problems, origin) => {
  if (v === undefined) return []
  if (!Array.isArray(v)) { problems.push(`${origin}：${label} 须为字符串数组`); return [] }
  return v.map(s => {
    if (!isStr(s)) problems.push(`${origin}：${label} 元素须为字符串`)
    return String(s)
  }).filter(s => s.trim())
}

const normalizeTypes = (raw, scaffold, problems, origin) => {
  if (raw === undefined) {
    if (scaffold === "class") return null        // class 档回读弱化：无 types 也合法
    problems.push(`${origin}：job.types 必填（body/method 档骨架生成的依据）`)
    return null
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`${origin}：job.types 须为映射`)
    return null
  }
  const types = {}
  for (const key of Object.keys(raw)) {
    if (!KNOWN_TYPES.has(key)) problems.push(`${origin}：未知 job.types 键 “${key}”（可用：${[...KNOWN_TYPES].join(" / ")}）`)
  }
  for (const key of ["in", "map-out", "out"]) {
    if (raw[key] === undefined) {
      if (key === "in") { types.in = ["LongWritable", "Text"]; continue }
      if (scaffold === "class") continue         // class 档槽位可缺，validate 回读学生代码
      problems.push(`${origin}：job.types.${key} 必填（body/method 档）`)
      continue
    }
    types[key] = typeList(raw[key], `job.types.${key}`, problems, origin)
  }
  return Object.keys(types).length ? types : null
}

const normalizeJob = (raw, scaffold, problems, origin) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`${origin}：job 必填（作业骨架声明）`)
    return null
  }
  const job = {}
  for (const key of Object.keys(raw)) {
    if (!KNOWN_JOB.has(key)) problems.push(`${origin}：未知 job 键 “${key}”（可用：${[...KNOWN_JOB].join(" / ")}）`)
  }
  if (scaffold === "project") {
    for (const key of ["types", "combine", "imports", "classpath"]) {
      if (raw[key] !== undefined) problems.push(`${origin}：project 档零织入，job.${key} 无意义`)
    }
    // mainClass 可省——省略时由 validate 主类探测（扫 public static void main，draft §5 L4）
    job.mainClass = raw.mainClass
    if (!nonEmpty(raw.projectDir)) problems.push(`${origin}：project 档 job.projectDir 必填（学生工程目录，相对讲义目录）`)
    else if (badProjectDir(raw.projectDir)) problems.push(`${origin}：job.projectDir 须为讲义目录内相对路径、或单层 ../ 指向同级工程：${raw.projectDir}`)
    job.projectDir = raw.projectDir
  } else {
    if (raw.projectDir !== undefined) problems.push(`${origin}：job.projectDir 仅 project 档可写`)
    if (!nonEmpty(raw.name)) problems.push(`${origin}：job.name 必填`)
    job.name = raw.name
    const types = normalizeTypes(raw.types, scaffold, problems, origin)
    if (types) job.types = types
    const combine = raw.combine ?? ""
    if (combine !== "" && combine !== "reduce") problems.push(`${origin}：job.combine 仅支持 reduce（复用 Reducer）或空，收到 “${combine}”`)
    job.combine = combine
    job.imports = strList(raw.imports, "job.imports", problems, origin)
    if (raw.classpath !== undefined && !isStr(raw.classpath)) problems.push(`${origin}：job.classpath 须为字符串`)
    job.classpath = isStr(raw.classpath) ? raw.classpath : ""
    if (raw.mainClass !== undefined) problems.push(`${origin}：job.mainClass 仅 project 档可写`)
  }
  // input/output 全档必填：非 project 是骨架 Driver 的 argv，project 是提交 argv 本身
  for (const key of ["input", "output"]) {
    if (!nonEmpty(raw[key])) { problems.push(`${origin}：job.${key} 必填`); continue }
    if (badRelPath(raw[key])) problems.push(`${origin}：job.${key} 须为章工作目录内的相对路径：${raw[key]}`)
    job[key] = raw[key]
  }
  job.jar = nonEmpty(raw.jar) ? raw.jar : (scaffold === "project" ? "job.jar" : `${String(raw.name ?? "job").toLowerCase()}.jar`)
  return job
}

const normalizeSources = (raw, scaffold, problems, origin) => {
  if (raw === undefined) return []             // spec 层不要求在场——sources 由 collect 收集（M1）
  if (!Array.isArray(raw)) { problems.push(`${origin}：sources 须为数组`); return [] }
  if (scaffold === "project" && raw.length) problems.push(`${origin}：project 档源码由 collect 从目录/围栏收集，spec.sources 须为空`)
  return raw.map((s, i) => {
    const at = `${origin}：sources[${i}]`
    if (!s || typeof s !== "object" || Array.isArray(s)) { problems.push(`${at} 须为对象`); return null }
    if (!SOURCE_ROLES.includes(s.role)) problems.push(`${at}：role 须为 ${SOURCE_ROLES.join(" / ")}，收到 “${s.role}”`)
    if (!nonEmpty(s.code)) problems.push(`${at}：code 必填`)
    if (s.file !== undefined && badRelPath(s.file)) problems.push(`${at}：file 须为相对路径：${s.file}`)
    return { role: s.role, code: s.code, ...(s.file !== undefined ? { file: s.file } : {}) }
  }).filter(Boolean)
}

const normalizeFixtures = (raw, problems, origin) => {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) { problems.push(`${origin}：fixtures 须为数组`); return [] }
  return raw.map((f, i) => {
    const at = `${origin}：fixtures[${i}]`
    if (!f || typeof f !== "object" || Array.isArray(f)) { problems.push(`${at} 须为对象`); return null }
    if (!nonEmpty(f.path) || badRelPath(f.path)) { problems.push(`${at}：path 须为章工作目录内的相对路径：${f.path ?? "(空)"}`); return null }
    if (!isStr(f.content)) { problems.push(`${at}：content 须为字符串`); return null }
    return { path: f.path, content: f.content }
  }).filter(Boolean)
}

const normalizeGolden = (raw, problems, origin) => {
  if (raw === undefined) return null
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) { problems.push(`${origin}：golden 须为映射`); return null }
  if (!nonEmpty(raw.path) || badRelPath(raw.path)) { problems.push(`${origin}：golden.path 须为章工作目录内的相对路径：${raw.path ?? "(空)"}`); return null }
  if (!isStr(raw.content)) { problems.push(`${origin}：golden.content 须为字符串`); return null }
  const compare = raw.compare ?? "exact"
  if (!GOLDEN_COMPARES.includes(compare)) problems.push(`${origin}：golden.compare 须为 ${GOLDEN_COMPARES.join(" / ")}，收到 “${compare}”`)
  return { path: raw.path, content: raw.content, compare }
}

const normalizeAsserts = (raw, problems, origin) => {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) { problems.push(`${origin}：asserts 须为数组`); return [] }
  return raw.map((a, i) => {
    const at = `${origin}：asserts[${i}]`
    if (!a || typeof a !== "object" || Array.isArray(a)) { problems.push(`${at} 须为对象`); return null }
    if (!ASSERT_KINDS.includes(a.kind)) {
      problems.push(`${at}：未知断言 kind “${a.kind}”（可用：${ASSERT_KINDS.join(" / ")}）`)
      return null
    }
    const known = KNOWN_ASSERT_KEYS[a.kind]
    for (const key of Object.keys(a)) {
      if (!known.has(key)) problems.push(`${at}：${a.kind} 断言未知键 “${key}”`)
    }
    if (a.kind === "counter") {
      if (!nonEmpty(a.name)) problems.push(`${at}：counter.name 必填`)
      const th = ["gte", "lte", "eq"].filter(k => a[k] !== undefined)
      if (th.length !== 1) problems.push(`${at}：counter 须恰一个阈值 gte/lte/eq`)
      else if (typeof a[th[0]] !== "number") problems.push(`${at}：counter.${th[0]} 须为数字`)
    } else if (a.kind === "check-file") {
      if (!nonEmpty(a.path) || badRelPath(a.path)) problems.push(`${at}：check-file.path 须为章工作目录内的相对路径：${a.path ?? "(空)"}`)
      const mode = a.mode ?? "present"
      if (mode !== "present" && mode !== "absent") problems.push(`${at}：check-file.mode 须为 present / absent，收到 “${mode}”`)
      return { kind: a.kind, path: a.path, mode }
    } else if (a.kind === "static-rule") {
      if (!nonEmpty(a.rule)) problems.push(`${at}：static-rule.rule 必填（如禁用 API 规则名）`)
    }
    return { ...a }
  }).filter(Boolean)
}

/**
 * TEACHING-SPEC §3.6 骨架依赖：project 档讲义显式声明实验 2+ 依赖的骨架
 * `requires: [class=WordCountMapper, file=pom.xml]`。
 * 只收两种动词、精确值；class= 是类名（姓名包名无关），file= 是工程内相对路径
 * （禁 `..` 逃逸；比 job.projectDir 更严——后者另有单层 `../` 例外）。
 * 非 project 档写了即 problem——零织入档没有「学生自建工程」这个实体，
 * 声明依赖是无意义的空承诺。
 */
const normalizeRequires = (raw, scaffold, problems, origin) => {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) { problems.push(`${origin}：requires 须为字符串数组（- class=… / - file=…）`); return [] }
  const out = []
  for (const item of raw) {
    if (!isStr(item)) { problems.push(`${origin}：requires 项须为字符串`); continue }
    const text = String(item).trim()
    const m = /^(class|file)=(.*)$/.exec(text)
    if (!m) { problems.push(`${origin}：requires 项须为 class=… 或 file=…，收到 “${text}”`); continue }
    const value = m[2].trim().replace(/^"([^"]*)"$/, "$1").replace(/^'([^']*)'$/, "$1").trim()
    if (!value) { problems.push(`${origin}：requires 项 ${m[1]}= 值为空`); continue }
    if (m[1] === "file" && badRelPath(value)) { problems.push(`${origin}：requires 的 file= 须为工程内相对路径：${value}`); continue }
    out.push({ kind: m[1], value })
  }
  if (out.length && scaffold !== "project") {
    problems.push(`${origin}：requires 仅 project 档可写（骨架在学生自建工程里），当前 scaffold=${scaffold}`)
  }
  return out
}

const normalizeLimits = (raw, problems, origin) => {
  const limits = { ...DEFAULT_LIMITS }
  if (raw === undefined) return limits
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) { problems.push(`${origin}：limits 须为映射`); return limits }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_LIMITS.has(key)) problems.push(`${origin}：未知 limits 键 “${key}”（可用：${[...KNOWN_LIMITS].join(" / ")}）`)
    else if (typeof raw[key] !== "number" || raw[key] <= 0) problems.push(`${origin}：limits.${key} 须为正数`)
    else limits[key] = raw[key]
  }
  return limits
}

/**
 * 归一外部输入为合法 JobSpec。任何问题（未知键/缺必填/非法值）都进 problems 且
 * ok:false——不做部分修复，避免半合法 spec 流进后续阶段。
 * @returns {{ok: boolean, spec?: object, problems: string[]}}
 */
const normalizeJobSpec = (input, { origin = "spec" } = {}) => {
  const src = input && typeof input === "object" && !Array.isArray(input) ? input : null
  if (!src) return { ok: false, problems: [`${origin}：JobSpec 须为对象`] }
  const problems = []
  for (const key of Object.keys(src)) {
    if (!KNOWN_TOP.has(key)) problems.push(`${origin}：未知键 “${key}”（可用：${[...KNOWN_TOP].join(" / ")}）`)
  }
  const specVersion = src.specVersion ?? 1
  if (specVersion !== 1) problems.push(`${origin}：specVersion 仅支持 1，收到 ${JSON.stringify(specVersion)}`)
  if (!nonEmpty(src.id)) problems.push(`${origin}：id 必填（作业标识）`)
  const scaffold = src.scaffold ?? "body"
  if (!SCAFFOLDS.includes(scaffold)) problems.push(`${origin}：scaffold 须为 ${SCAFFOLDS.join(" / ")}，收到 “${scaffold}”`)
  const mode = src.mode ?? "local"
  if (!MODES.includes(mode)) problems.push(`${origin}：mode 须为 ${MODES.join(" / ")}，收到 “${mode}”`)

  const job = normalizeJob(src.job, scaffold, problems, origin)
  const sources = normalizeSources(src.sources, scaffold, problems, origin)
  const fixtures = normalizeFixtures(src.fixtures, problems, origin)
  const golden = normalizeGolden(src.golden, problems, origin)
  const asserts = normalizeAsserts(src.asserts, problems, origin)
  const requires = normalizeRequires(src.requires, scaffold, problems, origin)
  const limits = normalizeLimits(src.limits, problems, origin)

  if (problems.length) return { ok: false, problems }
  return { ok: true, spec: { specVersion, id: src.id, scaffold, mode, job, sources, fixtures, golden, asserts, requires, limits }, problems }
}

/** fm 的 asserts 走 kv 串列表（与围栏标注串同风格：`- kind=check-file path=src/X.java`）；
 *  已是对象的条目原样过（直接调 normalizeJobSpec 的调用方）。非 kv 串原样交 spec 报 problem。 */
const parseAssertLines = raw => {
  if (!Array.isArray(raw)) return raw
  return raw.map(item => {
    if (typeof item !== "string") return item
    const obj = {}
    for (const tok of item.trim().split(/\s+/)) {
      const eq = /^([A-Za-z][\w-]*)=(.*)$/.exec(tok)
      if (!eq) return item
      obj[eq[1]] = eq[2]
    }
    return obj
  })
}

/**
 * 旧 `mr-job:` front-matter（collect.readMrJobFm 的产出）→ JobSpec：
 * fm 顶层的 scaffold/mode 直通档位/后端（缺省 body/local），golden/asserts/requires
 * 直通契约顶层（asserts 为 kv 串列表，就地解析；requires 为 class=/file= 列表），
 * 其余键归 job；id 从 name 派生（小写）；sources 留空
 * ——body/method/class 由 collect 从围栏收，project 由 collectProjectDir 从外部目录收
 * （目录外置，2026-11-13 裁决）。
 */
const specFromFrontMatter = (fm, { id } = {}) => {
  const fmObj = fm && typeof fm === "object" && !Array.isArray(fm) ? fm : {}
  const { scaffold, mode, golden, asserts, requires, ...jobRest } = fmObj
  return normalizeJobSpec({
    id: id ?? (nonEmpty(jobRest.name) ? String(jobRest.name).toLowerCase() : undefined),
    scaffold: scaffold ?? "body",
    mode: mode ?? "local",
    job: jobRest,
    golden,
    asserts: parseAssertLines(asserts),
    requires,
    sources: [],
  }, { origin: "mr-job:" })
}

module.exports = { SCAFFOLDS, MODES, SOURCE_ROLES, normalizeJobSpec, specFromFrontMatter }
