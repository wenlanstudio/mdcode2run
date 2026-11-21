"use strict"
/**
 * mdcode2run —— Markdown 代码执行引擎。
 *
 * 无头核心：四层架构原样保留——
 *   ① Runner（runners/，纯 Node）→ ② 语言模块（languages/，能力/配置/路由）
 *   → ③ 编排（fences/sessions/chapter/session-run）→ 门面（本文件）。
 * 原来的 ④ 宿主适配与全部 UI（结果卡片 / 放映浮层 / ▶ 按钮）不进引擎——
 * 呈现归宿主（md2slides 放映器或任意自定义宿主渲染结果契约）。
 *
 * 铁律：引擎不知道 DOM 的存在。结果只经结果契约 + events 事件流交付：
 *   run(ctx) → { ok, kind, stdout, text, error, rows?, images?, session?, job?, expect? }
 *   events: started {family,line,surface} / chunk {…,stream,text} / done {…,ok,duration,error?}
 *
 * 配置六层（DESIGN §4）：tech < course < doc(front-matter preset+override) < chapter < block < engine；
 * engine 层持有全部秘密（config.secrets 供 ${NAME} 占位符取真值，config.<family> 直配兜底）。
 * v1 实现 tech/course/doc/engine 四层；chapter/block override 留位。
 */

const fs = require("fs")
const path = require("path")
const { parseFences, parseChapters, locateFence, isMrDoc, mrOwns, MR_STAGES } = require("./fences")
const { frontMatterOf } = require("./front-matter")
const { createRunEvents } = require("./events")
const { BUILTIN_TECHS, BUILTIN_COURSES, resolveFamily, presetNameOf } = require("./preset")
const { createJournal } = require("./journal")
const { serializeTrace, parseTrace, planTrace, TRACE_SRCS } = require("./trace")
const { fnv1a, writeFileFence } = require("./chapter")
const { checkExpect, expectError } = require("./expect")
const { chapterWorkdir } = require("./session-run")
const { runDoc: mrRunDoc } = require("./mr")
const { parseSteps, stepsFromTrace } = require("./mr/steps")
const todoMod = require("./mr/todo")
const { checkAhead, stepVerdict } = require("./mr/guard")
const { emptyReport, addDiagnostic, failAt } = require("./mr/report")

const LANGUAGES = {
  python: require("./languages/python"),
  java: require("./languages/java"),
  shell: require("./languages/shell"),
  powershell: require("./languages/powershell"),
  mysql: require("./languages/mysql"),
  hive: require("./languages/hive"),
}

/** 契约失败结果的标准形状（与 runners 的失败返回同构）。 */
const contractFail = error => ({ ok: false, kind: "none", stdout: "", text: "", error })

/**
 * 可执行角色的块：code 与 setup（setup 是引导块，▶ 可跑、重放也跑）；
 * demo / file / invalid（标注冲突）不参与执行。
 */
// file 块是自执行块：点 ▶ 只写自己这一个文件（A 方案，见 FENCE.md §4）。
const RUNNABLE_ROLES = new Set(["code", "setup", "file"])
const FILE_FAMILY = "file"   // 伪族：file 块的语言标记只决定高亮，执行走 writeFileFence

/**
 * @param {object} [opts]
 * @param {object} [opts.config] engine 层：{ <family>: {KEY,…} } 直配（无 preset 时的
 *   唯一来源，可放秘密）+ { secrets: {NAME: 真值} } 供 preset 的 ${NAME} 占位符取值。
 * @param {object} [opts.techs] 技术 schema 追加/覆盖（键合入内置六族）
 * @param {object} [opts.courses] 课程装订追加/覆盖（键合入内置六门课）
 * @param {string} [opts.documentPath] 当前文档路径（会话身份的锚）；空串 = 未存盘（会话
 *   key 不含路径）。
 * @param {string} [opts.documentDir] 文档所在目录（相对 class-path / 本机执行的基准）。
 * @param {string} [opts.tracePath] trace sidecar 路径（DESIGN §7，如 lec3.md.trace）。
 *   给了则启动时自动加载合并、每次记账自动追加一行；不给 = 纯内存 journal。
 * @param {string|object[]} [opts.teacherTrace] 教师录制 trace（发布物下发，JSONL 文本或
 *   条目数组）。**只读序列**：只定步序、不进 journal、不写 sidecar，见 §11 双源分离。
 */
const createEngine = ({ config = {}, techs = {}, courses = {}, documentPath = "", documentDir = "", tracePath = "", teacherTrace: teacherTraceInit = null } = {}) => {
  const techTable = { ...BUILTIN_TECHS, ...techs }
  const courseTable = { ...BUILTIN_COURSES, ...courses }
  const secrets = (config && typeof config.secrets === "object" && config.secrets) || {}
  const events = createRunEvents()
  const journal = createJournal()   // 执行日志（DESIGN §7）：**学生自己的** ▶ 序列
  let teacherSeq = []               // 教师录制 trace：只读定序源，绝不 merge 进 journal
  const baseMods = new Map()   // family → 语言模块（langs 探测 + 无 preset 时的执行实现）
  const docMods = new Map()    // `${documentPath}#${family}` → preset 解析后的执行模块

  const baseMod = family => {
    if (!baseMods.has(family)) {
      const factory = LANGUAGES[family]
      if (!factory) return null
      baseMods.set(family, factory.create({ config: config[family] ?? {} }))
    }
    return baseMods.get(family)
  }

  /** 语言标记 → 语言族。LANGS 在引擎配置层（config.<family>.LANGS），不在前言层。 */
  const familyOf = lang => {
    const key = String(lang ?? "").toLowerCase()
    if (!key) return null
    for (const name of Object.keys(LANGUAGES)) {
      if (baseMod(name).langs.includes(key)) return name
    }
    return null
  }

  /**
   * 执行模块：文档 front-matter 带 `preset: <课程名>` 时按六层解析
   * （tech 默认 < course 装订 < doc 覆盖，${NAME} 去 engine 层取真值），
   * 解析失败返回报错壳模块（运行时给出明确人话）；不带 preset 走现状直配。
   * 按文档缓存——同一引擎开多篇文档互不串配置。
   */
  const execMod = (family, fm) => {
    const key = `${documentPath || "anon"}#${family}`
    if (docMods.has(key)) return docMods.get(key)
    const base = baseMod(family)
    if (!base) return null
    let m = base
    const presetName = presetNameOf(fm)
    if (presetName) {
      const { config: resolved, problems } = resolveFamily({
        family, courseName: presetName, techs: techTable, courses: courseTable, secrets,
        docOverride: fm?.codeExec?.[family] ?? {},
      })
      if (problems.length) {
        const message = `环境档案解析失败（preset: ${presetName}）：${problems.join("；")}`
        m = {
          family, langs: base.langs,
          checkRuntime: () => ({ ok: false, message }),
          runOpts: () => ({}),
          run: async () => contractFail(message),
          resetSession: () => {}, dispose: () => {},
        }
      } else {
        m = LANGUAGES[family].create({ config: resolved })
      }
    }
    docMods.set(key, m)
    return m
  }

  /** 由 fence 构造运行上下文。chapter 定位失败时 session.key = null（退回一次性执行）。 */
  const ctxOf = (md, fence, family, precomputed = {}) => {
    const m = baseMod(family)
    const langs = m?.langs ?? []   // file 伪族无语言模块，langs 空即可
    const fences = precomputed.fences ?? parseFences(md)
    const chapters = precomputed.chapters ?? parseChapters(md, fences)
    const fm = precomputed.fm ?? frontMatterOf(md)
    const chapter = chapters.find(c => c.fences.includes(fence)) ?? null
    const docDir = documentDir || (documentPath ? path.dirname(documentPath) : "")
    return {
      family,
      lang: fence.lang,
      langs,
      source: fence.code,
      meta: fence.meta,
      line: fence.line,
      doc: { md, path: documentPath, dir: docDir, fm },
      // 会话身份（DESIGN §4）：文档路径 + 章行号 + 语言族；章工作目录的 key 不含语言族
      //（同章跨语言共享目录）。sessionRun 消费 session 视图：{key, workdirKey, chapter, fences, position, langs}
      session: chapter ? {
        key: `${documentPath}#${chapter.line}#${family}`,
        workdirKey: `${documentPath}#${chapter.line}`,
        docDir,
        chapter: chapter.title,
        fences: chapter.fences,
        position: chapter.fences.indexOf(fence),
        langs,
      } : null,
    }
  }

  /**
   * 解析一篇 md 的全部可执行面：块清单（带语言族与角色）、章、front-matter 视图。
   * 消费者拿它建 UI（哪些块出 ▶）、CLI 拿它做 list。
   * kind = "mr"（front-matter 带 mr-job: 的作业文档，docs/MR-EXECUTOR.md）：stage 片段与
   * job 提交块 mrOwned（块级 ▶ 收起，入口收敛到 runDocument）；普通 bash/java/tunnel 块
   * runnable 照旧——体裁是加法不是减法，Hadoop 讲义本来就是混合体。
   */
  const parse = md => {
    const fences = parseFences(md)
    const chapters = parseChapters(md, fences)
    const fm = frontMatterOf(md)
    const isMr = isMrDoc(md)
    const blocks = fences.map((f, index) => {
      const family = familyOf(f.lang)
      const stage = isMr
        ? (f.info.split(/[ \t]+/).slice(1).map(w => w.toLowerCase()).find(w => MR_STAGES.has(w)) ?? null)
        : null
      const mrOwned = isMr && (stage !== null || !!f.meta.job)
      const isFile = f.meta.role === "file"
      return {
        index, lang: f.lang, family: isFile ? FILE_FAMILY : family, supported: isFile || !!family,
        // file 块的语言标记（text/xml/csv/java）只管高亮，执行走自物化，不受 familyOf 约束
        runnable: (isFile || !!family) && !mrOwned && RUNNABLE_ROLES.has(f.meta.role) && f.meta.problems.length === 0,
        line: f.line, end: f.end,
        role: f.meta.role, job: !!f.meta.job,
        file: f.meta.file,
        fileScope: f.meta.fileScope ?? "chapter",
        expect: f.meta.expect,
        todo: f.meta.todo ?? null,
        fillable: isMr && f.meta.role === "todo" && f.meta.problems.length === 0,
        stage, mrOwned,
        problems: f.meta.problems,
      }
    })
    return { blocks, chapters, fm, fences, kind: isMr ? "mr" : "generic" }
  }

  /**
   * 定位一个可执行块，返回运行上下文。
   * @param {string} md 源码
   * @param {object} target 三选一：{ line }（0 基行号，落在块体内即可）/
   *   { code, lang? }（内容定位，编辑器态用法）/ { index }（parse().blocks 的下标）
   * @param {object} [opts] { anyRole?: boolean }——true 时不做角色过滤（消费方自查）
   * @returns ctx | null（无块 / 语言不支持 / 块不可执行）
   */
  const locate = (md, target = {}, { anyRole = false } = {}) => {
    const fences = parseFences(md)
    let fence = null
    if (target.index != null) fence = fences[target.index] ?? null
    else if (target.line != null) fence = fences.find(f => target.line >= f.line && target.line < f.end) ?? null
    else if (target.code != null) {
      const idx = locateFence(fences, target.lang ?? "", target.code)
      fence = idx >= 0 ? fences[idx] : null
    }
    if (!fence) return null
    // mr 体裁：管线自营块（stage 片段/job 提交）不进块级执行——入口收敛到 runDocument
    const mrOwned = isMrDoc(md) && mrOwns(fence)
    if (!anyRole && (mrOwned || !RUNNABLE_ROLES.has(fence.meta.role) || fence.meta.problems.length)) return null
    const isFile = fence.meta.role === "file"
    const family = isFile ? FILE_FAMILY : familyOf(fence.lang)
    if (!family) return null
    return ctxOf(md, fence, family, { fences })
  }

  /**
   * 跑一块代码（或重放到它）。
   * @param {object} ctx locate() 的返回
   * @param {object} [opts] { onChunk?: ({stream,text}) => void, replay?: boolean, timeout?: number,
   *   src?: "run"|"trace"|"present", line?: number }
   *   line（0 基，相对围栏体内）——逐行执行（2026-11-17 拍板，仅会话族有意义）：把 source
   *   截成该行再 eval。常驻 REPL（jshell）靠 analyzeCompletion 暂存不完整语句，跨行累积、
   *   共享变量；一次性族（bash）无会话，宿主不应传 line。line 模式下跳过整块 expect 断言
   *   （单行是中间态，不该核对整块的期望值）。
   * @returns 契约结果；作业模式 result.kind === "job" 时 result.job = { id, stop, done }，
   *   done 兑现 { code, signal, killed, durationMs, error? }。引擎不抛执行错误——失败走契约。
   */
  const run = async (ctx, optsIn = {}) => {
    const { onChunk, replay = false, timeout, src: srcIn, line: lineIdx } = optsIn
    const detail = { family: ctx.family, line: ctx.line, surface: "api" }

    // file 块自执行：只把自己写盘，不建会话、不跑 setup、不触发整章物化。
    // 语言标记只管高亮，没有语言模块可 checkRuntime——必须在 execMod 之前分流。
    if (ctx.family === FILE_FAMILY) {
      const started = Date.now()
      events.emit("started", detail)
      try {
        const workdir = chapterWorkdir(ctx.session?.workdirKey ?? `${documentPath || "anon"}#file`)
        const target = writeFileFence({ meta: ctx.meta, code: ctx.source }, workdir, ctx.doc.dir)
        const result = { ok: true, kind: "none", stdout: "", text: `已写入 ${target}`, error: "" }
        events.emit("done", { ...detail, ok: true, duration: (Date.now() - started) / 1000 })
        recordRun(ctx, result, started, srcIn ?? "run")
        return result
      } catch (error) {
        const msg = error?.message ?? String(error)
        const failed = contractFail(msg)
        events.emit("done", { ...detail, ok: false, duration: (Date.now() - started) / 1000, error: msg })
        recordRun(ctx, failed, started, srcIn ?? "run")
        return failed
      }
    }

    const m = execMod(ctx.family, ctx.doc.fm)
    const check = m.checkRuntime(ctx)
    if (!check.ok) return contractFail(check.message)

    // 逐行执行：把 source 截成指定行（0 基）。行号越界 / 非会话族（无 session）→ 拒绝。
    let source = ctx.source
    if (lineIdx != null) {
      // 只对「有常驻 REPL 会话」的语言族有效（java/python 声明 lineable:true）。
      // shell 一次性族虽有隐式 session 对象，但模块忽略会话、不共享状态，逐行无意义。
      if (!ctx.session || m.lineable !== true) {
        return contractFail("逐行执行仅对会话族（有常驻会话、共享变量的语言）有效")
      }
      const lines = String(ctx.source ?? "").split("\n")
      const n = Number(lineIdx)
      if (!Number.isInteger(n) || n < 0 || n >= lines.length) {
        return contractFail(`逐行执行行号越界：第 ${n + 1} 行（块共 ${lines.length} 行）`)
      }
      source = lines[n]
      if (!source.trim()) return contractFail("该行为空，无可执行内容")
    }

    const forwardChunk = info => {
      events.emit("chunk", { ...detail, stream: info.stream, text: info.text })
      onChunk?.(info)
    }
    const opts = { ...m.runOpts(ctx), onChunk: forwardChunk, session: ctx.session?.key ? ctx.session : null, replay: !!replay, meta: ctx.meta, doc: ctx.doc }
    if (timeout != null) opts.timeout = timeout

    const started = Date.now()
    events.emit("started", detail)
    const src = replay ? "replay" : srcIn ?? "run"
    try {
      const result = await m.run(source, opts)
      // 断言核对（DESIGN §5.1）：只核对成功运行——执行失败时错误本身即主失败。
      // 会话内 setup / 重放中间块的核对在 session-run.js（它们不回到这里）；
      // 这里是所有单块运行的总出口，覆盖 query/shell 等非会话族。
      // 逐行执行（line 模式）跳过：单行是中间态，不该核对整块的期望值。
      if (result.ok && ctx.meta?.expect && lineIdx == null) {
        const spec = ctx.meta.expect
        const workdir = ctx.session && spec.startsWith("@") ? chapterWorkdir(ctx.session.workdirKey) : ""
        const fail = checkExpect(spec, result, workdir)
        if (fail) {
          result.ok = false
          result.error = expectError(fail)
          result.expect = fail
        }
      }
      // 作业模式：启动即返回——本次"运行"在事件契约里已经 done（作业退出是另一个生命周期，
      // 消费者 await result.job.done）
      events.emit("done", { ...detail, ok: result.kind === "job" ? true : !!result.ok, duration: (Date.now() - started) / 1000, error: result.error || undefined })
      recordRun(ctx, result, started, src)
      return result
    } catch (error) {
      const msg = error?.message ?? String(error)
      events.emit("done", { ...detail, ok: false, duration: (Date.now() - started) / 1000, error: msg })
      const failed = contractFail(msg)
      recordRun(ctx, failed, started, src)
      return failed
    }
  }

  /**
   * 执行日志记账（DESIGN §7）：每次真执行（checkRuntime 通过后的 ▶，含失败与作业
   * 启动）记一条，章作用域。src 标执行来源（run / replay / trace）。早期失败
   * （checkRuntime / preset 解析）没跑任何东西，不记账。序号回填进
   * result.session.seq 供宿主显示「▶ ran #N」。
   */
  const recordRun = (ctx, result, started, src = "run") => {
    if (!ctx.session) return
    // 放映态（老师讲台）不记账：真执行、共享会话状态，但不产生执行事实——
    // 评判链读的是学生自己 ▶ 的记录（localRuns/stepsOf/guardStep），放映不该污染它。
    if (src === "present") return
    const entry = {
      family: ctx.family, line: ctx.line, hash: fnv1a(ctx.source),
      ok: result.kind === "job" ? true : !!result.ok, ts: started, src,
    }
    const seq = journal.record(ctx.session.workdirKey, entry)
    // 一次性族（shell/powershell/query/file/job）不经 sessionRun.decorate，result.session
    // 缺席——补一个只装 seq 的壳，保证所有族的宿主都能显示「▶ ran #N」；会话族的
    // HUD 字段（ran/total/stale…）原样保留。
    result.session ??= {}
    result.session.seq = seq
    if (tracePath) {
      const ch = Number(ctx.session.workdirKey.slice(ctx.session.workdirKey.lastIndexOf("#") + 1))
      traceAppend(JSON.stringify({ ch, n: seq, ...entry }))
    }
  }

  /** ⏩ 重放到某块：从本章第一个可跑块按文档序连跑到 ctx（作业块跳过并注明）。 */
  const replay = (ctx, opts = {}) => run(ctx, { ...opts, replay: true })

  /**
   * 📦 运行整份 mr-job 文档（docs/MR-EXECUTOR.md）：织入 → validate → unit/local 后端
   * → asserts → RunReport。与 run() 平行的**文档级**入口——mr 文档的普通块级执行归各块
   * 自己的 family（bash/java 照旧走 run()），作业管线只消费 stage/file 块。
   * RunReport 原样返回（宿主直接渲染 diagnostics/asserts/job），事件流照发（started/
   * chunk/done，family="hadoop"）。
   * P1：每次运行落一条 journal/trace（src="document"，章键 -1），与章级块 ▶ 共用同一条
   * 时间线——这是**学生自己的执行事实**（「做过且做对」凭据 / 提前做守卫形态②的来源）。
   * 教师录制 trace 是另一路只读序列，只定步序、不写 journal（§11 双源分离）。
   * 失败（含 spec 门禁、内部异常）同样记一条：「跑过」是事实，与成败无关。
   * @param {string} md 讲义全文
   * @param {object} [opts] { docDir?, workdir?, compileOnly?, jdkHome?, hadoopHome?,
   *                          timeoutMs?, id?, onChunk? }——docDir 缺省引擎的 documentDir
   */
  const runDocument = async (md, opts = {}) => {
    const detail = { family: "hadoop", line: -1, surface: "api" }
    const started = Date.now()
    events.emit("started", detail)
    const forwardChunk = info => {
      events.emit("chunk", { ...detail, stream: info.stream, text: info.text })
      opts.onChunk?.(info)
    }
    let report
    try {
      report = await mrRunDoc(md, {
        docDir: opts.docDir ?? documentDir ?? (documentPath ? path.dirname(documentPath) : ""),
        timeoutMs: opts.timeoutMs, compileOnly: opts.compileOnly,
        jdkHome: opts.jdkHome, hadoopHome: opts.hadoopHome, workdir: opts.workdir, id: opts.id,
        onChunk: opts.onChunk ? forwardChunk : undefined,
      })
      attachSteps(md, report, opts)
      events.emit("done", {
        ...detail, ok: !!report.ok, duration: (Date.now() - started) / 1000,
        error: report.ok ? undefined : report.diagnostics[report.diagnostics.length - 1]?.message,
      })
      return report
    } catch (error) {
      const msg = error?.message ?? String(error)
      events.emit("done", { ...detail, ok: false, duration: (Date.now() - started) / 1000, error: msg })
      const failed = emptyReport()
      addDiagnostic(failed, { kind: "internal", message: msg })
      report = failAt(failed, "collect")     // 内部异常多为环境/文件系统（工作目录等），不是 spec 问题
      attachSteps(md, report, opts)
      return report
    } finally {
      // trace 是辅助态：sidecar 写失败不该把一次成功的作业变成异常
      try { recordDocumentRun(md, report, started) } catch { /* 留纯内存 journal */ }
    }
  }

  /**
   * 📦 文档级运行记账（P1）。整份作业不是某一块的 ▶，用章键 -1 + src="document"
   * 与章级条目区分：进同一条时间线、能被 traceOf/traceLoad 持久化，但 planTrace 标
   * skip，⏮ Replay Trace 不会误重演也不会误计 stale。hash 取整篇 md（文档改过即变）。
   */
  const recordDocumentRun = (md, report, started) => {
    const key = `${documentPath}#-1`
    const entry = {
      family: "hadoop", line: -1, hash: fnv1a(md),
      ok: !!report?.ok, ts: started, src: "document",
    }
    const seq = journal.record(key, entry)
    if (tracePath) traceAppend(JSON.stringify({ ch: -1, n: seq, ...entry }))
    return seq
  }

  /** 📜 某章的执行日志快照（DESIGN §7）：宿主渲染 ▶ 轨迹用。chapterLine 为 0 基章行号。 */
  const journalOf = chapterLine => journal.of(`${documentPath}#${chapterLine}`)

  // ── trace sidecar（DESIGN §7）：journal 的持久化镜像 ──

  const traceAppend = line => {
    // 头行自愈：CLI 是一次性进程，首次 append 时文件多半不存在——头（版本+归属）
    // 必须在，否则下次启动 parseTrace 会把它当「版本不符」拒载
    if (!fs.existsSync(tracePath) || !fs.readFileSync(tracePath, "utf8").trim()) {
      fs.writeFileSync(tracePath, JSON.stringify({ v: 1, doc: documentPath }) + "\n", "utf8")
    }
    fs.appendFileSync(tracePath, line + "\n", "utf8")
  }

  /** journal 全视图的章形态（trace 序列化/重演共用）：[{ch, entries}]。 */
  const traceChapters = chapterLine => journal.all()
    .map(({ key, entries }) => ({ ch: Number(key.slice(key.lastIndexOf("#") + 1)), entries }))
    .filter(c => chapterLine == null || c.ch === chapterLine)

  /**
   * 扁平执行记录（P1 教学层读「做过没有」的事实来源）：[{ch, ...entry}]，按 ch+n 升序。
   * ch=-1 是文档级整份作业运行（src="document"）。ch+n 是**录制序/文档序**，不是
   * 墙钟时间线——要真时间线按条目 ts 重排；学生执行事实（localRuns）供守卫形态②
   * 与通过判定查存在性，不看顺序。步骤顺序另以教师录制 trace 为准，绝不是
   * `<!--step-->` 的文档序。
   */
  const traceEntries = (chapterLine = null) => traceChapters(chapterLine)
    .flatMap(({ ch, entries }) => entries.map(e => ({ ch, ...e })))
    .sort((a, b) => a.ch - b.ch || a.n - b.n)

  // ── 双源分离（P1 第六刀，MR-EXECUTOR §11） ──────────────────────────────
  // 教师录制 trace 随发布物下发：它只回答「合法步骤序列是什么」，绝不回答
  // 「学生做过没有」。若把它 merge 进 journal，教师每条都 ok 的记录会让
  // steps[].executed 恒真、守卫形态②恒拦——整条验收链报废。
  const teacherEntry = e => ({
    ch: Number(e.ch ?? 0), n: Number(e.n ?? 0),
    family: String(e.family ?? ""), line: Number(e.line ?? -1),
    hash: String(e.hash ?? ""), ok: !!e.ok, ts: Number(e.ts ?? 0),
    src: TRACE_SRCS.has(e.src) ? e.src : "run",
  })

  /**
   * 📥 装载教师录制 trace（发布物下发）：JSONL 文本或条目数组；null/空串 = 清除。
   * **不写 journal、不落 sidecar、不参与 Replay Trace**。教师机与学生机的文档绝对
   * 路径必然不同，故不按 sidecar 头行的 doc 做归属校验（发布物归属由发布侧保证）；
   * 版本不符 / 首行坏掉仍拒。返回 {ok, count, bad?, error?}。
   */
  const setTeacherTrace = source => {
    if (source == null || source === "") { teacherSeq = []; return { ok: true, count: 0, bad: 0 } }
    let entries, bad = 0
    if (Array.isArray(source)) entries = source.filter(e => e && typeof e === "object")
    else {
      const r = parseTrace(String(source), "")     // docPath 为空 ⇒ 跳过归属校验
      if (!r.ok) return { ok: false, count: 0, bad: 0, error: r.error }
      entries = r.entries
      bad = r.bad
    }
    teacherSeq = entries.map(teacherEntry)
      .filter(e => Number.isFinite(e.line))
      .sort((a, b) => a.ch - b.ch || a.n - b.n)
    return { ok: true, count: teacherSeq.length, bad }
  }

  /** 教师序列只读副本（宿主渲染核对清单用）。 */
  const teacherTraceOf = () => teacherSeq.map(e => ({ ...e }))

  /** 学生本地执行事实：journal 里的块级 ▶（document 级是整份作业，不归属任何 step）。 */
  const localRuns = (chapterLine = null) => traceEntries(chapterLine).filter(e => e.src !== "document")

  /** 三个步骤查询共用：宿主可在单次调用里临时覆盖任一源，便于离线单测/回放。 */
  const stepSources = (opts = {}) => ({
    sequence: opts.teacherTrace ?? (teacherSeq.length ? teacherTraceOf() : traceEntries()),
    runs: opts.localRuns ?? localRuns(),
  })

  const mrDocDir = () => documentDir || (documentPath ? path.dirname(documentPath) : "")

  /**
   * 📥 TODO 回填（P1，仅 project 档）：▶ 只读学生工程、按 class=/file= 定位，把占位块
   * 内容替换为学生代码。返回 {md, fills, problems, dir}；fills[].sourceHash 与宿主
   * 传回的 previous 比对即「工程变更标 stale」。回填只服务实验报告留存，不参与判分。
   */
  const fillTodos = (md, opts = {}) => todoMod.fillTodos(md, { docDir: mrDocDir(), ...opts })

  /** 实验报告 = 讲义 + 全部 TODO 块回填后的自包含 md（仅留存，不参与判分）。 */
  const labReportOf = (md, opts = {}) => {
    const r = todoMod.buildLabReport(md, { docDir: mrDocDir(), ...opts })
    return { md: r.md, problems: r.problems }
  }

  /**
   * 步骤面板查询（P1）：不跑作业，按教师录制 trace（定序）+ 学生本地执行记录（事实）
   * 聚合步骤。宿主在每次块级 ▶ 之后调它刷新执行面板；顺序只来自教师序列，绝不是
   * `<!--step-->` 在文档里的先后。可传 assertsByStep 精确归因，也可临时覆盖
   * teacherTrace / localRuns 两个源（离线回放用）。
   */
  const stepsOf = (md, opts = {}) => {
    const { sequence, runs } = stepSources(opts)
    return stepsFromTrace(md, sequence, { ...opts, runs })
  }

  /**
   * 给 RunReport 附 steps（只报事实，不算分）。断言归因保守：JobSpec 的 asserts
   * 来自 front-matter，没有正文行号——只在全文恰好一个 step 且归组无歧义时挂上去，
   * 多 step 一律留在 report.asserts 顶层，避免按位置硬分配造成错配。载荷围栏落地后
   * 由宿主传 assertsByStep 精确归因。
   */
  const attachSteps = (md, report, opts = {}) => {
    const { steps, problems } = parseSteps(md)
    const assertOwners = !problems.length && steps.length === 1
      ? { [steps[0].id]: report.asserts ?? [] } : {}
    const { sequence, runs } = stepSources(opts)
    report.steps = stepsFromTrace(md, sequence, { assertsByStep: assertOwners, runs }).steps
    return report
  }

  /**
   * 🛡 提交第 i 步前的引擎侧检查（P1）：提前做守卫两形态 + 通过判定的事实组合。
   * 后续步骤按教师录制 trace 的序列定义；只查存在性 / 执行记录，不比对代码内容。
   * 锁序与计分归文枢 `t_step_record`，引擎不碰。宿主可传 projectFiles 免重复读目录。
   * @returns {{blocked, laterStepIds, diagnostics, suspicious, verdict, problems}}
   */
  const guardStep = (md, stepId, opts = {}) => {
    const { steps, problems } = stepsOf(md, opts)
    const parsed = parseSteps(md)
    const projectFiles = Array.isArray(opts.projectFiles)
      ? opts.projectFiles
      : (todoMod.projectFilesOf(md, { docDir: mrDocDir(), ...opts }).files ?? [])
    const { runs } = stepSources(opts)
    const { problems: aheadProblems, ...rest } = checkAhead(md, stepId, {
      steps, parsed, projectFiles, runs,
    })
    const target = steps.find(s => s.stepId === stepId)
    return {
      ...rest,
      verdict: target ? stepVerdict(target) : null,
      problems: [...problems, ...parsed.problems, ...aheadProblems],
    }
  }

  /** 序列化为 JSONL（宿主自己想存哪存哪）。chapterLine 缺省 = 全部章。 */
  const traceOf = (chapterLine = null) => serializeTrace(traceChapters(chapterLine), documentPath, chapterLine)

  /**
   * 合并 JSONL 进 journal（低阶，宿主手动管**自己的执行记录**时用）：同 ch+n 判重，
   * append-only；文档归属/版本不符拒绝（返回 ok:false + error 人话）。
   * ⚠ 教师录制 trace 不要走这里——它是只读定序源，请调 setTeacherTrace()，
   * 否则会被当成学生执行事实（executed 恒真、守卫形态②恒拦）。
   */
  const traceLoad = jsonl => {
    const { ok, error, entries } = parseTrace(jsonl, documentPath)
    if (!ok) return { ok, loaded: 0, skipped: 0, error }
    let loaded = 0, skipped = 0
    for (const e of entries) journal.merge(`${documentPath}#${e.ch}`, e) ? loaded += 1 : skipped += 1
    return { ok: true, loaded, skipped }
  }

  /**
   * ⏮ Replay Trace（DESIGN §7）：按录制序重演 journal 里的执行序列。
   * 逐条定位当前 md 的块，hash 一致照跑、变了标 stale 跳过（onMismatch:"stop"
   * 改为中止）；首次执行失败即停（失败后状态已分叉，续跑是假复现）。
   * 章边界无需显式重建——会话身份含章行号，跨章天然换会话。
   * src="document" 的文档级整份作业运行标 skip，不参与重演也不计入 total/stale。
   * @param {string} md 当前文档源码
   * @param {object} [opts] { chapterLine?, onMismatch?: "skip"|"stop", onChunk?, timeout? }
   * @returns {total, ran, stale: number[], stoppedAt: object|null}
   */
  const replayTrace = async (md, { chapterLine, onMismatch = "skip", onChunk, timeout } = {}) => {
    const seq = traceEntries(chapterLine)
    const plan = planTrace(seq, parse(md))
    const total = plan.filter(s => s.action !== "skip").length
    let ran = 0
    const stale = []
    let stoppedAt = null
    for (const step of plan) {
      if (step.action === "skip") continue        // 文档级整份作业运行不是块级 ▶
      if (step.action !== "run") {
        stale.push(step.entry.line)
        if (onMismatch === "stop") { stoppedAt = { ...step.entry, why: "stale" }; break }
        continue
      }
      const ctx = locate(md, { index: step.blockIndex })
      if (!ctx) { stale.push(step.entry.line); continue }   // 防御：语言支持变化等
      const result = await run(ctx, { onChunk, timeout, src: "trace" })
      ran += 1
      if (!result.ok && result.kind !== "job") { stoppedAt = { ...step.entry, why: "failed" }; break }
    }
    return { total, ran, stale, stoppedAt }
  }

  // tracePath 给了则启动时自动加载（损坏/归属不符静默降级为纯内存日志——
  // trace 是辅助态，不该挡文档打开；宿主要自查可拿显式 traceLoad 的返回）
  if (tracePath && fs.existsSync(tracePath)) {
    try { traceLoad(fs.readFileSync(tracePath, "utf8")) } catch { /* 留纯内存 */ }
  }
  // 发布物随文档下发的教师录制序列：只进内存 teacherSeq，不污染 journal / sidecar
  if (teacherTraceInit != null) setTeacherTrace(teacherTraceInit)

  /** ⟳ 销毁会话。参数：locate() 的 ctx，或 {family, key}，或裸 key（广播到全部语言族）。 */
  const resetSession = target => {
    const all = [...baseMods.values(), ...docMods.values()]
    if (typeof target === "string") {
      for (const m of all) m.resetSession({ key: target })
      return
    }
    const family = target.family ?? target.session?.family
    if (family) for (const m of all) if (m.family === family) m.resetSession(target.session ?? target)
  }

  /** 退出前回收：销毁全部常驻会话（宿主关文档时调用）。 */
  const dispose = () => { for (const m of [...baseMods.values(), ...docMods.values()]) m.dispose?.() }

  return { events, parse, locate, run, replay, resetSession, dispose, config, journalOf, traceOf, traceEntries, setTeacherTrace, teacherTraceOf, localRuns, stepsOf, guardStep, traceLoad, replayTrace, runDocument, fillTodos, labReportOf, tracePath }
}

module.exports = { createEngine, contractFail }
