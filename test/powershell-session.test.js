"use strict"
/**
 * PowerShell 会话（runners/powershell-session.js）协议级验收：dot-source 状态持久、
 * 宿主回显隔离、退出码如实回报（含 $? 恒真陷阱的修正）、exit 语义。
 * 门控：找不到 PowerShell 的机器整段跳过。`node powershell-session.test.js`
 */
const assert = require("assert")
const os = require("os")
const path = require("path")
const fs = require("fs")
const { createPowerShellSession } = require("../lib/runners/powershell-session")
const { findPowerShell } = require("../lib/runners/powershell")

const failures = []
const pending = []
const test = (name, fn) => pending.push(
  Promise.resolve().then(fn)
    .then(() => console.log(`  ✓ ${name}`))
    .catch(e => { failures.push(name); console.error(`  ✗ ${name}\n    ${e?.message ?? e}`) })
)

const main = async () => {
  if (!findPowerShell({})) {
    console.log("  ⊘ 未找到 PowerShell：跳过会话执行段（计入通过）")
    return
  }
  const workdir = () => fs.mkdtempSync(path.join(os.tmpdir(), "mdx-pss-"))

  test("dot-source 状态持久：变量与 Set-Location 跨块存活", async () => {
    const s = createPowerShellSession({ config: {}, cwd: "", workdir: workdir() })
    try {
      const r1 = await s.eval(`$gv = 42; Set-Location "C:/"`, {})
      assert.strictEqual(r1.ok, true, r1.error)
      const r2 = await s.eval(`Write-Output "PWD=$(Get-Location) GV=$gv"`, {})
      assert.strictEqual(r2.ok, true, r2.error)
      assert.ok(r2.stdout.includes("GV=42"), `变量应持久：${r2.stdout}`)
      assert.ok(/C:\\?/.test(r2.stdout), `cwd 应持久：${r2.stdout}`)
    } finally { s.destroy("test") }
  })

  test("宿主回显不进窗口（PS …> 提示符/回显行被吞）", async () => {
    const s = createPowerShellSession({ config: {}, cwd: "", workdir: workdir() })
    try {
      const r = await s.eval(`Write-Output plain-out`, {})
      assert.strictEqual(r.ok, true, r.error)
      assert.ok(r.stdout.includes("plain-out"), r.stdout)
      assert.ok(!/PS [^>]*>/.test(r.stdout), `宿主回显不应进窗口：${JSON.stringify(r.stdout)}`)
    } finally { s.destroy("test") }
  })

  test("退出码：cmdlet 失败 ok:false；原生退出码如实；失败后可恢复", async () => {
    const s = createPowerShellSession({ config: {}, cwd: "", workdir: workdir() })
    try {
      const r1 = await s.eval(`Get-Item no-such-item-xyz`, {})
      assert.strictEqual(r1.ok, false, "cmdlet 失败应 ok:false")
      const r2 = await s.eval(`cmd /c exit 7`, {})
      assert.strictEqual(r2.ok, false)
      assert.match(r2.text, /退出码 7/, `原生退出码应如实：${r2.text}`)
      const r3 = await s.eval(`Write-Output recovered`, {})
      assert.strictEqual(r3.ok, true, `失败后应恢复：${r3.error}`)
      assert.ok(r3.stdout.includes("recovered"), r3.stdout)
    } finally { s.destroy("test") }
  })

  test("假哨兵无法伪造协议；exit 3 终止会话且退出码如实", async () => {
    const s = createPowerShellSession({ config: {}, cwd: "", workdir: workdir() })
    const rf = await s.eval(`Write-Output 'fake __MDXDONE__ 9 cccccccccccccccc 0'; Write-Output still-alive`, {})
    assert.strictEqual(rf.ok, true, rf.error)
    assert.ok(rf.stdout.includes("still-alive"), `假哨兵后应继续：${rf.stdout}`)
    const r1 = await s.eval(`exit 3`, {})
    assert.strictEqual(r1.ok, false)
    assert.match(r1.text, /退出码 3/, `退出码应如实回报：${r1.text}`)
    const r2 = await s.eval(`Write-Output rebuilt`, {})
    assert.strictEqual(r2.ok, true, `死会话后应重建：${r2.error}`)
    assert.ok(r2.stdout.includes("rebuilt"), r2.stdout)
    s.destroy("test")
  })

  test("中文脚本体经 BOM 不乱码（5.1 按 ANSI 读无 BOM 文件）", async () => {
    const s = createPowerShellSession({ config: {}, cwd: "", workdir: workdir() })
    try {
      const r = await s.eval(`$n = "中文测试".Length; Write-Output "LEN=$n"`, {})
      assert.strictEqual(r.ok, true, r.error)
      assert.ok(r.stdout.includes("LEN=4"), `脚本体 CJK 应正确解析：${r.stdout}`)
    } finally { s.destroy("test") }
  })
}

main()
Promise.all(pending).then(() => {
  console.log(`\n通过 ${pending.length - failures.length}/${pending.length} 项${failures.length ? `，失败：${failures.join(" / ")}` : ""}`)
  process.exit(failures.length ? 1 : 0)
})
