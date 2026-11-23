"use strict"
/**
 * 执行日志（DESIGN §7）——runtime 录制的 ▶ 序列，不声明、不进 md。
 *
 * 作用域是**整份文档**：一篇 md 一条时间线，n = 1,2,3… 全文档递增（跨章连续）。
 * 这与会话的「文档 = 一个 notebook」语义对齐：会话状态全文档共享，执行记录也全文档
 * 共享。章不再是日志的分片边界——它只留在 parse() 的章清单里供 UI 跟随，不进 journal。
 *
 * 重跑同一块 = 新条目新序号（append，不覆盖）——「再次运行 print(a)」看到的变化
 * 靠序号对齐：#2 print(a) → 1、#4 print(a) → 2。宿主拿 journal.of() 渲染轨迹，
 * 拿 result.session.seq 显示「▶ ran #N」。
 *
 * trace sidecar（DESIGN §7，trace.js）是 journal 的持久化镜像：all()/merge()
 * 供引擎序列化落盘与加载合并（同 n 判重），文件 I/O 在引擎门面，不在本层。
 */

/** @returns {{ record: Function, of: Function, drop: Function, all: Function, merge: Function }} */
const createJournal = () => {
  const list = []   // 全文档条目（append-only），n = index + 1

  return {
    /** 记一条 ▶，返回全文档序号 n（自 1 递增）。entry: {family,line,hash,ok,ts,src}。 */
    record(entry) {
      const n = list.length + 1
      list.push({ n, ...entry })
      return n
    },

    /** 全文档日志快照（深拷贝副本，改快照不伤内部）。 */
    of() {
      return list.map(e => ({ ...e }))
    },

    /** 全部条目视图（trace 序列化用）：entries[]，按 n 升序。 */
    all() {
      return list.map(e => ({ ...e }))
    },

    /** 合并一条（trace 加载用）：同 n 已存在则跳过；返回是否并入。 */
    merge(entry) {
      if (list.some(e => e.n === entry.n)) return false
      list.push({ ...entry })
      list.sort((a, b) => a.n - b.n)
      return true
    },

    drop() {
      list.length = 0
    },
  }
}

module.exports = { createJournal }
