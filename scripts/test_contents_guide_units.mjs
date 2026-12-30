// Tests the Content Guide's "clear with a unit whose skill ..." missions (assets/contents_guide_cn.json 20015 and 20016)
// through the real battle routes, as the CN app: 20015 (lowers enemies' elemental resistance) counted only 7 units
// because its list came from the English wording (player report 2026-12-29); the lists come from the skills themselves
// now (scripts/gen_cn_contents_guide.cjs).
//
//   npx tsc
//   node scripts/test_contents_guide_units.mjs
import fs from "fs"
import os from "os"
import path from "path"
import { createRequire } from "module"

const out = new URL("../out/", import.meta.url)
const require = createRequire(import.meta.url)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "contents-guide-"))
process.chdir(temp) // the save goes in <working folder>/.database

let failures = 0
const check = (name, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`)
    if (!ok) failures++
}

try {
    const getDatabase = (await import(new URL("data/index.js", out))).default.default
    const W = await import(new URL("data/wdfpData.js", out))
    const CN = await import(new URL("lib/cnClient.js", out))
    const questRoutes = (await import(new URL("routes/api/singleBattleQuest.js", out))).default
    const fastify = require("fastify")()
    const runInCnContext = CN.runInCnContext ?? CN.default.runInCnContext
    fastify.addHook("onRequest", (request, reply, done) => runInCnContext(true, done))
    fastify.addHook("onSend", async (request, reply, payload) => payload && typeof payload === "object" && !Buffer.isBuffer(payload) ? JSON.stringify(payload) : payload)
    await fastify.register(questRoutes.default ?? questRoutes, { prefix: "/quest" })
    await fastify.ready()
    const db = getDatabase(0 /* Database.WDFP_DATA */)

    const now = new Date().toISOString()
    const accountId = Number(db.prepare(`INSERT INTO accounts (app_id, first_login_time, idp_alias, idp_code, idp_id, reg_time, last_login_time, status)
        VALUES ('t', ?, 't', 't', 't', ?, ?, 'ok')`).run(now, now, now).lastInsertRowid)
    const playerId = W.insertDefaultPlayerSync(accountId).id
    const viewerId = 987654323
    await W.insertSessionWithToken({ token: String(viewerId), expires: new Date(Date.now() + 864e5), type: 2 /* VIEWER */, accountId })

    const guide = JSON.parse(fs.readFileSync(new URL("../assets/contents_guide_cn.json", import.meta.url), "utf8")).missions
    // the mission starts at 0, with the one before it claimed (the game shows it, and it counts, only then)
    const reset = mission => {
        db.prepare("DELETE FROM players_active_missions_stages WHERE player_id = ?").run(playerId)
        db.prepare("DELETE FROM players_active_missions WHERE player_id = ?").run(playerId)
        const before = guide[mission].prerequisite
        db.prepare("INSERT INTO players_active_missions (id, progress, player_id) VALUES (?, 1, ?)").run(before.mission, playerId)
        db.prepare("INSERT INTO players_active_missions_stages (id, status, player_id, mission_id) VALUES (?, 1, ?, ?)").run(before.stage, playerId, before.mission)
    }
    const slots = id => [id ? { id } : null, null, null]
    const counts = async (mission, unit, { unison = false, won = true } = {}) => {
        reset(mission)
        for (const [url, extra] of [["/quest/start", { party_id: 1, play_id: "t", is_auto_start_mode: false, use_boost_point: false, use_boss_boost_point: false }],
            ["/quest/finish", { is_restored: false, continue_count: 0, elapsed_time_ms: 60000, score: 0, add_mana: 0, is_accomplished: won, api_count: 1,
                statistics: { party: { characters: slots(unison ? 1 : unit), unison_characters: slots(unison ? unit : 0), equipments: slots(0), ability_soul_ids: slots(0) } } }]]) {
            const r = await fastify.inject({ method: "POST", url, payload: { viewer_id: viewerId, category: 13, quest_id: 1008, ...extra } })
            if (r.statusCode !== 200) throw new Error(`${url}: ${r.body}`)
            if (url === "/quest/finish") return (r.json().data.active_mission_list ?? []).some(m => m.mission_id === mission && m.progress_value === 1)
        }
    }

    const DOWN = 20015, HEAL = 20016
    // Clarisse, Nagato Yuki, the Fox Scientist, the Gunslinger; 251008 and 161129 lower it through what they summon
    for (const unit of [111003, 121057, 231002, 311003, 251008, 161129]) check(`${unit} lowers enemies' elemental resistance: the clear counts`, await counts(DOWN, unit))
    check("...also as a unison unit", await counts(DOWN, 111003, { unison: true }))
    check("...not when the battle is lost", !await counts(DOWN, 111003, { won: false }))
    check("111001 doesn't lower it: no count", !await counts(DOWN, 111001))
    check("311010 only hits harder when it's lowered: no count", !await counts(DOWN, 311010))
    for (const unit of [221002, 111005, 151002]) check(`${unit}'s skill heals or gives regeneration: the clear counts`, await counts(HEAL, unit))
    check("161039's skill summons something that blocks healing: no count", !await counts(HEAL, 161039))
    check("no assist-only units in the lists", [DOWN, HEAL].every(m => guide[m].rule.anyOf.every(id => id < 700000)))

    await fastify.close()
} finally {
    process.chdir(os.tmpdir())
    try { fs.rmSync(temp, { recursive: true, force: true }) } catch { }
}

console.log(failures ? `\n${failures} Content Guide unit test(s) failed.` : "\nAll Content Guide unit tests passed.")
process.exit(failures ? 1 : 0)
