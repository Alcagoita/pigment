// For tests: an in-memory SQLite (node:sqlite) standing in for D1.
export const d1 = db => ({
  prepare(sql) {
    const q = sql.replace(/\?(\d+)/g, '?')
    const order = [...sql.matchAll(/\?(\d+)/g)].map(m => Number(m[1]) - 1)
    return {
      bind(...args) {
        const params = order.map(i => args[i] ?? null)
        return {
          async run() { db.prepare(q).run(...params) },
          async all() { return { results: db.prepare(q).all(...params).map(r => ({ ...r })) } },
        }
      },
      async run() { db.prepare(q).run() },
      async all() { return { results: db.prepare(q).all().map(r => ({ ...r })) } },
    }
  },
})
