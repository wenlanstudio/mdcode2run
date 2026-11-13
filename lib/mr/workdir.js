"use strict"
/**
 * workdir——作业沙箱与进程底座（MR-EXECUTOR §3 workdir.js）。
 *
 * 职责边界：.mdjob 目录生命周期（整删重建、fixtures 物化）+ 一切子进程共用的
 * 运行底座（流式、超时、树杀）。管线里只有 build/backend 经它碰进程与文件。
 */
const fs = require("fs")
const path = require("path")
const { spawn, spawnSync } = require("child_process")

const WIN = process.platform === "win32"

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// Windows：目录可能被杀软扫描 / 残留 JVM 的 cwd 短暂锁住——rmSync 带退避重试；
// 实在删不掉就退而清空子项（javac/jar 拿的是显式文件清单，陈旧产物进不了链路）。
const rmRf = (p, tries = 6) => {
  if (!fs.existsSync(p)) return true
  for (let i = 0; i < tries; i++) {
    try {
      fs.rmSync(p, { recursive: true, force: true })
      return !fs.existsSync(p)
    } catch (e) {
      if (!["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"].includes(e.code)) throw e
      sleep(250)
    }
  }
  try {
    for (const c of fs.readdirSync(p)) {
      try { fs.rmSync(path.join(p, c), { recursive: true, force: true }) } catch { /* 子项也被锁就带病上阵 */ }
    }
  } catch { /* 目录句柄本身被锁 */ }
  return false
}

const killTree = pid => {
  if (WIN) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true })
  else try { process.kill(-pid, "SIGKILL") } catch { try { process.kill(pid, "SIGKILL") } catch {} }
}

const runProc = (cmd, args, { cwd, env, timeoutMs = 120000, onChunk, verbatim = false } = {}) =>
  new Promise(resolve => {
    const child = spawn(cmd, args, { cwd, env: env ?? process.env, windowsHide: true, windowsVerbatimArguments: verbatim })
    let stdout = ""
    let stderr = ""
    const sink = (stream, chunk) => {
      const text = chunk.toString()
      if (stream === "stdout") stdout += text
      else stderr += text
      onChunk?.({ stream, text })
    }
    child.stdout?.on("data", d => sink("stdout", d))
    child.stderr?.on("data", d => sink("stderr", d))
    const timer = setTimeout(() => killTree(child.pid), timeoutMs)
    child.on("error", e => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + String(e) }) })
    child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
  })

/** 建目录：已存在的目录视为成功（Windows 上杀软/资源管理器临时锁目录时
 *  mkdir 会返回 EPERM，而目录其实在——此处不该让整条管线炸掉）。 */
const ensureDir = dir => {
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch (e) {
    if (!["EPERM", "EEXIST", "EACCES"].includes(e.code)) throw e
    let stat = null
    try { stat = fs.statSync(dir) } catch { /* 真不可访问，下面抛出人话 */ }
    if (!stat || !stat.isDirectory()) {
      throw new Error(`作业工作目录不可用（${e.code}）：${dir}——目录可能被杀软/资源管理器占用，关闭占用后重试，或删除该目录`)
    }
  }
  return dir
}

/** .mdjob 沙箱：整删重建（幂等靠重建，不是覆盖）——残留产物绝不能混进新作业。 */
const prepareWorkdir = workdir => {
  rmRf(workdir)
  for (const d of ["src", "classes", "data", "conf"]) ensureDir(path.join(workdir, d))
  return workdir
}

/** fixtures 物化：JobSpec.fixtures（collect 从 file= 块收来）落进作业工作目录，尾行补 \n。 */
const materializeFiles = (fixtures, workdir) => {
  for (const f of fixtures ?? []) {
    const target = path.join(workdir, f.path)
    ensureDir(path.dirname(target))
    fs.writeFileSync(target, f.content.endsWith("\n") ? f.content : f.content + "\n", "utf8")
  }
}

module.exports = { WIN, sleep, rmRf, killTree, runProc, prepareWorkdir, materializeFiles }
