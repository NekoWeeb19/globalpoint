// Limited Boss Battle bosses (the Queens, Arch Guardian): CN brought them out only during some Multi Boss Pick-ups,
// but their boss_battle_quest rows hold one window, CN's last run, so earlier pick-ups that featured them (CN's own
// schedule, boss_battle_multi_pickup_event_schedule) left them out: the Azure Queen wasn't in the 2023-03-02 run
// (a player's report, 2026-12-21). Lists each limited boss's runs: every pick-up event that features it, in CN
// time. The row's own window counts only when it's one of those: two rows keep JP's dates for runs CN never had, the
// Arch Guardian (32) in 2022-01/02 and 36, a second Jade Queen entry (her page and exchange), on 2023-07-21, ten months
// before CN's Jade Queen and her exchange's first items (a player's report, 2026-12-30). A boss with no runs is hidden. The builder opens the run that's on (or next) at the game's date, scripts/limited_boss_runs.cjs.
//
//   node --env-file=.env scripts/gen_cn_limited_boss_runs.cjs   -> assets/cn_limited_boss_runs.json
const fs = require("fs")
const path = require("path")
const { readCnTable } = require("./cn_read.cjs")

const OUT = path.join(__dirname, "..", "assets", "cn_limited_boss_runs.json")
const DATE = /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g

;(async () => {
    const quests = await readCnTable("master/quest/boss_battle_quest.orderedmap")
    const events = await readCnTable("master/quest/boss_battle/boss_battle_multi_pickup_event.orderedmap")
    const schedule = await readCnTable("master/quest/boss_battle/boss_battle_multi_pickup_event_schedule.orderedmap")
    // limited = a boss battle quest (category 1) with an end date
    const runs = {}
    for (const [key, text] of Object.entries(quests)) {
        const [category, boss] = key.split("/"), c = text.split(",")
        if (category === "1" && /^\d{4}-/.test(c[6] ?? "") && /^\d{4}-/.test(c[5] ?? "")) runs[boss] ??= new Map()
    }
    const eventWindow = {}
    for (const [id, text] of Object.entries(events)) { const d = text.match(DATE) ?? []; if (d.length >= 2) eventWindow[id] = [d[0], d[1]] }
    for (const [key, text] of Object.entries(schedule)) {
        const boss = text.split(",")[1], w = eventWindow[key.split("/")[0]]
        if (runs[boss] && w) runs[boss].set(w[0], w[1])
    }
    const out = { _note: "Limited Boss Battle bosses' runs (CN time): the Multi Boss Pick-ups featuring them ([] = CN never ran it, hidden). Built by scripts/gen_cn_limited_boss_runs.cjs, used by scripts/limited_boss_runs.cjs.", bosses: {} }
    for (const [boss, m] of Object.entries(runs)) out.bosses[boss] = [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n")
    for (const [boss, list] of Object.entries(out.bosses)) console.log(`boss ${boss}: ${list.length} run(s), ${list.map(r => r[0].slice(0, 10)).join(", ")}`)
})().catch(e => { console.error(e); process.exit(1) })
