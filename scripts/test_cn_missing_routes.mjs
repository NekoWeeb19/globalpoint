// Tests CN routes that were 404s (found 2026-12-17 comparing the CN client's calls with this server's routes; a 404
// sends the game back to the title): event/rush/reward and /endless_battle, character/set_protection,
// character_election/get_vote_status and /vote, attention/action and /logger.
//
//   npx tsc
//   node scripts/test_cn_missing_routes.mjs
import fs from "fs"
import os from "os"
import path from "path"
import { createRequire } from "module"

const out = new URL("../out/", import.meta.url)
const require = createRequire(import.meta.url)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cn-missing-routes-"))
process.chdir(temp) // the save goes in <working folder>/.database

let failures = 0
const check = (name, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`)
    if (!ok) failures++
}
const plugin = async (file) => { const m = await import(new URL(file, out)); return m.default?.default ?? m.default }

try {
    const getDatabase = (await import(new URL("data/index.js", out))).default.default
    const W = await import(new URL("data/wdfpData.js", out))
    const U = await import(new URL("utils.js", out))
    const C = await import(new URL("lib/cnClient.js", out))
    const fastify = require("fastify")()
    fastify.addHook("onRequest", (request, reply, done) => C.runInCnContext(true, done))
    fastify.addHook("onSend", async (request, reply, payload) => payload && typeof payload === "object" && !Buffer.isBuffer(payload) ? JSON.stringify(payload) : payload)
    await fastify.register(await plugin("routes/api/rushEvent.js"), { prefix: "/event/rush" })
    await fastify.register(await plugin("routes/api/character.js"), { prefix: "/character" })
    await fastify.register(await plugin("routes/api/characterElection.js"), { prefix: "/character_election" })
    await fastify.register(await plugin("routes/api/attention.js"), { prefix: "/attention" })
    await fastify.ready()
    const db = getDatabase(0 /* Database.WDFP_DATA */)

    const now = new Date().toISOString()
    const accountId = Number(db.prepare(`INSERT INTO accounts (app_id, first_login_time, idp_alias, idp_code, idp_id, reg_time, last_login_time, status)
        VALUES ('t', ?, 't', 't', 't', ?, ?, 'ok')`).run(now, now, now).lastInsertRowid)
    const playerId = W.insertDefaultPlayerSync(accountId).id
    const viewerId = 987654324
    await W.insertSessionWithToken({ token: String(viewerId), expires: new Date(Date.now() + 864e5), type: 2 /* VIEWER */, accountId })
    const post = (url, payload) => fastify.inject({ method: "POST", url, payload: { viewer_id: viewerId, ...payload } })

    // Rush events
    let r = await post("/event/rush/reward", { event_id: 700001 })
    check("event/rush/reward answers (was a 404)", r.statusCode === 200, r.body)
    check("its reply has a ranking_reward with a reward_list", r.statusCode === 200 && Array.isArray(r.json().data.ranking_reward?.reward_list), r.body)
    r = await post("/event/rush/endless_battle", { event_id: 700001 })
    check("event/rush/endless_battle answers (was a 404)", r.statusCode === 200, r.body)
    check("before playing: next round 1", r.statusCode === 200 && r.json().data.endless_battle_next_round === 1, r.body)

    // unit lock
    const characterId = Number(db.prepare(`SELECT id FROM players_characters WHERE player_id = ? LIMIT 1`).get(playerId)?.id)
    check("the test player owns a unit", !isNaN(characterId), characterId)
    r = await post("/character/set_protection", { character_ids: [characterId, 999999], protection: true })
    check("character/set_protection answers (was a 404)", r.statusCode === 200, r.body)
    check("it returns the owned unit only, locked", r.statusCode === 200 && r.json().data.character_list.length === 1 && r.json().data.character_list[0].protection === true, r.body)
    check("the lock is saved", W.getPlayerCharacterSync(playerId, characterId)?.protection === true)
    r = await post("/character/set_protection", { character_ids: [characterId], protection: false })
    check("unlocking is saved", r.statusCode === 200 && W.getPlayerCharacterSync(playerId, characterId)?.protection === false, r.body)

    // character election (CN's 2022-05-02 to 05-13)
    U.setServerTime(new Date("2022-05-05T00:00:00Z"))
    r = await post("/character_election/get_vote_status", { election_id: 1 })
    check("character_election/get_vote_status answers (was a 404): not voted", r.statusCode === 200 && r.json().data.is_voted === false, r.body)
    r = await post("/character_election/vote", { election_id: 1, keyword_id: 12 })
    check("a vote works", r.statusCode === 200, r.body)
    r = await post("/character_election/get_vote_status", { election_id: 1 })
    check("then is_voted", r.json().data.is_voted === true, r.body)
    r = await post("/character_election/vote", { election_id: 1, keyword_id: 13 })
    check("a second vote is refused", r.statusCode === 400, r.body)
    U.setServerTime(new Date("2022-06-01T00:00:00Z"))
    r = await post("/character_election/get_vote_status", { election_id: 1 })
    check("after the election: result code 11003", r.statusCode === 200 && r.json().data_headers.result_code === 11003, r.body)

    // co-op recruitment notices
    r = await post("/attention/action", {})
    check("attention/action answers (was a 404)", r.statusCode === 200 && r.json().data.priority_action_score === 0, r.body)
    r = await post("/attention/logger", { logs: [] })
    check("attention/logger answers (was a 404)", r.statusCode === 200, r.body)

    await fastify.close()
} finally {
    process.chdir(os.tmpdir())
    try { fs.rmSync(temp, { recursive: true, force: true }) } catch { }
}

console.log(failures ? `\n${failures} CN route test(s) failed.` : "\nAll CN route tests passed.")
process.exit(failures ? 1 : 0)
