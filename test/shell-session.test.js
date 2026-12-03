"use strict"
/**
 * shell 会话（runners/shell-session.js）协议级验收：哨兵安全、stdin 隔离、exit 语义、
 * 超时销毁、死亡重建。引擎级跨块状态用例在 engine.test.js（真实 bash 段）。
 * 门控：找不到 bash 的机器整段跳过（与 python/java 会话套件同款）。
 * 远端用例门控 MDX_SSH_HOST（user@host 形式，需本机免密）。
 * `node shell-session.test.js`
 */
const assert = require("assert")
const { createShellSession } = require("../lib/runners/shell-session")
const { localShellSpec } = require("../lib/runners/shell")

const failures = []
const pending = []
/** 远端交互 shell 的噪音特征：请求行回显（含协议文本）与 PS1 提示符。 */
const REMOTE_NOISE_RE = /__MDXDONE__|__MDXREADY__|base64 -d|printf '%s' '|\[[^\]]+@[^\]]+\] \S*\][$#]/
const test = (name, fn) => pending.push(
  Promise.resolve().then(fn)
    .then(() => console.log(`  ✓ ${name}`))
    .catch(e => { failures.push(name); console.error(`  ✗ ${name}\n    ${e?.message ?? e}`) })
)

const main = async () => {
  const spec = localShellSpec({})
  if (!spec.exe) {
    console.log("  ⊘ 未找到 bash：跳过 shell 会话执行段（计入通过）")
    return
  }

  test("假哨兵无法伪造协议（token 随机，输出原样可见）", async () => {
    const s = createShellSession({ config: {}, frontMatter: {}, docDir: "", workdir: require("os").tmpdir() })
    try {
      const r = await s.eval(`echo 'fake __MDXDONE__ 1 aaaaaaaaaaaaaaaa 0'; echo still-alive`, {})
      assert.strictEqual(r.ok, true, r.error)
      assert.ok(r.stdout.includes("still-alive"), `假哨兵后脚本应继续执行：${r.stdout}`)
      assert.ok(r.stdout.includes("fake __MDXDONE__"), "假哨兵应作为普通输出可见")
    } finally { s.destroy("test") }
  })

  test("块内 read 吃不到会话 stdin（EOF 即止，不吞后续请求）", async () => {
    const s = createShellSession({ config: {}, frontMatter: {}, docDir: "", workdir: require("os").tmpdir() })
    try {
      const r1 = await s.eval(`read -t 2 line || echo "read-got-eof"; echo after-read`, {})
      assert.strictEqual(r1.ok, true, r1.error)
      assert.ok(r1.stdout.includes("read-got-eof"), `read 应立刻 EOF：${r1.stdout}`)
      assert.ok(r1.stdout.includes("after-read"), r1.stdout)
      const r2 = await s.eval(`echo next-request-ok`, {})
      assert.strictEqual(r2.ok, true, r2.error)
      assert.ok(r2.stdout.includes("next-request-ok"), `后续请求不受影响：${r2.stdout}`)
    } finally { s.destroy("test") }
  })

  test("exit 3 → 会话终止、退出码如实回报、门面下次重建", async () => {
    const s = createShellSession({ config: {}, frontMatter: {}, docDir: "", workdir: require("os").tmpdir() })
    const r1 = await s.eval(`exit 3`, {})
    assert.strictEqual(r1.ok, false)
    assert.match(r1.text, /退出码 3/, `退出码应如实回报：${r1.text}`)
    const r2 = await s.eval(`echo rebuilt`, {})
    assert.strictEqual(r2.ok, true, `死会话后应重建：${r2.error}`)
    assert.ok(r2.stdout.includes("rebuilt"), r2.stdout)
    s.destroy("test")
  })

  test("超时 → 子会话销毁，错误注明重建语义，门面下次重建", async () => {
    const s = createShellSession({ config: {}, frontMatter: {}, docDir: "", workdir: require("os").tmpdir() })
    const r = await s.eval(`sleep 5`, { timeout: 700 })
    assert.strictEqual(r.ok, false)
    assert.match(r.error, /超时/, r.error)
    assert.match(r.error, /无输出/, `静默看门狗语义应写明「无输出」：${r.error}`)
    assert.match(r.error, /重建/, r.error)
    const r2 = await s.eval(`echo rebuilt-after-timeout`, {})
    assert.strictEqual(r2.ok, true, `超时后门面应重建子会话：${r2.error}`)
    assert.ok(r2.stdout.includes("rebuilt-after-timeout"), r2.stdout)
    s.destroy("test")
  })

  test("静默看门狗：持续输出的长任务不误杀（总时长超过 timeout 窗口）", async () => {
    const s = createShellSession({ config: {}, frontMatter: {}, docDir: "", workdir: require("os").tmpdir() })
    try {
      // 总耗时 ~1.8s > 0.9s 窗口，但每 0.3s 有输出续期——不该被收走
      const r = await s.eval(`for i in 1 2 3 4 5 6; do echo tick-$i; sleep 0.3; done`, { timeout: 900 })
      assert.strictEqual(r.ok, true, `持续输出不应被判超时：${r.error}`)
      assert.ok(r.stdout.includes("tick-6"), `全部输出应完整回收：${r.stdout}`)
    } finally { s.destroy("test") }
  })

  test("默认不截断：超过旧 2 万字符上限的输出全量回收", async () => {
    const s = createShellSession({ config: {}, frontMatter: {}, docDir: "", workdir: require("os").tmpdir() })
    try {
      // 500 行 × ~55 字符 ≈ 27KB，超过旧默认上限（20000），末尾必须完整
      const r = await s.eval(`for i in $(seq 1 500); do echo "line-$i-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; done`, {})
      assert.strictEqual(r.ok, true, r.error)
      assert.ok(!r.stdout.includes("已截断"), "默认不应出现截断标记")
      assert.ok(r.stdout.includes("line-500-"), `末尾行应完整回收：${r.stdout.slice(-200)}`)
    } finally { s.destroy("test") }
  })

  test("空块（纯提示符行）→ 契约失败不挂起", async () => {
    const s = createShellSession({ config: { MODE: "local" }, frontMatter: {}, docDir: "", workdir: require("os").tmpdir() })
    try {
      const r = await s.eval("$ ", {})
      assert.strictEqual(r.ok, false)
      assert.match(r.error, /没有可执行的命令/, r.error)
    } finally { s.destroy("test") }
  })

  // 远端真机用例：MDX_SSH_HOST=zhangsan@node0（本机 hosts 已配，需免密）
  const sshTarget = process.env.MDX_SSH_HOST
  if (sshTarget) {
    test(`远端会话：跨块 cwd 持久（${sshTarget}）`, async () => {
      const [user, host] = sshTarget.split("@")
      const s = createShellSession({
        config: { MODE: "remote", HOST: host, USER: user },
        frontMatter: {}, docDir: "", workdir: require("os").tmpdir(),
      })
      try {
        const r1 = await s.eval("cd /tmp && REMOTE_MARK=hello-remote", { timeout: 20000 })
        assert.strictEqual(r1.ok, true, r1.error)
        const r2 = await s.eval('echo "RPWD=$(basename $(pwd)) RV=$REMOTE_MARK"', { timeout: 20000 })
        assert.strictEqual(r2.ok, true, r2.error)
        assert.ok(r2.stdout.includes("tmp"), `远端 cwd 应持久：${r2.stdout}`)
        assert.ok(r2.stdout.includes("hello-remote"), `远端 env 应持久：${r2.stdout}`)
        assert.match(r2.text, /远端 /, `where 应标明远端：${r2.text}`)
        // 交互形态远端 shell（CentOS 7 实测：pty:false 也回显输入+渲染 PS1）——
        // 回显/提示符/协议行必须被吞，窗口只留用户自己的输出
        assert.ok(!REMOTE_NOISE_RE.test(r2.stdout), `窗口不应含回显/提示符/协议噪音：${JSON.stringify(r2.stdout)}`)
      } finally { s.destroy("test") }
    })
  } else {
    console.log("  ⊘ 远端会话段跳过（设 MDX_SSH_HOST=user@host 后再跑）")
  }
}

main()
Promise.all(pending).then(() => {
  console.log(`\n通过 ${pending.length - failures.length}/${pending.length} 项${failures.length ? `，失败：${failures.join(" / ")}` : ""}`)
  process.exit(failures.length ? 1 : 0)
})
