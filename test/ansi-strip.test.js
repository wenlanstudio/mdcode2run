"use strict"
/**
 * ANSI 剥离验收（2026-12-02）：远端交互 shell 的 `ls --color` 与带色 PS1 不得进入
 * 执行窗口；哨兵/提示符过滤必须在剥后文本上做。零依赖，`node ansi-strip.test.js`。
 */
const assert = require("assert")
const {
  LineScanner, SessionBase, stripAnsi,
  REMOTE_ECHO_RE, REMOTE_PROMPT_RE,
} = require("../lib/runners/shell-session")

let passed = 0
const failures = []
const t = (name, fn) => {
  try { fn(); passed += 1 } catch (e) { failures.push(`${name}\n    ${e.message}`) }
}

t("stripAnsi：ls --color 的 SGR 序列全剥", () => {
  const raw = "\u001b[0m\u001b[01;34m.\u001b[0m  \u001b[01;36mdefault\u001b[0m -> \u001b[01;34m/home/zhangsan/shell-demo/pkg/src\u001b[0m"
  assert.strictEqual(stripAnsi(raw), ".  default -> /home/zhangsan/shell-demo/pkg/src")
})

t("stripAnsi：OSC 标题序列剥掉，普通方括号逐字保留", () => {
  assert.strictEqual(stripAnsi("\u001b]0;node0\u0007[zhangsan@node0 ~]$ ls"), "[zhangsan@node0 ~]$ ls")
})

t("stripAnsi：无 ANSI 文本不变", () => {
  const plain = "[ -f x ] && echo $HOME\n> "
  assert.strictEqual(stripAnsi(plain), plain)
})

t("LineScanner：带色 PS1 被远端规则吞掉，目录行干净进窗口", () => {
  const seen = []
  const scanner = new LineScanner(line => {
    seen.push(line)
    return REMOTE_ECHO_RE.test(line) || REMOTE_PROMPT_RE.test(line.trim())
  })
  const pending = { out: "", chunks: [] }
  pending.onChunk = c => pending.chunks.push(c.text)
  scanner.feed("\u001b[01;32m[zhangsan@node0 ~]\u001b[00m$\n", pending)
  scanner.feed("\u001b[0m\u001b[01;34mlogs\u001b[0m\n", pending)
  assert.deepStrictEqual(seen, ["[zhangsan@node0 ~]$", "logs"])
  assert.strictEqual(pending.out, "logs\n")
  assert.deepStrictEqual(pending.chunks, ["logs\n"])
})

t("LineScanner：ANSI 序列跨 chunk 切断不残留半截控制符", () => {
  const scanner = new LineScanner(() => false)
  const pending = { out: "" }
  scanner.feed("\u001b[01;34mdaemon\u001b[", pending)
  scanner.feed("0m\n", pending)
  assert.strictEqual(pending.out, "daemon\n")
})

t("LineScanner.flush：残尾 ANSI 也剥掉", () => {
  const scanner = new LineScanner(() => false)
  const pending = { out: "" }
  scanner.feed("\u001b[31mlast-line", pending)
  scanner.flush(pending)
  assert.strictEqual(pending.out, "last-line\n")
})

t("哨兵：带 ANSI 包裹仍被 _onLine 识别（幂等）", () => {
  const base = new SessionBase()
  let ec = null
  base._pending = { id: 7, token: "abcdef0123456789", touch() {}, out: "" }
  base._finish = (_p, code) => { ec = code }
  const scanner = new LineScanner(line => base._onLine(line))
  scanner.feed("\u001b[0m__MDXDONE__ 7 abcdef0123456789 0\u001b[0m\n", base._pending)
  assert.strictEqual(ec, 0)
  assert.strictEqual(base._pending.out, "")
})

t("_finish：文件回收通道（PowerShell）的输出同样剥 ANSI", () => {
  const base = new SessionBase()
  base._where = ""
  base._maxChars = Number.POSITIVE_INFINITY
  base._collectOutput = () => "\u001b[32mOK\u001b[0m\n"
  let result = null
  base._pending = { resolve: r => { result = r }, out: "" }
  base._finish(base._pending, 0)
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.stdout, "OK\n")
})

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : ""}`)
for (const f of failures) console.log(`  ✗ ${f}`)
process.exit(failures.length ? 1 : 0)
