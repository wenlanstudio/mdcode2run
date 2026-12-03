/**
 * 会话执行编排——eval 原型的块进入会话前后的全部手续（DESIGN.md §4/§8）：
 *
 *   建立        文档工作目录（跨语言共享：文件系统是会话间的总线）+ 注册表 acquire
 *               （file= 块不再在此隐式物化——它们各自是可点的自执行块，见 FENCE.md §4）
 *   引导        setup 块自动先跑；签名（内容指纹）没变就不重跑，重放必跑（幂等约定）
 *   过期链      记录已跑块的内容指纹；当前块之前有任何块改动 → 结果里报 stale
 *   文件依赖边  跨语言 stale（DESIGN §8）：每块跑时拍文档工作目录的文件快照，
 *               源码里提到某文件且该文件内容后来变了（别的语言块改写、file=
 *               重物化）→ 该块 stale。file= 在此兼作产出声明。
 *   重放        连跑到这里：从第一个可跑块按文档序跑到当前块（确定性顺序）
 *
 * 与语言无关：任何提供 eval(source, {onChunk, timeout}) → 契约结果 的会话都能接
 * （java 的常驻 JShell 是第一个实现，python 常驻解释器是下一个）。
 */
const fs = require("fs")
const path = require("path")
const os = require("os")
const { fnv1a, buildChapterPlan } = require("./chapter")
const { checkExpect, expectError } = require("./expect")
const { metaTimeoutMs } = require("./fences")

/**
 * 文档工作目录：同一文档的所有会话共享同一个目录——跨语言协作（shell put 的
 * 文件 java 读得到）就靠它。目录名用 workdirKey 的指纹，稳定且合法；建一次，反复复用
 * （不随会话销毁而删除：里面可能有用户关心的时间上昂贵的产物，如编译好的 target/）。
 * 2026-11-23：workdirKey 从「文档#章行号」改成「文档」——一篇 md 一个 notebook，
 * 变量、工作目录、重放范围全文档共享；章只剩判分线（journalKey/chapterLine）。
 */
const chapterWorkdir = key => {
  const dir = path.join(os.tmpdir(), "md-exec-chapters", fnv1a(String(key)))
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 文档工作目录的文件快照：{ 相对路径: 内容指纹 }。空目录/异常 → {}。 */
const snapshotFiles = workdir => {
  const out = {}
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      if (fs.statSync(p).isDirectory()) walk(p, rel)
      else out[rel] = fnv1a(fs.readFileSync(p, "utf8"))
    }
  }
  try { walk(workdir, "") } catch { /* 目录刚被外部清掉等——按空目录处理 */ }
  return out
}

/** 当前块的下标。当前块不是可跑块（demo / 带问题的标注）时，视作它之前最后一个可跑块。 */
const resolveBlockIndex = (plan, ctx) => {
  const at = i => ctx.fences[i]
  let idx = plan.blocks.findIndex(b => at(ctx.position) === b)
  if (idx >= 0) return idx
  for (let i = ctx.position - 1; i >= 0; i--) {
    idx = plan.blocks.indexOf(at(i))
    if (idx >= 0) return idx
  }
  return -1
}

/**
 * 在会话里跑一块代码（或重放到某块）。
 * @param {{ manager: object, ctx: object, create: (workdir: string) => object,
 *           source: string, opts?: { onChunk?: Function, timeout?: number, replay?: boolean }} args
 *   ctx 来自 ctxOf：{ key, workdirKey, journalKey, chapterLine, chapter, fences, position, langs }
 * @returns 契约结果，附 `session` 字段：
 *   { chapter, ran, total, stale, replayed }  —— 供 HUD 与过期提示展示
 */
const sessionRun = async ({ manager, ctx, create, source, opts = {} }) => {
  const plan = buildChapterPlan(ctx.fences, { langs: ctx.langs })
  const workdir = chapterWorkdir(ctx.workdirKey)
  // 不在这里物化 file= 块：每个 file 块是独立自执行动作，点自己的 ▶ 才写盘（A 方案）。
  const session = await manager.acquire(ctx.key, () => create(workdir))
  const memory = session.memory ??= { setupSignature: "", ranFacts: [] }
  const blockIndex = resolveBlockIndex(plan, ctx)
  const chapterFiles = () => snapshotFiles(workdir)
  // 块级 timeout=（秒）> 宿主/族级 opts.timeout（毫秒）——优先级只在 metaTimeoutMs 一处
  const currentBlockMs = metaTimeoutMs(ctx.fences[ctx.position]?.meta, opts.timeout)

  // 引导块：重放必跑（幂等约定让重跑无害）；平时只在内容变化后重跑
  const signature = plan.setups.map(f => fnv1a(f.code)).join(",")
  /** 跑全部引导块并核对断言，写签名/清事实；失败返回已装饰的失败结果（引擎级复用）。 */
  const runSetups = async () => {
    for (const setup of plan.setups) {
      const r = await session.eval(setup.code, { timeout: metaTimeoutMs(setup.meta, opts.timeout) })
      if (!r.ok) {
        return decorate({ ...r, error: `引导块（setup）执行失败，会话未就绪：\n${r.error}` }, memory, plan, ctx, chapterFiles, opts)
      }
      // 断言在写 setupSignature 之前核对：失败即中止会话建立，下次重试仍会重跑引导
      if (setup.meta?.expect) {
        const fail = checkExpect(setup.meta.expect, r, workdir)
        if (fail) {
          return decorate({ ...r, ok: false, error: `引导块（setup）断言未通过，会话未就绪：\n${expectError(fail)}`, expect: fail }, memory, plan, ctx, chapterFiles, opts)
        }
      }
    }
    memory.setupSignature = signature
    memory.ranFacts = []
    return null
  }
  if (opts.replay || memory.setupSignature !== signature) {
    const fail = await runSetups()
    if (fail) return fail
  }

  // 过期链：当前块之前、已跑过但后来失效了的块（内容改了 / 读的文件变了）
  const stale = countStale(plan, memory, blockIndex, chapterFiles())

  let result = null
  if (opts.replay) {
    if (blockIndex < 0) return decorate({ ok: false, kind: "none", stdout: "", text: "", error: "本文档没有可重放的可执行块" }, memory, plan, ctx, chapterFiles, opts)
    memory.ranFacts = []
    let skippedJobs = 0
    for (let i = 0; i <= blockIndex; i++) {
      if (plan.blocks[i].meta?.job) { skippedJobs += 1; continue }   // 作业不由重放代启：重放必须幂等安全
      // 只有最后一块的输出进终端/卡片：重放的意义是"恢复状态"，中间块的流只会淹没观众
      result = await session.eval(plan.blocks[i].code, { timeout: metaTimeoutMs(plan.blocks[i].meta, opts.timeout), onChunk: i === blockIndex ? opts.onChunk : undefined })
      if (result.ok && plan.blocks[i].meta?.expect) {
        const fail = checkExpect(plan.blocks[i].meta.expect, result, workdir)
        if (fail) result = { ...result, ok: false, error: expectError(fail), expect: fail }
      }
      memory.ranFacts[i] = { hash: plan.hashes[i], files: chapterFiles() }
      if (!result.ok) {
        return decorate({ ...result, error: `重放在第 ${i + 1} 块失败：\n${result.error}` }, memory, plan, ctx, chapterFiles, opts)
      }
    }
    if (!result) {
      result = { ok: true, kind: "none", stdout: "", text: "（重放区间内只有作业块——作业不由重放代启，需要时手动 ▶）", error: "" }
    } else if (skippedJobs) {
      result.text = [result.text, `（重放跳过 ${skippedJobs} 个作业块——作业不由重放代启，需要时手动 ▶）`].filter(Boolean).join("\n")
    }
  } else {
    const filesBefore = chapterFiles()   // 块跑时所见的文件状态（输入快照）
    result = await session.eval(source, { timeout: currentBlockMs, onChunk: opts.onChunk })
    // java 引擎被用户代码 System.exit 杀死后 harness 自动重建（restate 标记，状态清零）：
    // 引导签名作废，下一块必重跑引导；当前块若也因此失败（片段依赖引导块定义的类/变量），
    // 重跑引导后把当前块在完整状态下再跑一次——一次点击完成自愈。首次成功不重跑：
    // 自含块（类定义+调用同块，如 MiniYarnTask）在全新引擎上已跑过，重跑=副作用双执行。
    // mysql 断连也走这条路（连接级死亡报 restate）：服务端状态随旧连接丢失，重跑引导块恢复。
    if (result.restate) {
      memory.setupSignature = ""
      memory.ranFacts = []
      if (!result.ok && plan.setups.length) {
        const fail = await runSetups()
        if (fail) return fail
        const note = result.restateNote   // 会话可指定自愈文案（mysql 断连 ≠ 用户代码终止）
        result = await session.eval(source, { timeout: currentBlockMs, onChunk: opts.onChunk })
        result.text = [result.text, note ?? "（执行引擎曾被用户代码终止——已自动重建并重跑引导块）"].filter(Boolean).join("\n")
      }
    }
    if (blockIndex >= 0) memory.ranFacts[blockIndex] = { hash: plan.hashes[blockIndex], files: result.restate ? chapterFiles() : filesBefore }
  }
  return decorate(result, memory, plan, ctx, chapterFiles, opts)
}

/**
 * stale 计数（DESIGN §8 两类依赖边）：
 *   顺序边（同语言保守）：块内容指纹和跑过时不一致 → stale。
 *   文件边（跨语言精确）：源码提到某文件，且该文件自跑过之后变了
 *   （别的块改写 / file= 重物化 / 跑时还不存在现在有了）→ stale。
 * 提到 = 源码文本包含相对文件名——字面引用零漏报；没引用文件却撞上同名的
 * 情形是保守多报，宁多勿漏（stale 只提示不自动跑，多报无害）。
 */
const countStale = (plan, memory, upto, currentFiles) => {
  let n = 0
  for (let i = 0; i < upto; i++) {
    const fact = memory.ranFacts?.[i]
    if (!fact) continue
    if (fact.hash !== plan.hashes[i]) { n += 1; continue }
    for (const [name, now] of Object.entries(currentFiles)) {
      if (fact.files[name] !== now && plan.blocks[i].code.includes(name)) { n += 1; break }
    }
  }
  return n
}

const decorate = (result, memory, plan, ctx, chapterFiles, opts) => Object.assign(result, {
  session: {
    chapter: ctx.chapter,
    ran: memory.ranFacts.filter(Boolean).length,
    total: plan.blocks.length,
    stale: countStale(plan, memory, plan.blocks.length, chapterFiles()),
    replayed: !!opts.replay,
  },
})

module.exports = { sessionRun, chapterWorkdir }
