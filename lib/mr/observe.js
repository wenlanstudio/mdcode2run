"use strict"
/**
 * observe——运行观测（MR-EXECUTOR §3/§6）：把后端的原始产出收拢成 RunReport.job。
 *
 * counters 解析本地 hadoop 提交的 stdout「Counters:」段（组头行无 =，条目形如
 * NAME=123，组内名可含冒号）；存两级键：`组/名` 与裸 `名`（裸名先到先得，断言
 * 用 spec 的 counter.name 直接命中）。解析不出 → {}（只报事实，不造数据）。
 */

/** 产物清单：outDir 下全部文件，path 相对 outDir（正斜杠）。 */
const listOutputFiles = outDir => {
  const fs = require("fs")
  const path = require("path")
  const out = []
  let bytes = 0
  const walk = dir => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name)
      if (fs.statSync(p).isDirectory()) walk(p)
      else { const size = fs.statSync(p).size; out.push({ path: path.relative(outDir, p).split(path.sep).join("/"), bytes: size }); bytes += size }
    }
  }
  try { walk(outDir) } catch { /* 目录不存在（作业失败）→ 空清单 */ }
  return { files: out, bytes }
}

const parseCounters = stdout => {
  const counters = {}
  let inCounters = false
  let group = ""
  for (const raw of String(stdout ?? "").split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (!inCounters) {
      if (/Counters/.test(line)) inCounters = true   // 真实格式「Counters: 18」带总数，锚不得钉死行尾
      continue
    }
    const m = /^(.+?)=(-?\d+)$/.exec(line)
    if (m) {
      const name = m[1].trim()
      const v = Number(m[2])
      const full = group ? `${group}/${name}` : name
      counters[full] = v
      if (!(name in counters)) counters[name] = v      // 裸名别名：断言按 spec 名直查
      // hadoop 人类输出是展示名（Map input records），spec 断言用枚举名（MAP_INPUT_RECORDS）
      const enumish = name.replace(/\s+/g, "_").toUpperCase()
      if (!(enumish in counters)) counters[enumish] = v
      if (group && !(`${group}/${enumish}` in counters)) counters[`${group}/${enumish}`] = v
    } else {
      group = line
    }
  }
  return counters
}

module.exports = { listOutputFiles, parseCounters }
