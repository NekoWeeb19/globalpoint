// Tests scripts/boss_coin_gates.cjs: Boss Coin Exchange items open when a quest dropping their coin does, on made-up
// tables (the drops come from the real assets: Ancient Golem's quests 1006001-1006004 and their reward groups).
//
//   node scripts/test_boss_coin_gates.mjs
import fs from "fs"
import { createRequire } from "module"

const require = createRequire(import.meta.url)
const R = require("./cdn_rows.cjs")
const G = require("./boss_coin_gates.cjs")
let failures = 0
const check = (name, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`)
    if (!ok) failures++
}
const tree = rows => ({ kind: "map", entries: Object.entries(rows).map(([key, cols]) => ({ key, node: { kind: "leaf", text: cols.map(R.csvField).join(",") + "\n", original: "" } })) })
// flat keys only in this test ("1/6/1" as one key is enough for the gate, which splits it)
const row = (n, set) => { const c = new Array(n).fill("(None)"); for (const [i, v] of Object.entries(set)) c[i] = v; return c }
const quest = (id, start) => row(10, { 0: id, 5: start })
const item = (cost, from, until = "(None)", reward = ["0", "10002"]) => row(40, { 0: "6", 17: cost, 25: from, 26: until, 32: reward[0], 33: reward[1] })

// Ancient Golem: its two base difficulties open from the start, Advanced+ and Expert (the purple coin 40052) on CN's 2021-12-02
const quests = tree({ "1/6/1": quest("1006001", "2000-01-01 00:00:00"), "1/6/2": quest("1006002", "2000-01-01 00:00:00"), "1/6/3": quest("1006003", "2021-12-02 12:00:00"), "1/6/4": quest("1006004", "2021-12-02 12:00:00") })
const shop = tree({
    silver: item("40050", "2015-03-01 15:00:00"),
    purple: item("40052", "2015-03-01 15:00:00"),
    shards: item("49002", "2015-03-01 15:00:00", "(None)", ["0", "40052"]), // purple shards -> a purple coin
    gone: item("40052", "2020-06-23 12:00:00", "2020-06-30 11:59:59"), // a sale that ended before the coin came
    later: item("40052", "2023-01-01 12:00:00"),
})
const categories = tree({ "6": row(8, { 5: "6" }) })
const moved = G.gateBossShop(quests, shop, categories, R)
const from = key => R.splitCsv(shop.entries.find(e => e.key === key).node.text.replace(/\n$/, ""))[25]
check("a silver-coin item stays (the base difficulties drop silver)", from("silver") === "2015-03-01 15:00:00")
check("a purple-coin item waits for Advanced+/Expert", from("purple") === "2021-12-02 12:00:00", from("purple"))
check("so does the shard trade that gives the purple coin", from("shards") === "2021-12-02 12:00:00", from("shards"))
check("a sale that ended before then is left alone", from("gone") === "2020-06-23 12:00:00")
check("an item opening later anyway is left alone", from("later") === "2023-01-01 12:00:00")
check("2 moved in all", moved.length === 2, moved)

const builder = fs.readFileSync(new URL("./gen_cn_event_schedule.cjs", import.meta.url), "utf8")
check("the update builder runs it", builder.includes('require("./boss_coin_gates.cjs").gateBossShop('))
check("builder revision raised", Number(/const BUILDER_REVISION = (\d+)/.exec(fs.readFileSync(new URL("./schedule_fingerprint.cjs", import.meta.url), "utf8"))?.[1]) >= 56)

console.log(failures ? `\n${failures} boss coin gate test(s) failed.` : "\nAll boss coin gate tests passed.")
process.exit(failures ? 1 : 0)
