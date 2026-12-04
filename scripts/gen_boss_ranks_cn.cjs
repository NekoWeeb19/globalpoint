// Adds each boss battle quest's difficulty ("rank") from the CN game files to assets/boss_battle_quest.json.
//
// The step-up missions "Clear an Intermediate / Advanced / Advanced+ Boss Battle" (assets/active_missions.json,
// questRules minRank) count a boss clear by this rank. The last digit of the quest ID is not the difficulty:
// for most bosses 001 is Intermediate, 002 Advanced, 003 Advanced+ and 004 Expert, but not for all of them.
//
// Ranks (column 107 of master/quest/boss_battle_quest, checked against the quest levels in column 106):
// 1 Beginner (Lv 10), 2 Intermediate (Lv 20-25), 3 Advanced (Lv 50-70), 5 Advanced+ (Lv 70), 4 Expert (Lv 80),
// 7 Lv 100. Their order from easy to hard is BOSS_RANK_ORDER in src/lib/activeMissionProgress.ts.
//
// Usage: CN_CDN_DIR="D:/WF client/.cdn/cn" node scripts/gen_boss_ranks_cn.cjs
const path = require("path")
const fs = require("fs")
const { readCnTable } = require("./cn_read.cjs")

const RANK_COLUMN = 107
const FILE = path.join(__dirname, "..", "assets", "boss_battle_quest.json")

;(async () => {
    const table = await readCnTable("master/quest/boss_battle_quest.orderedmap")
    const quests = JSON.parse(fs.readFileSync(FILE, "utf8"))
    const counts = {}
    let missing = 0
    for (const row of Object.values(table)) {
        const cells = String(row).split(",")
        const questId = cells[0], rank = Number(cells[RANK_COLUMN])
        if (!Number.isInteger(rank) || rank <= 0) throw new Error(`boss quest ${questId} has no rank: ${cells[RANK_COLUMN]}`)
        if (quests[questId] === undefined) { missing++; continue }
        quests[questId].rank = rank
        counts[rank] = (counts[rank] ?? 0) + 1
    }
    const unranked = Object.keys(quests).filter(id => quests[id].rank === undefined)
    if (unranked.length > 0) throw new Error(`boss quests with no rank in the CN files: ${unranked.join(", ")}`)
    fs.writeFileSync(FILE, JSON.stringify(quests))
    console.log(`ranks written for ${Object.keys(quests).length} boss quests (by rank: ${JSON.stringify(counts)}); CN rows not in the asset: ${missing}`)
})().catch(error => { console.error(error); process.exit(1) })
