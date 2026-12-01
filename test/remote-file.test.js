/**
 * remote-file.js 目标解析单测——不连真实 SSH，只验 meta/配置/front-matter 优先级
 * 与路径白名单。零依赖，node remote-file.test.js 直接跑。
 */
const assert = require("assert")
const { resolveRemoteTarget } = require("../lib/runners/remote-file")

let passed = 0
const failures = []
const t = (name, fn) => {
  try { fn(); passed += 1 } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

t("块标注的 user/host 优先于引擎配置", () => {
  const r = resolveRemoteTarget(
    { remote: { user: "root", host: "node0", path: "/opt/a.py" } },
    { HOST: "other", USER: "other" },
    {}
  )
  assert.equal(r.host, "node0")
  assert.equal(r.user, "root")
  assert.equal(r.port, 22)
  assert.equal(r.password, "")
})

t("块标注缺 user 时走 shell.USER 兜底", () => {
  const r = resolveRemoteTarget(
    { remote: { user: "", host: "node0", path: "/opt/a.py" } },
    { USER: "zhangsan", PORT: 2222 },
    {}
  )
  assert.equal(r.user, "zhangsan")
  assert.equal(r.port, 2222)
})

t("front-matter 的 user/password 可作为凭据源（传原始 md）", () => {
  const md = "---\nuser: zhangsan\nzhangsan: secret\n---\n"
  const r = resolveRemoteTarget(
    { remote: { user: "", host: "node0", path: "/opt/a.py" } },
    {},
    { codeExec: {}, top: {} },
    md
  )
  assert.equal(r.user, "zhangsan")
  assert.equal(r.password, "secret")
})

t("回归：fm 视图（{codeExec,top}）不能再被当成原始 md", () => {
  // 引擎传进来的是 frontMatterOf(md) = {codeExec, top}，没有 .md；
  // 旧实现读 fm.md 恒 undefined → front-matter 用户/凭据静默失效。
  const md = "---\nuser: zhangsan\n---\n"
  const fmView = { codeExec: {}, top: { user: "zhangsan" } }
  const r = resolveRemoteTarget(
    { remote: { user: "", host: "node0", path: "/opt/a.py" } },
    {},
    fmView,
    md
  )
  assert.equal(r.user, "zhangsan")
})

t("相对路径直接拒绝", () => {
  assert.throws(
    () => resolveRemoteTarget({ remote: { user: "root", host: "node0", path: "opt/a.py" } }, {}, {}),
    /绝对路径/
  )
})

t("缺用户名时报人话", () => {
  assert.throws(
    () => resolveRemoteTarget({ remote: { user: "", host: "node0", path: "/opt/a.py" } }, {}, {}),
    /缺用户名/
  )
})

t("REMOTE_ALLOW_PATHS 白名单：放行命中与子路径", () => {
  const cfg = { USER: "root", REMOTE_ALLOW_PATHS: "/opt/dw/" }
  for (const p of ["/opt/dw/a.py", "/opt/dw/sub/b.sh"]) {
    assert.doesNotThrow(() => resolveRemoteTarget({ remote: { host: "node0", path: p } }, cfg, {}))
  }
})

t("REMOTE_ALLOW_PATHS 白名单：拒绝越界", () => {
  assert.throws(
    () => resolveRemoteTarget(
      { remote: { host: "node0", path: "/etc/passwd" } },
      { USER: "root", REMOTE_ALLOW_PATHS: "/opt/dw/" },
      {}
    ),
    /白名单/
  )
})

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
for (const f of failures) console.log(`  ✗ ${f}`)
process.exit(failures.length ? 1 : 0)
