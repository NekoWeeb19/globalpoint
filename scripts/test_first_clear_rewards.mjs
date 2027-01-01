// Tests single_battle_quest/finish (src/routes/api/singleBattleQuest.ts): first-clear armaments and items are in the
// reply, so the game shows them at once (Kaleidoscope's hammers were saved but not shown, player report 2026-12-24),
// and a lost battle gives none, except the one the story has you lose (World 7's 14-2, GitHub issue 8).
//
//   npx tsc
//   node scripts/test_first_clear_rewards.mjs
import fs from "fs"
import os from "os"
import path from "path"
import { createRequire } from "module"

const out = new URL("../out/", import.meta.url)
const require = createRequire(import.meta.url)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "first-clear-"))
process.chdir(temp) // the save goes in <working folder>/.database

let failures = 0
const check = (name, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`)
    if (!ok) failures++
}

try {
    const getDatabase = (await import(new URL("data/index.js", out))).default.default
    const W = await import(new URL("data/wdfpData.js", out))
    const A = await import(new URL("lib/assets.js", out))
    const questRoutes = (await import(new URL("routes/api/singleBattleQuest.js", out))).default
    const fastify = require("fastify")()
    // the real server sends msgpack (its own serializer); JSON here
    fastify.addHook("onSend", async (request, reply, payload) => payload && typeof payload === "object" && !Buffer.isBuffer(payload) ? JSON.stringify(payload) : payload)
    await fastify.register(questRoutes.default ?? questRoutes, { prefix: "/quest" })
    await fastify.ready()
    const db = getDatabase(0 /* Database.WDFP_DATA */)

    const now = new Date().toISOString()
    const accountId = Number(db.prepare(`INSERT INTO accounts (app_id, first_login_time, idp_alias, idp_code, idp_id, reg_time, last_login_time, status)
        VALUES ('t', ?, 't', 't', 't', ?, ?, 'ok')`).run(now, now, now).lastInsertRowid)
    const playerId = W.insertDefaultPlayerSync(accountId).id
    const viewerId = 987654322
    await W.insertSessionWithToken({ token: String(viewerId), expires: new Date(Date.now() + 864e5), type: 2 /* VIEWER */, accountId })

    const post = (url, payload) => fastify.inject({ method: "POST", url, payload: { viewer_id: viewerId, ...payload } })
    const fight = async (category, questId, won, elapsed = 60000) => {
        let r = await post("/quest/start", { category, quest_id: questId, party_id: 1, play_id: "t", is_auto_start_mode: false, use_boost_point: false, use_boss_boost_point: false })
        if (r.statusCode !== 200) throw new Error(`start ${questId}: ${r.body}`)
        r = await post("/quest/finish", {
            is_restored: false, continue_count: 0, elapsed_time_ms: elapsed, quest_id: questId, category, score: 0,
            add_mana: 0, is_accomplished: won, api_count: 1,
            statistics: { party: { characters: [{ id: 111001 }, null, null], unison_characters: [null, null, null], equipments: [null, null, null], ability_soul_ids: [null, null, null] } },
        })
        if (r.statusCode !== 200) throw new Error(`finish ${questId}: ${r.body}`)
        return r.json().data
    }
    const HAMMER = 5020009, KALEIDOSCOPE = 13
    const saved = () => W.getPlayerEquipmentSync(playerId, HAMMER)
    const shown = data => data.equipment_list.filter(e => e.equipment_id === HAMMER)

    // Kaleidoscope, The Depths 1-3 - Thunder (1008-1010): each gives a hammer on its first clear
    let data = await fight(KALEIDOSCOPE, 1008, false)
    check("a lost battle gives no first-clear armament", saved() === null && shown(data).length === 0, data.equipment_list)
    for (const [n, questId] of [1008, 1009, 1010].entries()) {
        const before = saved()?.stack ?? -1
        data = await fight(KALEIDOSCOPE, questId, true)
        check(`first clear of ${questId}: the hammer is saved`, (saved()?.stack ?? -1) > before, saved())
        check(`...and the reply shows it once, with the saved count`, shown(data).length === 1 && shown(data)[0].stack === saved().stack, shown(data))
        check(`...so there are at least ${n + 1}`, saved().stack + 1 >= n + 1, saved())
    }

    // World 7's 14-2: the story has you lose it, and the game reports that defeat as not accomplished
    const MAIN = 1, beads = () => W.getPlayerSync(playerId).freeVmoney
    const progress = id => W.getPlayerSingleQuestProgressSync(playerId, MAIN, id)
    await fight(MAIN, 7013004, false)
    check("losing an ordinary main quest (7-13-4) doesn't clear it", progress(7013004) === null, progress(7013004))
    let had = beads()
    await fight(MAIN, 7014002, false)
    check("losing 7-14-2 saves it as cleared, rank 1", progress(7014002)?.finished === true && progress(7014002)?.clearRank === 1, progress(7014002))
    check("...and pays its first-clear beads once", beads() === had + 15, [had, beads()])
    had = beads()
    await fight(MAIN, 7014002, false)
    check("...not again the second time", beads() === had && progress(7014002)?.clearRank === 1, [had, beads()])

    // a story event quest whose first clear gives an item
    const STORY = [...Array(40).keys()].find(c => A.getQuestFromCategorySync(c, 100006002)?.clearReward?.id === 50104)
    check("quest 100006002 (15x item 50104) is found", STORY !== undefined)
    data = await fight(STORY, 100006002, true)
    check("a first-clear item is in the reply with the saved total", data.item_list["50104"] >= 15 && data.item_list["50104"] === W.getPlayerItemSync(playerId, 50104), data.item_list)

    const Q = await import(new URL("lib/quest.js", out))
    const merged = Q.latestEquipment([{ equipment_id: 1, stack: 0 }, { equipment_id: 2, stack: 5 }, { equipment_id: 1, stack: 1 }])
    check("an armament given twice is listed once, with the last count", merged.length === 2 && merged.find(e => e.equipment_id === 1).stack === 1, merged)

    await fastify.close()
} finally {
    process.chdir(os.tmpdir())
    try { fs.rmSync(temp, { recursive: true, force: true }) } catch { }
}

console.log(failures ? `\n${failures} first-clear reward test(s) failed.` : "\nAll first-clear reward tests passed.")
process.exit(failures ? 1 : 0)
