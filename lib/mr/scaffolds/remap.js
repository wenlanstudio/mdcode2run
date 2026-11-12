"use strict"
/**
 * remap——javac 诊断回映（MR-EXECUTOR §3 scaffolds/remap.js）。
 *
 * `WordCountMapper.java:13: error: …` → 面向片段的报错行。落在生成骨架里的错如实
 * 标注“生成骨架”，不假装是片段的错；认不出的行原样保留。人话串是给 cli/结果卡
 * 渲染的；结构化诊断（file/line/studentLine）等 observe 收口（M4）再拆。
 */

/**
 * @param {object} w weaveBody 的成功结果（WovenSources：files 带 lineMap）
 * @param {string} javacText javac 的 stderr/stdout 原文
 * @returns {string[]}
 */
const remap = (w, javacText) => {
  const byName = {}
  for (const [file, entry] of Object.entries(w.files ?? {})) byName[file.toLowerCase()] = entry
  const out = []
  for (const raw of String(javacText ?? "").split(/\r?\n/)) {
    // javac 的缩进行（symbol / location / 代码行 / 脱字符）是上一条的细节，并入上一条
    if (/^[ \t]/.test(raw)) {
      if (out.length && raw.trim()) out[out.length - 1] += `｜${raw.trim()}`
      continue
    }
    const m = /([^\\/:]+\.java):(\d+):\s*(?:error|错误):\s*(.*)/.exec(raw)
    if (!m) { if (raw.trim()) out.push(raw.trim()); continue }
    const [, file, lineNo, msg] = m
    const entry = byName[file.toLowerCase()]
    const slot = entry?.lineMap?.[Number(lineNo) - 1]   // unit 驱动等生成文件无 lineMap
    if (!slot) { out.push(`${file}:${lineNo}：${msg}`); continue }
    if (slot.src === "gen") out.push(`${file}:${lineNo} → 生成骨架（weave 模板，不应发生）：${msg}`)
    else out.push(`${file}:${lineNo} → ${slot.src} 片段第 ${slot.line} 行：${msg}`)
  }
  return out
}

module.exports = { remap }
