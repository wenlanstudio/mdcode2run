"use strict"
/**
 * PowerShell 族的验收：语言标记、提示符剥离、真实执行（中文编码 / 退出码 / 超时 /
 * 空块 / job 拒绝）。
 * 执行段门控：找不到 PowerShell 的机器（精简 Linux CI）打印跳过并计入通过。
 * `node powershell.test.js`
 */
const assert = require("assert")
const os = require("os")
const path = require("path")
const { createEngine } = require("..")
const { preparePScript, findPowerShell } = require("../lib/runners/powershell")
const { resolveFamily } = require("../lib/preset")

const DOC_DIR = os.tmpdir()
const DOC_PATH = path.join(DOC_DIR, "mdcode2run-powershell-test.md")

const failures = []
const pending = []
const test = (name, fn) => Promise.resolve()
  .then(fn)
  .then(() => console.log(`  ✓ ${name}`))
  .catch(e => { failures.push(name); console.error(`  ✗ ${name}\n    ${e?.message ?? e}`) })
const t = (name, fn) => pending.push(test(name, fn))

/** 用首块（index 0）跑一次，返回结果契约；引擎用完即回收。 */
const runBlock = async (md, engineOpts = {}, runOpts = {}) => {
  const engine = createEngine({ documentPath: DOC_PATH, documentDir: DOC_DIR, ...engineOpts })
  try {
    const ctx = engine.locate(md, { index: 0 })
    assert.ok(ctx, "块应可定位（supported + runnable）")
    return await engine.run(ctx, runOpts)
  } finally {
    engine.dispose()
  }
}

// ── 纯函数：解析与提示符 ──────────────────────────────────────────────

t("语言标记：powershell / pwsh / ps1 都进 powershell 族", () => {
  const engine = createEngine({})
  const md = [
    "```powershell", "Write-Output hi", "```", "",
    "```pwsh", "Write-Output hi", "```", "",
    "```ps1", "Write-Output hi", "```", "",
  ].join("\n")
  const blocks = engine.parse(md).blocks
  assert.deepEqual(blocks.map(b => b.family), ["powershell", "powershell", "powershell"])
  assert.ok(blocks.every(b => b.supported && b.runnable))
  engine.dispose()
})

t("不挤占其他族：bash 仍是 shell，java 仍是 java", () => {
  const engine = createEngine({})
  const blocks = engine.parse("```bash\necho hi\n```\n\n```java\nSystem.out.println(1);\n```").blocks
  assert.deepEqual(blocks.map(b => b.family), ["shell", "java"])
  engine.dispose()
})

t("preset 文档里 powershell 不报未知族（tech schema 已声明）", () => {
  const { config, problems } = resolveFamily({ family: "powershell" })
  assert.deepEqual(problems, [])
  assert.ok(config && typeof config === "object")
})

t("提示符剥离：PS 路径 / POSIX 路径 / 裸 PS>", () => {
  assert.equal(preparePScript("PS C:\\Users\\me> Write-Output hi"), "Write-Output hi")
  assert.equal(preparePScript("PS /home/me> Get-Date"), "Get-Date")
  assert.equal(preparePScript("PS> Write-Output hi"), "Write-Output hi")
})

t("提示符剥离不误伤 PS 词头与变量", () => {
  const src = "[PSCustomObject]@{a=1}\n$PSVersionTable.PSVersion\nPSModulePath"
  assert.equal(preparePScript(src), src)
})

t("stripPrompts=false 原样保留（块里是数据不是实录时）", () => {
  const src = "PS C:\\x> Write-Output hi"
  assert.equal(preparePScript(src, { stripPrompts: false }), src)
})

t("空块 → null（执行段给明确报错，不静默）", () => {
  assert.equal(preparePScript("  \n\t\n"), null)
  assert.equal(preparePScript("PS C:\\x>"), null)
})

// ── 执行段（门控：没有 PowerShell 的机器跳过） ────────────────────────

const exe = findPowerShell()
if (!exe) {
  console.log("  ⊘ 未找到 PowerShell：跳过执行段（计入通过；可用 powershell.EXE 指定）")
} else {
  t("真实执行：中文输出不经过 GBK 乱码（编码前缀）", async () => {
    const r = await runBlock("```powershell\nWrite-Output '中文测试'\n```")
    assert.equal(r.ok, true, r.error)
    assert.match(r.stdout, /中文测试/)
  })

  t("会话实录：PS C:\\...> 提示符剥掉后照跑", async () => {
    const r = await runBlock("```powershell\nPS C:\\Users\\me> Write-Output 'ok'\nPS C:\\Users\\me>\n```")
    assert.equal(r.ok, true, r.error)
    assert.match(r.stdout, /ok/)
  })

  t("报错 → ok:false，PowerShell 原话进 error", async () => {
    const r = await runBlock("```powershell\nWrite-Error 'boom'\n```")
    assert.equal(r.ok, false)
    assert.match(r.error, /boom/)
  })

  t("exit 3 的退出码如实回报", async () => {
    const r = await runBlock("```powershell\nexit 3\n```")
    assert.equal(r.ok, false)
    assert.match(r.text, /退出码 3/)
  })

  t("超时 → 终止并注明（Windows 走整棵树杀）", async () => {
    const r = await runBlock("```powershell\nStart-Sleep -Seconds 5\n```", {}, { timeout: 800 })
    assert.equal(r.ok, false)
    assert.match(`${r.text}${r.error}`, /超时/)
  })

  t("job 标注 → 诚实拒绝（异步作业原型归 bash）", async () => {
    const r = await runBlock("```powershell job\nWrite-Output hi\n```")
    assert.equal(r.ok, false)
    assert.match(r.error, /bash/)
  })

  t("执行后 result.session.seq 回填（▶ ran #N 全族可见，2026-11-21）", async () => {
    const engine = createEngine({ documentPath: DOC_PATH, documentDir: DOC_DIR })
    try {
      const md = "```powershell\nWrite-Output 'seq-one'\n```"
      const r1 = await engine.run(engine.locate(md, { index: 0 }))
      assert.equal(r1.ok, true, r1.error)
      assert.strictEqual(r1.session?.seq, 1, "powershell 一次性族也该带章内序号")
      const r2 = await engine.run(engine.locate(md, { index: 0 }))
      assert.strictEqual(r2.session?.seq, 2, "同章重跑序号自增")
    } finally {
      engine.dispose()
    }
  })

  t("powershell.EXE 显式指定优先（配置层）", () => {
    assert.equal(findPowerShell({ EXE: "C:/custom/pwsh.exe" }), "C:/custom/pwsh.exe")
  })
}

Promise.all(pending).then(() => {
  console.log(`\n通过 ${pending.length - failures.length}/${pending.length} 项${failures.length ? `，失败：${failures.join(" / ")}` : ""}`)
  process.exit(failures.length ? 1 : 0)
})
