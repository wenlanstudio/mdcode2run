"use strict"
/**
 * trace sidecar（DESIGN §7）——执行日志（journal）的持久化镜像。
 *
 * 职责三条，全部纯函数、零 I/O：
 *   serializeTrace  journal 视图 → JSONL 文本（首行头，之后每行一条）
 *   parseTrace      JSONL → 条目数组（校验版本与文档归属，坏行计数不致命）
 *   planTrace       条目 × 当前文档 parse() 结果 → 重演计划（照跑 / stale / skip）
 *
 * 文件读写归宿主/引擎门面——trace.js 不知道文件系统的存在。JSONL 理由：
 * 追加即写一行（每次 ▶ 只 append 不重写）、git diff 友好、坏了只坏一行。
 *
 * **v2（2026-11-23）**：journal 改为全文档单桶，n 全文档递增，条目不再带 `ch`。
 * src 区分执行来源：run（块级 ▶）/ replay（⏩ 重放）/ trace（⏮ 重演）/ document
 * （📦 整份 mr-job 文档运行，P1）。document 是**文档级**事实，不是某一块的 ▶：
 * 它进同一条时间线供教学层读「做过没有」，但 planTrace 标 skip——⏮ Replay Trace
 * 不应把整份作业当成一块去重演，也不该把它误计成 stale。
 *
 * 项目未上线，不保留 v1 兼容：旧格式（带 ch、n 按章重置）直接拒载，架构不向
 * 已废弃的不合理文档妥协。
 */

const { fnv1a } = require("./chapter")

const TRACE_SRCS = new Set(["run", "replay", "trace", "document"])
const TRACE_V = 2

/**
 * journal 视图 → JSONL 文本（v2）。
 * @param {Array<object>} entries 条目形如 {n, family, line, hash, ok, ts, src}
 * @param {string} docPath 源文档路径（写进头行，加载时校验归属）
 */
const serializeTrace = (entries, docPath) => {
  const lines = [JSON.stringify({ v: TRACE_V, doc: docPath })]
  const sorted = [...entries].sort((a, b) => a.n - b.n)
  for (const e of sorted) {
    lines.push(JSON.stringify({
      n: e.n, family: e.family, line: e.line, hash: e.hash,
      ok: !!e.ok, ts: e.ts ?? 0, src: e.src ?? "run",
    }))
  }
  return lines.join("\n") + "\n"
}

/**
 * JSONL → 条目数组。归属校验失败（doc 不符 / 版本不符）返回 ok:false；
 * 单行损坏只计数（bad）不致命——append-only 文件尾巴被截断是常态，能读多少读多少。
 * 只认 v2；v1（带 ch、n 按章重置）直接拒载，不保留兼容迁移。
 */
const parseTrace = (jsonl, docPath = "") => {
  const rows = String(jsonl).split("\n").filter(l => l.trim())
  if (!rows.length) return { ok: false, error: "trace 为空", entries: [], bad: 0 }
  let head
  try { head = JSON.parse(rows[0]) } catch {
    return { ok: false, error: "trace 首行不是合法 JSON（应为头）", entries: [], bad: 0 }
  }
  if (head?.v !== TRACE_V) return { ok: false, error: `trace 版本不受支持：v${head?.v}（仅支持 v${TRACE_V}）`, entries: [], bad: 0 }
  if (docPath && head.doc && head.doc !== docPath) {
    return { ok: false, error: `trace 属于文档「${head.doc}」，与当前文档「${docPath}」不符`, entries: [], bad: 0 }
  }
  const entries = []
  let bad = 0
  for (const l of rows.slice(1)) {
    try {
      const e = JSON.parse(l)
      if (typeof e.n !== "number" || typeof e.line !== "number") throw new Error("shape")
      entries.push({
        n: e.n, family: String(e.family ?? ""), line: e.line,
        hash: String(e.hash ?? ""), ok: !!e.ok, ts: e.ts ?? 0,
        src: TRACE_SRCS.has(e.src) ? e.src : "run",
      })
    } catch { bad += 1 }
  }
  entries.sort((a, b) => a.n - b.n)
  return { ok: true, entries, bad }
}

/**
 * 重演计划：条目 × 当前文档 → 逐条「run / stale / skip」。
 * 判据：按 line 定位块；块存在、可执行、且 fnv1a(当前源码) === 录制 hash 才 run，
 * 否则 stale（讲义在录制后被改过）。src=document 的文档级运行不对应任何块，标 skip。
 * 纯函数——真跑由门面按计划执行，宿主可以先拿计划渲染核对清单再放行。
 */
const planTrace = (entries, parsed) => entries.map(e => {
  if (e.src === "document") return { entry: e, blockIndex: -1, action: "skip" }
  const idx = parsed.blocks.findIndex(b => b.line === e.line)
  const block = parsed.blocks[idx]
  const fresh = !!block && block.runnable && fnv1a(parsed.fences[idx].code) === e.hash
  return { entry: e, blockIndex: idx, action: fresh ? "run" : "stale" }
})

module.exports = { serializeTrace, parseTrace, planTrace, TRACE_SRCS }
