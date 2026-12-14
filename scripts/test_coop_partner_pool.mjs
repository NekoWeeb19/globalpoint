// Tests the co-op partner pool (src/lib/coop.ts drawPoolTeams, src/nya/coopPartnerPool.ts): teams are checked when
// saved, drawn at random by weight (never the same team twice, never one that's off), boosted on a stage of their
// element, turned into parties at the level their uncap allows, and come before the save's parties; a room keeps its
// draw for /summon and EnterComs until the next Recruit.
//   npx tsc
//   node scripts/test_coop_partner_pool.mjs
import fs from "fs"
import os from "os"
import path from "path"

const out = new URL("../out/", import.meta.url)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "coop-partner-pool-"))
process.chdir(temp) // the save goes in <working folder>/.database

let failures = 0
const check = (name, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`)
    if (!ok) failures++
}
/** A repeatable random source (mulberry32). */
const seeded = seed => () => {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
}

let getDatabase
try {
    const L = await import(new URL("lib/coop.js", out))
    const MAX = { 1: 12, 2: 10, 3: 8, 4: 6, 5: 4 }
    // 1xx fire, 2xx water, 3xx thunder; all 5*
    const lookup = id => ({ 101: { rarity: 5, element: 0 }, 102: { rarity: 5, element: 0 }, 103: { rarity: 5, element: 0 },
        201: { rarity: 5, element: 1 }, 202: { rarity: 4, element: 1 }, 301: { rarity: 3, element: 2 } })[id] ?? null
    const unit = (id, extra = {}) => ({ id, ...extra })
    const team = (name, ids, extra = {}) => {
        const r = L.normalizePoolTeam({ name, units: ids.map(id => id && unit(id)), ...extra }, lookup, MAX)
        if (!r.ok) throw new Error(r.message)
        return r.team
    }

    // --- checking a team
    const ok = L.normalizePoolTeam({ name: " Fire ", weight: "7", units: [unit(101, { uncap: 2, manaBoards: 1 }), null, unit(102)], armaments: [{ id: 5000, level: 5, augment: 3 }], souls: [0, "6000"] }, lookup, MAX)
    check("a good team is tidied (three slots, defaults, trimmed name)", ok.ok && ok.team.name === "Fire" && ok.team.weight === 7 && ok.team.units.length === 3
        && ok.team.units[2].uncap === 4 && ok.team.units[2].manaBoards === 2 && ok.team.unisonUnits.every(u => u === null)
        && JSON.stringify(ok.team.souls) === "[null,6000,null]" && ok.team.element === "auto" && ok.team.enabled, ok)
    check("an uncap above the rarity's max counts as the max", L.normalizePoolTeam({ units: [unit(301, { uncap: 12 })] }, lookup, MAX).team?.units[0].uncap === 8)
    check("a team with no main unit is refused", !L.normalizePoolTeam({ units: [null], unisonUnits: [unit(101)] }, lookup, MAX).ok)
    check("an unknown unit is refused", !L.normalizePoolTeam({ units: [unit(999)] }, lookup, MAX).ok)
    check("the same unit twice is refused", !L.normalizePoolTeam({ units: [unit(101)], unisonUnits: [unit(101)] }, lookup, MAX).ok)
    check("weight 0 is refused", !L.normalizePoolTeam({ weight: 0, units: [unit(101)] }, lookup, MAX).ok)
    check("weight 101 is refused", !L.normalizePoolTeam({ weight: 101, units: [unit(101)] }, lookup, MAX).ok)
    check("element 6 is refused", !L.normalizePoolTeam({ element: 6, units: [unit(101)] }, lookup, MAX).ok)
    check("Mana Boards 3 is refused", !L.normalizePoolTeam({ units: [unit(101, { manaBoards: 3 })] }, lookup, MAX).ok)

    // --- a team's element
    check("auto: 3 fire units is fire", L.poolTeamElement(team("a", [101, 102, 103]), lookup) === 0)
    check("auto: 2 fire + 1 water is fire", L.poolTeamElement(team("a", [101, 201, 102]), lookup) === 0)
    check("auto: fire, water, thunder is none", L.poolTeamElement(team("a", [101, 201, 301]), lookup) === undefined)
    check("auto: 1 water unit is water", L.poolTeamElement(team("a", [201]), lookup) === 1)
    check("set: dark", L.poolTeamElement(team("a", [101], { element: 5 }), lookup) === 5)
    check("set: none", L.poolTeamElement(team("a", [101, 102], { element: "none" }), lookup) === undefined)

    // --- drawing
    const names = list => list.map(t => t.name).join(",")
    const fire = team("fire", [101, 102], { weight: 10 }), water = team("water", [201], { weight: 10 }), mixed = team("mixed", [101, 201, 301], { weight: 10 })
    const off = team("off", [103], { weight: 100, enabled: false })
    check("nothing on: no draw", L.drawPoolTeams([off], lookup, undefined, 3).length === 0)
    check("one on: only it", names(L.drawPoolTeams([off, water], lookup, undefined, 3)) === "water")
    const counts = (teams, stage, boost, n = 20000) => {
        const random = seeded(42), c = {}, pairs = new Set()
        for (let i = 0; i < n; i++) {
            const draw = L.drawPoolTeams(teams, lookup, stage, boost, random)
            if (draw.length !== 2 || draw[0] === draw[1]) pairs.add("bad")
            for (const t of draw) c[t.name] = (c[t.name] ?? 0) + 1
        }
        return { c, bad: pairs.has("bad"), n }
    }
    const even = counts([fire, water, mixed, off], undefined, 3)
    check("every draw is two different teams", !even.bad)
    check("the team that's off is never drawn", !even.c.off, even.c)
    check("equal weights: each of 3 teams in about 2/3 of rooms", ["fire", "water", "mixed"].every(n => Math.abs(even.c[n] / even.n - 2 / 3) < 0.02), even.c)
    // weights 30 / 10 / 10: P(heavy in a room) = 3/5 + 2 * (1/5)(3/4) = 0.9
    const heavy = counts([{ ...fire, weight: 30 }, water, mixed], undefined, 3)
    check("weight 30 vs 10 + 10: the heavy team in about 90% of rooms", Math.abs(heavy.c.fire / heavy.n - 0.9) < 0.02, heavy.c)
    // fire stage, boost 3: fire counts 30 -> the same 90%
    const boosted = counts([fire, water, mixed], 0, 3)
    check("fire stage, boost x3: the fire team in about 90% of rooms", Math.abs(boosted.c.fire / boosted.n - 0.9) < 0.02, boosted.c)
    const noBoost = counts([fire, water, mixed], 0, 1)
    check("boost x1: no difference", Math.abs(noBoost.c.fire / noBoost.n - 2 / 3) < 0.02, noBoost.c)
    check("weightedDraw: random 0.999... picks the last", JSON.stringify(L.weightedDraw([{ item: "a", weight: 1 }, { item: "b", weight: 1 }], 1, () => 0.9999999)) === "[\"b\"]")

    // --- on a real save
    getDatabase = (await import(new URL("data/index.js", out))).default.default
    const W = await import(new URL("data/wdfpData.js", out))
    const P = await import(new URL("nya/coopPartnerPool.js", out))
    const C = await import(new URL("nya/coop.js", out))
    const db = getDatabase(0 /* Database.WDFP_DATA */)
    const now = new Date().toISOString()
    const accountId = Number(db.prepare(`INSERT INTO accounts (app_id, first_login_time, idp_alias, idp_code, idp_id, reg_time, last_login_time, status)
        VALUES ('t', ?, 't', 't', 't', ?, ?, 'ok')`).run(now, now, now).lastInsertRowid)
    const playerId = W.insertDefaultPlayerSync(accountId).id
    for (const id of [111001, 111002, 111003]) W.insertDefaultPlayerCharacterSync(playerId, id)
    db.prepare("UPDATE players_parties SET character_id_1 = ? WHERE player_id = ? AND slot = 2 AND category = 1").run(111001, playerId)
    db.prepare("UPDATE players_parties SET character_id_1 = ? WHERE player_id = ? AND slot = 3 AND category = 1").run(111002, playerId)

    check("an empty pool at first", P.getCoopPartnerPoolSync(playerId).teams.length === 0 && P.getCoopPartnerPoolSync(playerId).elementBoost === 3)
    check("a unit the game doesn't have is refused", !P.setCoopPartnerPoolSync(playerId, [{ units: [{ id: 1 }] , name: "x" }, { units: [{ id: 9999999 }] }], 3).ok)
    check("...and nothing was saved", P.getCoopPartnerPoolSync(playerId).teams.length === 0)
    check("element boost 0 is refused", !P.setCoopPartnerPoolSync(playerId, [], 0).ok)

    // units the save doesn't own: 121001 (water), 131001 (thunder), 141001 (wind)
    const saved = P.setCoopPartnerPoolSync(playerId, [
        { name: "Water", weight: 10, units: [{ id: 121001, uncap: 4, manaBoards: 2 }], armaments: [{ id: 3010001, level: 5, augment: 2 }], souls: [3010002] },
        { name: "Thunder", weight: 10, units: [{ id: 131001, uncap: 0, manaBoards: 0 }], unisonUnits: [{ id: 141001, uncap: 2, manaBoards: 1 }] },
        { name: "Off", weight: 100, enabled: false, units: [{ id: 141001 }] },
    ], 4)
    check("a pool of three teams is saved", saved.ok && saved.pool.teams.length === 3 && saved.pool.elementBoost === 4, saved)
    const read = P.getCoopPartnerPoolSync(playerId)
    check("...and read back in order", read.teams.map(t => t.name).join(",") === "Water,Thunder,Off" && read.elementBoost === 4, read)

    const waterParty = P.poolParty(read.teams[0], true)
    const w = waterParty.characters[0]
    check("max uncap: CN's level 100 EXP", w.exp === 308043 && w.overLimitStep === 4, w)
    check("Boards 1+2: every node of both boards, awakened", w.manaNodeIds.length === 41 && w.evolutionLevel === 1, { nodes: w.manaNodeIds.length, evolution: w.evolutionLevel })
    check("global's EXP curve outside CN", P.poolParty(read.teams[0], false).characters[0].exp === 379988)
    check("armament and soul carried over", JSON.stringify(waterParty.equipments[0]) === JSON.stringify({ id: 3010001, level: 5, enhancementLevel: 2 }) && waterParty.abilitySoulIds[0] === 3010002, waterParty)
    const thunder = P.poolParty(read.teams[1], true)
    check("uncap 0: the 5★'s level 80 EXP, no nodes, not awakened", thunder.characters[0].exp === 125223 && thunder.characters[0].manaNodeIds.length === 0 && thunder.characters[0].evolutionLevel === 0, thunder.characters[0])
    check("Board 1 only: 23 nodes on the unison unit", thunder.unisonCharacters[0].manaNodeIds.length === 23, thunder.unisonCharacters[0].manaNodeIds.length)

    const partners = C.partnerParties(playerId, 1, undefined, { cn: true, random: seeded(1) })
    check("two teams on: both partners from the pool", partners.length === 2 && partners.map(p => p.label).sort().join(",") === "Thunder,Water", partners.map(p => p.label))
    P.setCoopPartnerPoolSync(playerId, [{ name: "Solo", units: [{ id: 121001 }] }], 3)
    const one = C.partnerParties(playerId, 1, undefined, { cn: true })
    check("one team on: it, then a saved party", one.length === 2 && one[0].label === "Solo" && one[1].partyId > 0, one.map(p => p.label))
    P.setCoopPartnerPoolSync(playerId, [{ name: "Off", enabled: false, units: [{ id: 121001 }] }], 3)
    const none = C.partnerParties(playerId, 1, undefined, { cn: true })
    const before = C.savedPartnerParties(playerId, 1, undefined)
    check("no team on: the saved parties as before", none.length === 2 && JSON.stringify(none.map(p => p.partyId)) === JSON.stringify(before.map(p => p.partyId)), { none: none.map(p => p.partyId), before: before.map(p => p.partyId) })

    // a room keeps its draw until Recruit
    P.setCoopPartnerPoolSync(playerId, ["A", "B", "C", "D", "E"].map((name, i) => ({ name, units: [{ id: [121001, 131001, 141001, 111001, 111002][i] }] })), 3)
    const room = C.createCoopRoom(5555, playerId, 1, 1, 1)
    const first = C.roomPartnerParties(room).map(p => p.label).join(",")
    const again = Array.from({ length: 10 }, () => C.roomPartnerParties(room).map(p => p.label).join(","))
    check("the same room gets the same two partners every time (/summon and EnterComs)", again.every(x => x === first), { first, again })
    const draws = new Set()
    for (let i = 0; i < 40; i++) { C.clearRoomPartnerDraw(room); draws.add(C.roomPartnerParties(room).map(p => p.label).join(",")) }
    check("after Recruit the room draws again (different pairs over 40 recruits)", draws.size > 3, [...draws])
    C.deleteCoopRoom(room.roomNumber)

    check("clearing the pool", P.setCoopPartnerPoolSync(playerId, [], 3).ok && P.getCoopPartnerPoolSync(playerId).teams.length === 0)

    // --- the starter teams (assets/coop_partner_pool_starter.json)
    const starter = P.starterPoolTeamsSync()
    const rawStarter = JSON.parse(fs.readFileSync(new URL("../assets/coop_partner_pool_starter.json", import.meta.url), "utf8")).teams
    check("starter: all 30 teams load (every unit known to the game data)", starter.length === 30 && rawStarter.length === 30, { loaded: starter.length, file: rawStarter.length })
    const tierOf = t => t.name.split(" · ")[0].split(" ")[1]
    check("starter: every name fits the 40-character limit, so none is cut short", rawStarter.every(t => t.name.length <= 40), rawStarter.filter(t => t.name.length > 40).map(t => t.name))
    const maxUncap = { 1: 12, 2: 10, 3: 8, 4: 6, 5: 4 }
    for (let element = 0; element < 6; element++) {
        const mine = starter.filter(t => t.element === element)
        const tiers = mine.map(tierOf).sort().join(",")
        check(`starter: element ${element} has 1 weak, 2 moderate, 2 whale`, tiers === "Moderate,Moderate,Weak,Whale,Whale", tiers)
        // supports can be any element (Sha Suzu and Owlbert go almost everywhere, as in the guides); the leader is the team's
        check(`starter: element ${element} teams are led by a unit of that element`, mine.every(t => P.unitLookup(t.units[0].id).element === element), mine.map(t => t.name))
    }
    check("starter: every team has three main units, three unisons and three armaments", starter.every(t => t.units.every(Boolean) && t.unisonUnits.every(Boolean) && t.armaments.every(Boolean)))
    check("starter: weak teams weigh 4, the others 10", starter.every(t => t.weight === (tierOf(t) === "Weak" ? 4 : 10)))
    check("starter: weak teams have no uncaps, Mana Board, cores, and armaments at level 1", starter.filter(t => tierOf(t) === "Weak").every(t =>
        [...t.units, ...t.unisonUnits].every(u => u.uncap === 0 && u.manaBoards === 0) && t.armaments.every(a => a.level === 1) && t.souls.every(s => s === null)))
    check("starter: whale teams are fully uncapped with Boards 1+2, armaments levelled and cores in every slot", starter.filter(t => tierOf(t) === "Whale").every(t =>
        [...t.units, ...t.unisonUnits].every(u => u.uncap === maxUncap[P.unitLookup(u.id).rarity] && u.manaBoards === 2) && t.armaments.every(a => a.level >= 1) && t.souls.every(s => s !== null)))
    check("starter: moderate teams are at uncap 2 (or the max below it) with Board 1", starter.filter(t => tierOf(t) === "Moderate").every(t =>
        [...t.units, ...t.unisonUnits].every(u => u.uncap === Math.min(2, maxUncap[P.unitLookup(u.id).rarity]) && u.manaBoards === 1)))
    // on a stage with no element: weak share = 6 * 4 / (6 * 4 + 24 * 10)
    const tierCounts = { Weak: 0, Moderate: 0, Whale: 0 }
    const rnd = seeded(7)
    for (let i = 0; i < 20000; i++) for (const t of L.drawPoolTeams(starter, P.unitLookup, undefined, 3, rnd)) tierCounts[tierOf(t)]++
    const drawn = tierCounts.Weak + tierCounts.Moderate + tierCounts.Whale
    check("starter: weak teams are about 1 partner in 12, moderate and whale about the same as each other", tierCounts.Weak / drawn > 0.06 && tierCounts.Weak / drawn < 0.11 && Math.abs(tierCounts.Moderate - tierCounts.Whale) / drawn < 0.03, tierCounts)
    const saveStarter = P.setCoopPartnerPoolSync(playerId, starter, 3)
    check("starter: the 30 teams save as a pool", saveStarter.ok && saveStarter.pool.teams.length === 30, saveStarter.message)
    const whale = P.poolParty(starter.find(t => t.name.startsWith("Fire Whale")), true).characters[0]
    check("starter: a whale unit joins at level 100 with its Mana Board nodes", whale.exp === 308043 && whale.manaNodeIds.length > 0, whale)
// --- pool files: export, then import elsewhere
    const named = starter[0].units[0].id
    const exported = P.exportCoopPartnerPoolSync(playerId, new Map([[named, "The Leader"]]))
    check("export: format, version, element boost and all 30 teams", exported.format === "globalpoint-coop-pool" && exported.version === 1 && exported.elementBoost === 3 && exported.teams.length === 30, { ...exported, teams: exported.teams.length })
    check("export: unit names for people reading it (an unknown name as #id)", exported.teams[0]._who.main[0] === "The Leader" && exported.teams[0]._who.main[1] === "#" + starter[0].units[1].id, exported.teams[0]._who)
    const back = P.checkImportedPoolSync(JSON.parse(JSON.stringify(exported)))
    check("import: the exported file's 30 teams all pass, with its element boost", back.teams.length === 30 && back.refused.length === 0 && back.elementBoost === 3, { teams: back.teams.length, refused: back.refused })
    check("import: the teams come back exactly as exported (names ignored)", JSON.stringify(back.teams) === JSON.stringify(starter))
    check("import: the starter file works too", P.checkImportedPoolSync(JSON.parse(fs.readFileSync(new URL("../assets/coop_partner_pool_starter.json", import.meta.url), "utf8"))).teams.length === 30)
    check("import: a bare list of teams", P.checkImportedPoolSync([{ name: "A", units: [{ id: 121001 }] }]).teams.length === 1)
    check("import: a single team", P.checkImportedPoolSync({ name: "A", units: [{ id: 121001 }] }).teams[0].name === "A")
    const mixedFile = P.checkImportedPoolSync({ teams: [{ name: "Good", units: [{ id: 121001 }] }, { name: "Bad", units: [{ id: 9999999 }] }, { name: "Empty", units: [] }] })
    check("import: bad teams are refused by number, good ones kept", mixedFile.teams.length === 1 && JSON.stringify(mixedFile.refused.map(r => r.number)) === "[2,3]" && /9999999/.test(mixedFile.refused[0].message), mixedFile)
    check("import: a file without teams is refused", P.checkImportedPoolSync({ hello: 1 }) === null && P.checkImportedPoolSync("text") === null)
    P.setCoopPartnerPoolSync(playerId, [], 3)
} catch (error) {
    console.error(error)
    failures++
} finally {
    try { getDatabase?.(0).close() } catch { }
    process.chdir(os.tmpdir())
    try { fs.rmSync(temp, { recursive: true, force: true }) } catch (e) { console.log(`temp folder left: ${temp} (${e.code})`) }
}

console.log(failures === 0 ? "All co-op partner pool tests passed." : `${failures} co-op partner pool test(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
