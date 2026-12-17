// Tests the CN item-selection campaign routes (src/nya/shopCampaigns.ts, src/routes/api/shop.ts): the Abyss Beast
// exchange in the Kaleidoscope Necropolis asks shop/get_campaign_lineup_id when it opens, which was a 404 that sent
// the game back to the title screen (a player's report, 2026-12-17). Checks: no pick yet -> lineup_id null; a pick is
// saved once; the shop list shows the campaign's shared items always and a line-up's items only once it's picked;
// buying another line-up's item is refused; outside the campaign the game's code 1652 comes back.
//
//   npx tsc
//   node scripts/test_shop_campaigns.mjs
import fs from "fs"
import os from "os"
import path from "path"
import { createRequire } from "module"

const out = new URL("../out/", import.meta.url)
const require = createRequire(import.meta.url)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "shop-campaigns-"))
process.chdir(temp) // the save goes in <working folder>/.database

// a small CN shop file: campaign 10 of the event shop (type 4), line-ups 1010 and 1020; event 1 of event type 4
const item = (extra) => ({ costs: [{ id: 30005, amount: 5 }], rewards: [{ type: 0, id: 30002, count: 1 }], availableFrom: "2022-12-22 04:00:00", availableUntil: "2023-01-06 03:59:59", stock: 1, ...extra })
fs.writeFileSync(path.join(temp, "cn_shops.json"), JSON.stringify({
    general: {}, treasure: {}, starGrain: {}, bossCoin: {}, bossCoinMap: {},
    eventItem: { "4": { "1": { "100010": item({ campaign: 10, lineup: 1010 }), "100020": item({ campaign: 10, lineup: 1020 }), "100030": item({ campaign: 10 }), "100040": item({}) } } },
    eventItemMap: { "100010": { eventType: 4, eventId: 1 }, "100020": { eventType: 4, eventId: 1 }, "100030": { eventType: 4, eventId: 1 }, "100040": { eventType: 4, eventId: 1 } },
    campaigns: { "4:10": { from: "2022-12-22 04:00:00", until: "2023-01-06 03:59:59", lineups: [1010, 1020] } },
}))
process.env.CN_GENERATED_DIR = temp

let failures = 0
const check = (name, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`)
    if (!ok) failures++
}

try {
    const getDatabase = (await import(new URL("data/index.js", out))).default.default
    const W = await import(new URL("data/wdfpData.js", out))
    const U = await import(new URL("utils.js", out))
    const C = await import(new URL("lib/cnClient.js", out))
    const shopRoutes = (await import(new URL("routes/api/shop.js", out))).default
    const fastify = require("fastify")()
    fastify.addHook("onRequest", (request, reply, done) => C.runInCnContext(true, done))
    fastify.addHook("onSend", async (request, reply, payload) => payload && typeof payload === "object" && !Buffer.isBuffer(payload) ? JSON.stringify(payload) : payload)
    await fastify.register(shopRoutes.default ?? shopRoutes)
    await fastify.ready()
    const db = getDatabase(0 /* Database.WDFP_DATA */)

    const now = new Date().toISOString()
    const accountId = Number(db.prepare(`INSERT INTO accounts (app_id, first_login_time, idp_alias, idp_code, idp_id, reg_time, last_login_time, status)
        VALUES ('t', ?, 't', 't', 't', ?, ?, 'ok')`).run(now, now, now).lastInsertRowid)
    const playerId = W.insertDefaultPlayerSync(accountId).id
    const viewerId = 987654323
    await W.insertSessionWithToken({ token: String(viewerId), expires: new Date(Date.now() + 864e5), type: 2 /* VIEWER */, accountId })
    const post = (url, payload) => fastify.inject({ method: "POST", url, payload: { viewer_id: viewerId, ...payload } })
    const listed = async () => {
        const r = await post("/get_sales_list", { shop_types: [], boss_coin_shop_category_ids: [], event_list: [{ event_type: 4, event_ids: [1] }] })
        return r.statusCode === 200 ? r.json().data.sales_list.map(s => s.shop_item_id).sort() : r.body
    }

    U.setServerTime(new Date("2022-12-25T00:00:00Z"))
    let r = await post("/get_campaign_lineup_id", { shop_type: 4, campaign_id: 10 })
    check("get_campaign_lineup_id answers (was a 404)", r.statusCode === 200, r.body)
    check("no pick yet: lineup_id null", r.statusCode === 200 && r.json().data.lineup_id === null, r.body)
    check("before a pick the list has only the shared items", JSON.stringify(await listed()) === JSON.stringify([100030, 100040]), await listed())

    r = await post("/set_campaign_lineup_id", { shop_type: 4, campaign_id: 10, lineup_id: 1020 })
    check("picking line-up 1020 works", r.statusCode === 200, r.body)
    r = await post("/get_campaign_lineup_id", { shop_type: 4, campaign_id: 10 })
    check("the pick is saved", r.json().data.lineup_id === 1020, r.body)
    check("after the pick the list adds line-up 1020's item only", JSON.stringify(await listed()) === JSON.stringify([100020, 100030, 100040]), await listed())

    r = await post("/set_campaign_lineup_id", { shop_type: 4, campaign_id: 10, lineup_id: 1020 })
    check("the same pick again is fine", r.statusCode === 200, r.body)
    r = await post("/set_campaign_lineup_id", { shop_type: 4, campaign_id: 10, lineup_id: 1010 })
    check("another line-up afterwards is refused", r.statusCode === 400, r.body)
    r = await post("/set_campaign_lineup_id", { shop_type: 4, campaign_id: 10, lineup_id: 9999 })
    check("a line-up the campaign doesn't have is refused", r.statusCode === 400, r.body)

    W.givePlayerItemSync(playerId, 30005, 100)
    r = await post("/buy", { shop_type: 4, shop_item_id: 100010, number: 1, api_count: 1 })
    check("buying the other line-up's item is refused", r.statusCode === 400, r.body)

    U.setServerTime(new Date("2023-02-01T00:00:00Z"))
    r = await post("/get_campaign_lineup_id", { shop_type: 4, campaign_id: 10 })
    check("outside the campaign: result code 1652", r.statusCode === 200 && r.json().data_headers.result_code === 1652, r.body)

    await fastify.close()
} finally {
    process.chdir(os.tmpdir())
    try { fs.rmSync(temp, { recursive: true, force: true }) } catch { }
}

console.log(failures ? `\n${failures} shop campaign test(s) failed.` : "\nAll shop campaign tests passed.")
process.exit(failures ? 1 : 0)
