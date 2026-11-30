/**
 * 本机 shell 调用规格的验收——零外部进程，只测参数形状。
 * 不启动 wsl.exe / bash.exe：WSL 与 Git Bash 的 argv 形状不同，跑错解释器会把
 * 参数当成路径，所以「谁配什么参数」必须纯函数可验（沙盒里也跑得了）。
 */
const assert = require("assert")
const { localShellSpec, findGitBash, findWsl } = require("../lib/runners/shell")

let passed = 0
const failures = []
const t = (name, fn) => {
  try { fn(); passed += 1 } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

t("auto：Git Bash 在时走 bash -c，不碰 WSL", () => {
  const spec = localShellSpec({ RUNTIME: "auto", LOCAL_SHELL: "C:/fake/Git/bin/bash.exe", WSL_EXE: "C:/fake/wsl.exe" })
  assert.equal(spec.kind, "git-bash")
  assert.equal(spec.exe, "C:/fake/Git/bin/bash.exe")
  assert.deepEqual(spec.argv("echo hi"), ["-c", "echo hi"])
})

t("RUNTIME=git-bash：强制 Git Bash", () => {
  const spec = localShellSpec({ RUNTIME: "git-bash", LOCAL_SHELL: "C:/fake/bash.exe", WSL_EXE: "C:/fake/wsl.exe" })
  assert.equal(spec.kind, "git-bash")
  assert.deepEqual(spec.argv("pwd"), ["-c", "pwd"])
})

/** 临时屏蔽 Git Bash 探测（用完还原），模拟「没装 Git Bash」的机器。 */
const withoutGitBash = fn => {
  const fs = require("fs")
  const original = fs.existsSync
  fs.existsSync = p => (/Git.*bash\.exe/i.test(String(p)) ? false : original(p))
  try { return fn() } finally { fs.existsSync = original }
}

t("RUNTIME=git-bash 找不到 → error，不偷偷回退 WSL", () => {
  const spec = withoutGitBash(() => localShellSpec({ RUNTIME: "git-bash", WSL_EXE: "C:/fake/wsl.exe" }))
  assert.ok(spec.error && /Git Bash/.test(spec.error))
})

t("RUNTIME=wsl：wsl.exe -- bash -c，忽略 Git Bash", () => {
  const spec = localShellSpec({ RUNTIME: "wsl", WSL_EXE: "C:/fake/wsl.exe", LOCAL_SHELL: "C:/fake/Git/bin/bash.exe" })
  assert.equal(spec.kind, "wsl")
  assert.equal(spec.exe, "C:/fake/wsl.exe")
  assert.deepEqual(spec.argv("echo hi"), ["--", "bash", "-c", "echo hi"])
})

t("WSL_DISTRO：-d 在 -- 之前，script 作为单个参数", () => {
  const spec = localShellSpec({ RUNTIME: "wsl", WSL_EXE: "wsl.exe", WSL_DISTRO: "Ubuntu-22.04" })
  assert.deepEqual(spec.argv("a b\nc"), ["-d", "Ubuntu-22.04", "--", "bash", "-c", "a b\nc"])
  assert.match(spec.label, /Ubuntu-22\.04/)
})

t("RUNTIME=wsl 无 WSL_EXE 无 LOCAL_SHELL：回退 System32 或报错", () => {
  const spec = localShellSpec({ RUNTIME: "wsl" })
  assert.ok(spec.exe || spec.error)
  if (spec.exe) assert.equal(spec.kind, "wsl")
})

t("auto 且 Git Bash 缺失：回退 WSL", () => {
  const spec = withoutGitBash(() => localShellSpec({ RUNTIME: "auto", WSL_EXE: "C:/fake/wsl.exe" }))
  assert.equal(spec.kind, "wsl")
  assert.equal(spec.exe, "C:/fake/wsl.exe")
})

t("LOCAL_SHELL 在 wsl 模式可作 wsl.exe 路径（兼容旧旋钮）", () => {
  const spec = localShellSpec({ RUNTIME: "wsl", LOCAL_SHELL: "D:/tools/wsl.exe" })
  assert.equal(spec.exe, "D:/tools/wsl.exe")
  assert.deepEqual(spec.argv("true"), ["--", "bash", "-c", "true"])
})

t("findLocalShell 兼容包装：两种模式都给出可执行路径", () => {
  const { findLocalShell } = require("../lib/runners/shell")
  assert.equal(findLocalShell({ RUNTIME: "wsl", WSL_EXE: "wsl.exe" }), "wsl.exe")
  assert.equal(findLocalShell({ RUNTIME: "git-bash", LOCAL_SHELL: "bash.exe" }), "bash.exe")
})

t("探测函数只查存在、不启动", () => {
  assert.equal(typeof findGitBash, "function")
  assert.equal(typeof findWsl, "function")
  assert.ok(findGitBash({ LOCAL_SHELL: "C:/nope.exe" }) === "C:/nope.exe")
  assert.ok(findWsl({ WSL_EXE: "C:/nope-wsl.exe" }) === "C:/nope-wsl.exe")
})

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
for (const f of failures) console.log(`  ✗ ${f}`)
process.exit(failures.length ? 1 : 0)
