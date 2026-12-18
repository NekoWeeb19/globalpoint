// Boss Coin Exchange items open when their coin can be earned (scripts/gen_cn_event_schedule.cjs runs this on the
// tables it ships, after CN's calendar).
//
// Each Boss Battle boss drops its own coins (silver, gold, purple) from its difficulties, and its exchange sells items
// for them. CN added the harder difficulties (Advanced+ and Expert, which drop the purple coin) to most bosses in
// 2021-23 (scripts/import_cn_calendar.cjs dates them from CN's announcements), but the exchange items for that coin kept
// their older dates, so the exchange offered e.g. Ancient Golem's purple-coin armaments a month before any quest
// dropped the coin. Here an item paid for with one of the boss's coins, or one that gives that coin (the coin-shard
// trade), opens when the first quest dropping that coin opens; an item that would close before then is left alone.
//
// Which quest drops which coin: the quest's score reward group (assets/boss_battle_quest.json, assets/score_reward.json).
const fs = require("fs")
const path = require("path")

// boss_battle_quest ("1/<boss>/<difficulty>"): 0 quest id, 5 start, 6 end
// boss_coin_shop: 0 category, 17 cost item, 25 from, 26 until, 32 reward type (0 item), 33 reward id
// boss_coin_shop_category: 5 boss
const Q_ID = 0, Q_START = 5, Q_END = 6, S_CATEGORY = 0, S_COST = 17, S_FROM = 25, S_UNTIL = 26, S_REWARD_TYPE = 32, S_REWARD = 33, C_BOSS = 5
const DATE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/
// rows dated before 2013 with an end are hidden (never shown); 2000-01-01 with no end means "open from the start"
const HIDDEN_BEFORE = "2013-01-01 00:00:00"

const readJson = file => JSON.parse(fs.readFileSync(path.join(__dirname, "..", "assets", file), "utf8"))

/** Coin id -> when the first quest dropping it opens (China time text), for each boss: Map(boss -> Map(coin -> date)). */
function coinOpenings(questRows, coinsOf) {
    const quests = readJson("boss_battle_quest.json"), rewards = readJson("score_reward.json")
    const out = new Map()
    for (const [key, c] of questRows) {
        const [, boss] = key.split("/")
        const start = c[Q_START], end = c[Q_END]
        if (!DATE.test(start ?? "")) continue
        if (DATE.test(end ?? "") && end < HIDDEN_BEFORE) continue // hidden
        const group = quests[c[Q_ID]]?.scoreRewardGroup
        const drops = new Set((rewards[group] ?? []).filter(r => r.type === 0 && r.reward_type === 0).map(r => String(r.id)))
        const coins = coinsOf.get(boss) ?? new Set()
        const byCoin = out.get(boss) ?? out.set(boss, new Map()).get(boss)
        for (const coin of coins) if (drops.has(coin) && (!byCoin.has(coin) || start < byCoin.get(coin))) byCoin.set(coin, start)
    }
    return out
}

/**
 * Opens each boss exchange item no earlier than its coin can be earned. Trees are scripts/cdn_rows.cjs trees, changed in
 * place; returns the shop row keys moved ([key, old from, new from]).
 */
function gateBossShop(questTree, shopTree, categoryTree, R) {
    const rowsOf = tree => new Map(R.leaves(tree).map(({ path: keys, leaf }) => [keys.join("/"), R.splitCsv(R.splitCsvLines(leaf.text.replace(/\n$/, ""))[0])]))
    const categories = new Map([...rowsOf(categoryTree)].map(([k, c]) => [k, c[C_BOSS]]))
    // a boss's coins: what its exchange charges (each boss's coins are its own items)
    const shopRows = rowsOf(shopTree)
    const coinsOf = new Map()
    for (const [, c] of shopRows) {
        const boss = categories.get(c[S_CATEGORY])
        if (!boss || !/^40\d{3}$/.test(c[S_COST] ?? "")) continue // a boss coin (not the 49xxx coin shards)
        ;(coinsOf.get(boss) ?? coinsOf.set(boss, new Set()).get(boss)).add(c[S_COST])
    }
    const openings = coinOpenings(rowsOf(questTree), coinsOf)
    const moved = []
    for (const { path: keys, leaf } of R.leaves(shopTree)) {
        const end = leaf.text.endsWith("\n") ? "\n" : ""
        const lines = R.splitCsvLines(leaf.text.replace(/\n$/, "")), c = R.splitCsv(lines[0])
        const boss = categories.get(c[S_CATEGORY]), byCoin = openings.get(boss)
        if (!byCoin || !DATE.test(c[S_FROM] ?? "")) continue
        const gates = [byCoin.get(c[S_COST]), c[S_REWARD_TYPE] === "0" ? byCoin.get(c[S_REWARD]) : undefined].filter(Boolean)
        if (gates.length === 0) continue
        const gate = gates.sort().at(-1)
        if (c[S_FROM] >= gate) continue
        if (DATE.test(c[S_UNTIL] ?? "") && c[S_UNTIL] < gate) continue // closes before the coin comes: leave it
        moved.push([keys.join("/"), c[S_FROM], gate])
        c[S_FROM] = gate
        lines[0] = c.map(R.csvField).join(",")
        R.setLeafText(leaf, lines.join("\n") + end)
    }
    return moved
}

module.exports = { gateBossShop, coinOpenings }
