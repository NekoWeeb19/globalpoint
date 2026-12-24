// Tests scripts/story_box_summons.cjs on made-up tables: a story event's box summon lasts until its exchange closes, and
// is found from the event's own row.
//
//   node scripts/test_story_box_summons.mjs
import fs from "fs"
import { createRequire } from "module"

const require = createRequire(import.meta.url)
const R = require("./cdn_rows.cjs")
const S = require("./story_box_summons.cjs")
let failures = 0
const check = (name, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`)
    if (!ok) failures++
}
const leaf = cols => ({ kind: "leaf", text: cols.map(R.csvField).join(",") + "\n", original: "" })
const map = entries => ({ kind: "map", entries: Object.entries(entries).map(([key, node]) => ({ key, node })) })
const row = (n, set) => { const c = new Array(n).fill("(None)"); for (const [i, v] of Object.entries(set)) c[i] = v; return leaf(c) }
const [start, end, close] = ["2022-04-21 12:00:00", "2022-05-12 11:59:59", "2022-05-19 11:59:59"]
const short = "2022-05-10 11:59:59", second = "2022-04-26 12:00:00"
const event = box => row(30, { 14: box, 22: start, 23: end, 24: close })
const tables = {
    story: map({ 100200: event("2"), 100300: event("3"), 100400: event("(None)"), 100500: event("5") }),
    boxGacha: map({ 2: row(9, { 2: "30102", 6: start, 7: short }), 3: row(9, { 2: "30103", 6: start, 7: close }), 5: row(9, { 2: "30105", 6: "2020-01-01 12:00:00", 7: "2020-01-09 11:59:59" }) }),
    box: map({ 2: map({ 1: row(5, { 2: start, 3: short }), 3: row(5, { 2: second, 3: short }) }), 3: map({ 1: row(5, { 2: start, 3: close }) }) }),
    item: map({ 30102: row(9, { 3: start, 4: end }), 30103: row(9, { 3: start, 4: close }), 30105: row(9, { 3: start, 4: close }) }),
}
const text = (t, p) => R.leaves(tables[t]).find(l => l.path.join("/") === p).leaf.text
const box = S.storyBox(tables, 100200, R)
check("the box summon, its boxes and ticket are found from the event", box?.id === "2" && box.boxes.map(b => b.p).join() === "2/1,2/3" && box.ticketId === "30102" && !!box.ticket, box)
check("an event without a box summon has none", S.storyBox(tables, 100400, R) === null)
const longer = S.keepOpenUntilExchangeCloses(tables, 100200, R)
check("summon, boxes and ticket were short", longer.join() === "box summon,boxes,ticket", longer)
check("they now last until the exchange closes", [["boxGacha", "2"], ["box", "2/1"], ["box", "2/3"], ["item", "30102"]].every(([t, p]) => text(t, p).includes(close)))
check("a later box still opens on its own day", text("box", "2/3").includes(second))
check("nothing left to do the second time", S.keepOpenUntilExchangeCloses(tables, 100200, R).length === 0)
check("a box summon that lasts long enough is left alone", S.keepOpenUntilExchangeCloses(tables, 100300, R).length === 0)
check("one that isn't on the event's dates is left alone", S.keepOpenUntilExchangeCloses(tables, 100500, R).length === 0 && text("boxGacha", "5").includes("2020-01-09"))

const read = f => fs.readFileSync(new URL(f, import.meta.url), "utf8")
check("the update builder runs it", read("./gen_cn_event_schedule.cjs").includes("S.keepOpenUntilExchangeCloses("))
check("builder revision raised", Number(/const BUILDER_REVISION = (\d+)/.exec(read("./schedule_fingerprint.cjs"))?.[1]) >= 59)

console.log(failures ? `\n${failures} story box summon test(s) failed.` : "\nAll story box summon tests passed.")
process.exit(failures ? 1 : 0)
