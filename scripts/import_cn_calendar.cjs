// Takes CN's own calendar from a CN fork's tables (晓之车's starpoint-cn "intermediate" export:
// intermediate/master/**/*.orderedmap) and writes assets/cn_calendar_dates.json: for every row both
// copies have, each date cell where the fork's date differs from the CN game files' (CN_CDN_DIR).
// Only date cells are taken, and only from rows that are the same row in both: the fork gave some row
// ids to other events (its advent 100005-100009 are collabs where CN's are reruns) and moved shop rows
// between events, so a row whose ids, numbers or flags differ is listed in the report as changed and
// none of its dates are taken. Wording changes (Chinese or Japanese text) and "\" vs "/" in paths don't
// count. Rows the fork dates before 2013 are CN's way of hiding an event it never ran (JP-only events):
// they're listed under "hidden".
//
//   node scripts/import_cn_calendar.cjs <intermediate.zip | intermediate folder> [--report <file>]
//   -> assets/cn_calendar_dates.json, and a review report (default: cn_calendar_report.json beside it
//      in the system temp folder)
const fs = require("fs")
const os = require("os")
const path = require("path")
const crypto = require("crypto")
const unzipper = require("unzipper")
const R = require("./cn_read.cjs")
const CAL = require("./cn_calendar.cjs")
const { decodeFile, leaves } = require("./cdn_rows.cjs")
const { recordsOf } = require("./gen_cn_text.cjs")

const args = process.argv.slice(2)
const source = args[0]
if (!source || source.startsWith("--")) throw new Error("usage: import_cn_calendar.cjs <intermediate.zip | folder> [--report <file>]")
const reportAt = args.indexOf("--report")
const reportFile = reportAt >= 0 ? args[reportAt + 1] : path.join(os.tmpdir(), "cn_calendar_report.json")
const OUT = path.join(__dirname, "..", "assets", "cn_calendar_dates.json")

const DATE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/
const HIDDEN_BEFORE = "2013"
const TEXT = /[\u3040-\u30ff\u4e00-\u9fff]/
// events CN never ran that the fork doesn't hide under the same id (found 2026-11-22), by event catalog key;
// every row the catalog lists for them is hidden:
// - JP's "days since launch" quests (开服N日纪念关卡) for 200-900 days, which the fork removed: CN announced its
//   own day counts (150, 260, 480 ... 920) and never these; 800, 850 and 900 days sat in CN's 2022
// - Black Clover (advent 300001), which the fork hides as its advent 100009; CN never announced it
const JP_ONLY = [
    "story_event:200003", "story_event:200005", "story_event:200007", "story_event:200008", "story_event:200009",
    "story_event:200025", "story_event:200026", "story_event:200027", "advent_event:300001",
]
const CATALOG = path.join(__dirname, "..", "assets", "event_catalog_cn.json")
// The fork's few non-date edits worth taking (reviewed 2026-11-22), applied the same way as the dates: table, row,
// column, CN files' value, the fork's value.
// - CN's own 2022 New Year banner (9090) and the 2022 Fire element rerun (42) on their 2022 unit pools (CN's rows
//   kept the first run's 2020 pools)
// - four armament banners' list picture: CN's rows name equipment_pickup_N, which the CN files don't have (so the
//   builder hid them); the fork's element pictures are in the files
const FORK_CELLS = [
    ["master/gacha/gacha.orderedmap", "9090", 14, "ny20_character_3", "ny22_character_3"],
    ["master/gacha/gacha.orderedmap", "9090", 15, "ny20_character_4", "ny22_character_4"],
    ["master/gacha/gacha.orderedmap", "9090", 16, "ny20_character_5", "ny22_character_5"],
    ["master/gacha/gacha.orderedmap", "42", 14, "red_element_pickup_02_character_3", "red_element_pickup_20_character_3"],
    ["master/gacha/gacha.orderedmap", "42", 15, "red_element_pickup_02_character_4", "red_element_pickup_20_character_4"],
    ["master/gacha/gacha.orderedmap", "42", 16, "red_element_pickup_02_character_5", "red_element_pickup_20_character_5"],
    ["master/gacha/gacha.orderedmap", "5000", 3, "dynamic/gacha_list_banner/equipment_pickup_1", "dynamic/gacha_list_banner/equipment_red_pickup_1"],
    ["master/gacha/gacha.orderedmap", "5002", 3, "dynamic/gacha_list_banner/equipment_pickup_2", "dynamic/gacha_list_banner/equipment_wind_pickup_2"],
    ["master/gacha/gacha.orderedmap", "5004", 3, "dynamic/gacha_list_banner/equipment_pickup_3", "dynamic/gacha_list_banner/equipment_yellow_pickup_1"],
    ["master/gacha/gacha.orderedmap", "5006", 3, "dynamic/gacha_list_banner/equipment_pickup_4", "dynamic/gacha_list_banner/equipment_black_pickup_2"],
]
// world story events (start, end, close from column 22) and their boss battles (start, end in columns 5 and 6)
const WSE = "master/quest/event/world_story_event.orderedmap"
const WSE_START = 22
const WSE_BOSS = "master/quest/event/world_story_event_boss_battle_quest.orderedmap"
const BOSS_START = 5
const BOSS_QUEST = "master/quest/boss_battle_quest.orderedmap"
const BOSS_QUEST_START = 5
const BOSS_SHOP = "master/shop/boss_coin_shop.orderedmap"
const SHOP_FROM = 25
const BOSS_SHOP_CATEGORY = "master/shop/boss_coin_shop_category.orderedmap"
const SHOP_CATEGORY_BOSS = 5
// "YYYY-MM-DD HH:MM:SS" <-> milliseconds, read as UTC (only differences between dates matter)
const utcMs = d => Date.parse(d.replace(" ", "T") + "Z")
const utcDate = ms => new Date(ms).toISOString().slice(0, 19).replace("T", " ")

// gacha columns our own general-ticket fix also changes (scripts/gen_cn_event_schedule.cjs)
const GACHA_TICKET_COLUMNS = new Set([20, 26, 27, 28, 32])

// a row's own text id ("advent_xm20", "valen_20", "new_character_pickup_51") in its first cell
const STRING_ID = /^[A-Za-z][A-Za-z0-9_]*$/

/** Why a row isn't the same row in both copies, or []. A row with a text id in its first cell is the same
 *  row when that id is (the fork's other edits to it, like summon movies, don't change which row it is);
 *  any other row is the same when only dates, wording and path spelling differ. */
function changedCells(logical, orig, recs) {
    const a = orig[0]?.[0] ?? "", b = recs[0]?.[0] ?? ""
    if (STRING_ID.test(a) && STRING_ID.test(b)) return a === b ? [] : [`0: ${a} -> ${b}`]
    const why = []
    orig.forEach((rec, r) => rec.forEach((o, c) => {
        const v = recs[r][c]
        if (v === o || (DATE.test(v) && DATE.test(o))) return
        if (logical === "master/gacha/gacha.orderedmap" && GACHA_TICKET_COLUMNS.has(c)) return
        if (v.split("\\").join("/") === o.split("\\").join("/")) return
        if ((v === "" || v === "(None)") && (o === "" || o === "(None)")) return
        // another picture for the same row (an asset path either way) doesn't make it another row
        if (/^[a-z_]+\/[\w/.-]+$/.test(v.split("\\").join("/")) && /^[a-z_]+\/[\w/.-]+$/.test(o.split("\\").join("/"))) return
        if (TEXT.test(v) && TEXT.test(o)) return
        why.push(`${orig.length === 1 ? c : `${r}:${c}`}: ${o} -> ${v}`)
    }))
    return why
}

/** The fork's tables: logical path ("master/....orderedmap") -> file contents. */
async function forkTables() {
    const out = new Map()
    const add = (p, buf) => {
        const m = p.split("\\").join("/").match(/(?:^|\/)(master\/.+\.orderedmap)$/)
        if (m) out.set(m[1], buf)
    }
    if (source.endsWith(".zip")) {
        for (const e of (await unzipper.Open.file(source)).files) if (e.type === "File" && e.path.endsWith(".orderedmap")) add(e.path, await e.buffer())
    } else {
        const walk = dir => {
            for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, f.name)
                if (f.isDirectory()) walk(p)
                else if (f.name.endsWith(".orderedmap")) add(path.relative(source, p), fs.readFileSync(p))
            }
        }
        walk(source)
    }
    return out
}

/** row key -> records (lists of cells); the fork's rows end in a line break the CN files' don't have. */
const rowsOf = buf => {
    const rows = new Map()
    for (const { path: keys, leaf } of leaves(decodeFile(buf))) {
        // the fork's rows end in "\r\n": without stripping it the last cell keeps the "\r"
        rows.set(keys.join("/"), recordsOf(leaf.text.replace(/[\r\n]+$/, "")).filter(r => !(r.length === 1 && r[0] === "")))
    }
    return rows
}

const GACHA = "master/gacha/gacha.orderedmap"
// a hidden copy's dates: a week in 2011, before any save starts (as the builder's banners without a picture)
const COPY_HIDDEN = ["2011-01-01 12:00:00", "2011-01-08 11:59:59"]
const COPY_SUFFIXES = ["_1", "_2", "_001", "_2022"]
// pairs whose copy is named differently, [original, copy, columns the original keeps]: the Z collab rerun's copy
// (revival_character_pickup_zcollabo_1) has a picture CN's files don't have, so the original keeps its own (column 3),
// as the fork's row does
const NAMED_COPIES = [["30000", "1552", [3]]]

/** CN's banners each come twice in its files: JP's original (JP's dates, JP's own tickets, no guarantee settings) and
 *  CN's own copy, which CN ran (its own dates and settings; named like the original plus "_1", or "_2" for some),
 *  whose row number is far from the original's (6 xmas19 -> 63 xmas19_1, 10061 -> 1531). The fork keeps one: CN's
 *  copy, moved onto the original's number (its row 6 is CN's row 63 apart from the name). Taking only its dates
 *  ran JP's original on CN's dates beside CN's copy (two of the same banner at once, the original with JP's settings).
 *  So each original takes every cell of CN's copy but its name (its dates as the fork has them, the import's own
 *  dates otherwise), and the copy is hidden. Pairs: the fork's rows that are another CN row under the original's
 *  name, then the originals the fork doesn't have, by name and the same unit pool. Writes into the gacha table's
 *  cells; returns the [original, copy] pairs. */
function cnBannerCopies(mine, cn, cells, hiddenIds) {
    const flat = recs => recs.flat()
    const ids = [...cn.keys()]
    const byName = new Map(ids.map(id => [flat(cn.get(id))[0], id]))
    const pairs = [], taken = new Set()
    for (const [id, recs] of mine) {
        const own = cn.get(id)
        const f = flat(recs)
        if (!own || flat(own)[0] !== f[0]) continue
        const same = row => row && row.length === f.length && row.every((v, i) => i === 0 || v === f[i])
        if (same(flat(own))) continue
        const src = ids.filter(j => j !== id && same(flat(cn.get(j))))
        if (src.length === 1 && !taken.has(src[0])) { pairs.push([id, src[0], true]); taken.add(id); taken.add(src[0]) }
    }
    const keepCols = new Map()
    for (const [orig, copy, keep] of NAMED_COPIES) {
        if (!cn.has(orig) || !cn.has(copy) || taken.has(orig) || taken.has(copy)) continue
        pairs.push([orig, copy, false]); taken.add(orig); taken.add(copy); keepCols.set(orig, new Set(keep))
    }
    for (const id of ids) {
        if (taken.has(id)) continue
        const o = flat(cn.get(id))
        for (const suffix of COPY_SUFFIXES) {
            const j = byName.get(o[0] + suffix)
            if (!j || taken.has(j) || flat(cn.get(j))[14] !== o[14]) continue
            pairs.push([id, j, mine.has(id) && flat(mine.get(id))[0] === o[0]]); taken.add(id); taken.add(j)
            break
        }
    }
    const used = pairs.filter(([o, c]) => !hiddenIds.has(o) && !hiddenIds.has(c))
    for (const [orig, copy, forkDated] of used) {
        const o = flat(cn.get(orig)), c = flat(cn.get(copy))
        const row = cells[orig] ??= {}
        for (let i = 1; i < o.length; i++) {
            if (o[i] === c[i] || keepCols.get(orig)?.has(i)) continue
            // the fork's own dates for the original (e.g. CN's last banners kept open past the shutdown) stay
            if (DATE.test(o[i]) && DATE.test(c[i]) && forkDated) continue
            if (row[String(i)]) continue
            row[String(i)] = [o[i], c[i]]
        }
        const hide = cells[copy] = {}
        c.forEach((v, i) => { if (DATE.test(v) && v >= HIDDEN_BEFORE) hide[String(i)] = [v, i === 29 ? COPY_HIDDEN[0] : COPY_HIDDEN[1]] })
    }
    return used
}

;(async () => {
    let gachaRows = null
    const fork = await forkTables()
    const tables = {}, hidden = [], perTable = []
    const review = { notInCn: [], structure: [], changedRows: {}, otherCells: {}, onlyInFork: {}, onlyInCn: {} }
    let cells = 0, rowsDated = 0, rowsChanged = 0
    for (const [logical, buf] of [...fork].sort((a, b) => a[0].localeCompare(b[0]))) {
        const cnBuf = await R.readCn(logical, { raw: true })
        if (!cnBuf) { review.notInCn.push(logical); continue }
        const mine = rowsOf(buf), cn = rowsOf(cnBuf)
        const dates = {}
        let other = 0
        for (const [key, recs] of mine) {
            const orig = cn.get(key)
            if (!orig) { (review.onlyInFork[logical] ??= []).push(key); continue }
            if (orig.length !== recs.length || orig.some((r, i) => r.length !== recs[i].length)) { review.structure.push(`${logical} ${key}`); continue }
            const changed = changedCells(logical, orig, recs)
            if (changed.length > 0) {
                if (recs.some((rec, r) => rec.some((v, c) => v !== orig[r][c] && DATE.test(v) && DATE.test(orig[r][c])))) {
                    ;(review.changedRows[logical] ??= {})[key] = changed
                    rowsChanged++
                }
                continue
            }
            const one = recs.length === 1
            let rowHidden = false
            recs.forEach((rec, r) => rec.forEach((v, c) => {
                const o = orig[r][c]
                if (v === o) return
                if (DATE.test(v) && DATE.test(o)) {
                    ;((dates[key] ??= {}))[one ? String(c) : `${r}:${c}`] = [o, v]
                    cells++
                    if (v < HIDDEN_BEFORE) rowHidden = true
                } else other++ // wording or path spelling only (changedCells passed it)
            }))
            if (dates[key]) rowsDated++
            if (rowHidden) hidden.push(`${logical} ${key}`)
        }
        if (logical === GACHA) gachaRows = { mine, cn }
        for (const key of cn.keys()) if (!mine.has(key)) (review.onlyInCn[logical] ??= []).push(key)
        if (other > 0) review.otherCells[logical] = other
        if (Object.keys(dates).length > 0) tables[logical] = dates
        perTable.push({ table: logical, rows: mine.size, cnRows: cn.size, datedRows: Object.keys(dates).length })
    }
    // banners the fork hides (dated before 2013) under another number, found by name: e.g. JP's freemium armament
    // portal equipment_9_enable_freemium, CN's 15016 and the fork's 5016, which ran on JP's dates in CN's first
    // December (2021-12-17) beside CN's own armament portal
    if (gachaRows) {
        const forkByName = new Map([...gachaRows.mine].map(([id, recs]) => [recs.flat()[0], [id, recs.flat()]]))
        for (const [id, recs] of gachaRows.cn) {
            const f = forkByName.get(recs.flat()[0])
            if (!f || f[0] === id || !DATE.test(f[1][29] ?? "") || f[1][29] >= HIDDEN_BEFORE) continue
            const key = `${GACHA} ${id}`
            if (!hidden.includes(key)) hidden.push(key)
        }
    }
    // events CN never ran that the fork doesn't hide under the same id: every row the catalog lists for them
    const catalog = JSON.parse(fs.readFileSync(CATALOG, "utf8"))
    const named = new Map(Object.entries(catalog.tables ?? {}))
    for (const n of fork.keys()) named.set(R.hashed(n), n)
    const unnamed = new Set()
    for (const key of JP_ONLY) {
        const rows = catalog.sharedRows?.[key] ?? catalog.events.find(e => e.key === key)?.rows
        if (!rows) throw new Error(`JP-only event ${key} isn't in ${CATALOG}`)
        for (const [file, keys] of Object.entries(rows)) {
            const logical = named.get(file)
            if (!logical) { unnamed.add(file); continue }
            for (const k of keys) {
                const id = `${logical} ${k}`
                if (!hidden.includes(id)) hidden.push(id)
            }
        }
    }
    if (unnamed.size > 0) console.log(`JP-only rows in tables with no known name (not listed): ${[...unnamed].join(", ")}`)
    // hidden rows don't take the fork's dates (10 years back): scripts/cn_calendar.cjs moves them into 2020 instead
    for (const id of hidden) {
        const at = id.indexOf(" "), logical = id.slice(0, at), key = id.slice(at + 1)
        if (tables[logical]) { delete tables[logical][key]; if (Object.keys(tables[logical]).length === 0) delete tables[logical] }
    }
    // how many whole years each hidden row moves back so its event starts in 2020: by the event's own row (all
    // its rows together), else by the row itself; never forward
    const OWN_TABLE = { gacha: "master/gacha/gacha.orderedmap", pass_card_event: "master/pass_card/pass_card_event.orderedmap" }
    const ownTable = family => OWN_TABLE[family] ?? `master/quest/event/${family}.orderedmap`
    const eventOfRow = new Map()
    for (const event of catalog.events) {
        const rows = catalog.sharedRows?.[event.key] ?? event.rows ?? {}
        for (const [file, keys] of Object.entries(rows)) for (const k of keys) if (!eventOfRow.has(`${file} ${k}`)) eventOfRow.set(`${file} ${k}`, event)
    }
    const rawTables = new Map()
    const rawRow = async (logical, key) => {
        if (!rawTables.has(logical)) { const buf = await R.readCn(logical, { raw: true }); rawTables.set(logical, buf ? rowsOf(buf) : new Map()) }
        const recs = rawTables.get(logical).get(key)
        return recs ? recs.flat() : null
    }
    const firstYear = cellsOf => {
        const ds = (cellsOf ?? []).filter(v => DATE.test(v) && v >= HIDDEN_BEFORE && v < "2030").sort()
        return ds.length > 0 ? Number(ds[0].slice(0, 4)) : null
    }
    const hiddenYears = {}
    for (const id of hidden) {
        const at = id.indexOf(" "), logical = id.slice(0, at), key = id.slice(at + 1)
        const event = eventOfRow.get(`${R.hashed(logical)} ${key}`)
        const year = (event ? firstYear(await rawRow(ownTable(event.family), event.id)) : null) ?? firstYear(await rawRow(logical, key))
        if (year !== null && year > 2020) hiddenYears[id] = year - 2020
        // the row's final dates, as from -> to cells like every other row (applying them twice changes nothing):
        // moved back those years, and anything still after CN's paid test ending there
        if (!rawTables.has(logical)) await rawRow(logical, key)
        const recs = rawTables.get(logical).get(key)
        if (!recs) continue
        const cellsTo = {}
        recs.forEach((rec, r) => rec.forEach((v, c) => {
            if (!DATE.test(v) || v < HIDDEN_BEFORE) return
            let d = v < "2030" ? CAL.minusYears(v, hiddenYears[id] ?? 0) : v
            if (d > CAL.JP_ONLY_END) d = CAL.JP_ONLY_END
            if (d !== v) cellsTo[recs.length === 1 ? String(c) : `${r}:${c}`] = [v, d]
        }))
        if (Object.keys(cellsTo).length > 0) (tables[logical] ??= {})[key] = cellsTo
    }
    for (const [logical, key, col, from, to] of FORK_CELLS) ((tables[logical] ??= {})[key] ??= {})[String(col)] = [from, to]
    // world story event bosses: CN's files and the fork keep JP's first-run dates (2020) on the boss battles of the
    // events CN first ran in 2022 (Neon Skyline, The Poppet Princess, Legacy of the Deep, the Yokai Encyclopedia),
    // so once the events took CN's dates their bosses never opened (a player's report, 2026-12-04). Each boss moves
    // with its event: the same time after the event's start, and ending with the event at the latest.
    const bossesMoved = []
    for (const [eventId, cells] of Object.entries(tables[WSE] ?? {})) {
        const [oldStart, newStart] = cells[String(WSE_START)] ?? [], [oldEnd, newEnd] = cells[String(WSE_START + 1)] ?? []
        if (!oldStart || !newEnd) continue
        if (!rawTables.has(WSE_BOSS)) await rawRow(WSE_BOSS, "")
        for (const [key, recs] of rawTables.get(WSE_BOSS)) {
            if (!key.startsWith(`${eventId}/`) || tables[WSE_BOSS]?.[key] || recs.length !== 1) continue
            const rec = recs[0], from = rec[BOSS_START], to = rec[BOSS_START + 1]
            if (!DATE.test(from) || !DATE.test(to) || (to >= newStart && from <= newEnd)) continue // open during the event
            const shift = d => utcDate(utcMs(d) + utcMs(newStart) - utcMs(oldStart))
            let start = shift(from), end = to === oldEnd ? newEnd : shift(to)
            if (end > newEnd) end = newEnd
            if (start > end) start = newStart
            ;(tables[WSE_BOSS] ??= {})[key] = { [String(BOSS_START)]: [from, start], [String(BOSS_START + 1)]: [to, end] }
            bossesMoved.push(key)
        }
    }
    console.log(`world story event bosses moved with their event: ${bossesMoved.length} (${bossesMoved.join(", ")})`)
    // Boss Battle menu bosses: the fork has no boss_battle_quest table, so these rows kept the CN files' dates, which
    // are JP's for the bosses CN added later. Dorsal Brothers, Scorched Grizzly and Aegir Envy are dated 2021-07-12,
    // 2021-08-12 and 2022-02-14 (JP), but CN (like global) added them in 2023 with their Boss Coin Exchange, whose
    // dates are CN's own; before then they showed with an empty exchange (a player's report, 2026-12-05). A boss
    // whose exchange's permanent lineup starts after the boss opens now opens with that lineup.
    const menuBossesMoved = []
    if (!rawTables.has(BOSS_SHOP)) await rawRow(BOSS_SHOP, "")
    if (!rawTables.has(BOSS_SHOP_CATEGORY)) await rawRow(BOSS_SHOP_CATEGORY, "")
    if (!rawTables.has(BOSS_QUEST)) await rawRow(BOSS_QUEST, "")
    const shopOpens = {} // shop category -> first permanent item's start
    for (const [, recs] of rawTables.get(BOSS_SHOP)) for (const rec of recs) {
        const from = rec[SHOP_FROM]
        if (DATE.test(from) && !DATE.test(rec[SHOP_FROM + 1] ?? "") && (shopOpens[rec[0]] === undefined || from < shopOpens[rec[0]])) shopOpens[rec[0]] = from
    }
    for (const [category, recs] of rawTables.get(BOSS_SHOP_CATEGORY)) {
        const boss = recs[0]?.[SHOP_CATEGORY_BOSS], opens = shopOpens[category]
        if (!boss || !opens) continue
        // the boss's permanent quests (no end date) that open before its exchange
        const early = [...rawTables.get(BOSS_QUEST)].filter(([key, qrecs]) => key.split("/")[1] === boss && qrecs.length === 1
            && DATE.test(qrecs[0][BOSS_QUEST_START]) && !DATE.test(qrecs[0][BOSS_QUEST_START + 1] ?? "")
            && qrecs[0][BOSS_QUEST_START] >= HIDDEN_BEFORE && qrecs[0][BOSS_QUEST_START] < opens)
        for (const [key, qrecs] of early) {
            if (tables[BOSS_QUEST]?.[key]) continue
            ;(tables[BOSS_QUEST] ??= {})[key] = { [String(BOSS_QUEST_START)]: [qrecs[0][BOSS_QUEST_START], opens] }
            menuBossesMoved.push(key)
        }
    }
    console.log(`Boss Battle menu bosses moved to their exchange's start: ${menuBossesMoved.length} (${menuBossesMoved.join(", ")})`)
    // Boss Battle additions on CN's own dates, from CN's announcements (Bilibili posts, archive "B站动态", post id in
    // the last column): the boss_battle_quest table (which the fork lacks) keeps JP's dates, so bosses CN added in
    // 2022-23 opened years early, e.g. all six Serpents of The Descension on 2021-08/10 before CN's first Serpent event
    // (a player's screenshot, 2026-12-16). [boss, difficulties, CN start, post]: difficulties 1-2 = the boss, 3-4 =
    // "超级" (Adv+ and Expert, added together). A boss whose own rows move takes its coin exchange's earlier items along.
    const BOSS_ADDED = [
        [6, [3, 4], "2021-12-02 12:00:00", "598003797159968057"],   // 废墟魔像 超级 (Ancient Golem)
        [3, [3, 4], "2021-12-23 12:00:00", "605796551470447526"],   // 不死王瑞西塔尔 超级 (Lich)
        [9, [1, 2], "2022-01-13 12:00:00", "613589344424317068"],   // 潮汐巨妖 (Tidal Kraken)
        [16, [1, 2], "2022-01-13 12:00:00", "613589344424317068"],  // Sec-5200Li
        [12, [3, 4], "2022-01-27 12:00:00", "618784558343926587"],  // 诅咒弧魔艾基尔 超级 (Arch Accursed)
        [14, [3, 4], "2022-02-24 12:00:00", "629174934632045470"],  // 白虎 超级 (Whitetail)
        [10, [3, 4], "2022-03-17 12:00:00", "636967723360845849"],  // 寄居蟹船长 超级 (Hermit King)
        [17, [3, 4], "2022-04-14 12:00:00", "647358116847943767"],  // 管理者 超级 (The Administrator)
        [19, [1, 2], "2022-07-28 12:00:00", "686383911906836500"],  // 妖狐 (Nether Fox)
        [5, [1, 2], "2022-08-18 12:00:00", "694202895574237185"],   // 废墟守卫·火 (Ignis Cryptkeeper)
        [13, [1, 2], "2022-09-29 12:00:00", "709731362880356353"],  // 风将獠牙骑士 (Aero Cavalry)
        [20, [2, 3], "2022-10-27 12:00:00", "720090798237941808"],  // 八岐大蛇 超级 (Orochi)
        [2, [1, 2], "2022-11-24 12:00:00", "730567258560004146"],   // 雷霆树妖 (Lightning Hollow)
        [16, [3, 4], "2023-03-02 12:00:00", "766893894429311033"],  // Sec-5200Li 超级
        [19, [3, 4], "2023-04-13 12:00:00", "782433090399109126"],  // 妖狐 超级
        [25, [1, 2, 3, 4], "2023-05-25 12:00:00", "798034129636556803"], // The Descension: Thunder (伊尔考普斯)
        [26, [1, 2, 3, 4], "2023-05-25 12:00:00", "798034129636556803"], // Fire (伊萨巴迪卡)
        [27, [1, 2, 3, 4], "2023-05-25 12:00:00", "798034129636556803"], // Water (伊劳德雷斯)
        [13, [3, 4], "2023-06-16 12:00:00", "805811452123283544"],  // 风将獠牙骑士 超级
        [28, [1, 2, 3, 4], "2023-07-06 12:00:00", "813604262013567158"], // The Descension: Wind (伊尔格拉乌)
        [29, [1, 2, 3, 4], "2023-07-06 12:00:00", "813604262013567158"], // Light (伊尔梅塔雷)
        [30, [1, 2, 3, 4], "2023-07-06 12:00:00", "813604262013567158"], // Dark (伊尔昂斯拉)
    ]
    const bossesDated = [], exchangeItemsDated = []
    {
        const categoryOf = {}
        for (const [category, recs] of rawTables.get(BOSS_SHOP_CATEGORY)) if (recs[0]?.[SHOP_CATEGORY_BOSS]) categoryOf[recs[0][SHOP_CATEGORY_BOSS]] = category
        for (const [boss, difficulties, start] of BOSS_ADDED) {
            for (const d of difficulties) {
                const key = `1/${boss}/${d}`, recs = rawTables.get(BOSS_QUEST).get(key)
                if (!recs || recs.length !== 1 || !DATE.test(recs[0][BOSS_QUEST_START] ?? "") || recs[0][BOSS_QUEST_START] >= start) continue
                ;(tables[BOSS_QUEST] ??= {})[key] = { [String(BOSS_QUEST_START)]: [recs[0][BOSS_QUEST_START], start] }
                bossesDated.push(key)
            }
            if (!difficulties.includes(1)) continue
            const category = categoryOf[String(boss)]
            if (category === undefined) continue
            for (const [key, recs] of rawTables.get(BOSS_SHOP)) {
                const rec = recs[0]
                if (recs.length !== 1 || rec[0] !== category || !DATE.test(rec[SHOP_FROM] ?? "") || rec[SHOP_FROM] >= start || tables[BOSS_SHOP]?.[key]) continue
                // an item that also ended before the boss came stays as it is (it never shows)
                if (DATE.test(rec[SHOP_FROM + 1] ?? "") && rec[SHOP_FROM + 1] < start) continue
                ;(tables[BOSS_SHOP] ??= {})[key] = { [String(SHOP_FROM)]: [rec[SHOP_FROM], start] }
                exchangeItemsDated.push(key)
            }
        }
    }
    console.log(`Boss Battle additions on CN's announced dates: ${bossesDated.length} rows, ${exchangeItemsDated.length} exchange items`)
    // Step-up missions (成长任务): CN added them in its 2022-09-29 12:00 update (Bilibili post 710921914932002899,
    // "实装「成长任务」功能"; preview 710535354988363874 on 09-27), but CN's files and the fork keep JP's 2020-11-27, so the
    // whole board showed two years early, and its "clear a stage in The Haunt" mission (13070) opened The Haunt before
    // CN's 2022-05-12 (a player's report, 2026-12-20). The board (active_mission_event 1, column 14) and its missions
    // (active_mission rows "step_up_*", columns 60 and 62) open on CN's date.
    const stepUpDated = []
    {
        const EVENT = "master/active_mission/active_mission_event.orderedmap", MISSIONS = "master/active_mission/active_mission.orderedmap"
        const JP = "2020-11-27 12:00:00", CN = "2022-09-29 12:00:00"
        if (!rawTables.has(EVENT)) await rawRow(EVENT, "")
        if (!rawTables.has(MISSIONS)) await rawRow(MISSIONS, "")
        const board = rawTables.get(EVENT).get("1")?.[0]
        if (board?.[0] === "step_up_mission" && board[14] === JP && !tables[EVENT]?.["1"]) {
            ;((tables[EVENT] ??= {})["1"] ??= {})["14"] = [JP, CN]
            stepUpDated.push("event 1")
        }
        for (const [key, recs] of rawTables.get(MISSIONS)) {
            const r = recs[0]
            if (recs.length !== 1 || !String(r[3] ?? "").startsWith("step_up_") || tables[MISSIONS]?.[key]) continue
            const cells = {}
            for (const col of [60, 62]) if (r[col] === JP) cells[String(col)] = [JP, CN]
            if (Object.keys(cells).length) { (tables[MISSIONS] ??= {})[key] = cells; stepUpDated.push(key) }
        }
    }
    console.log(`Step-up missions on CN's 2022-09-29: ${stepUpDated.length} rows (board ${stepUpDated.includes("event 1") ? "included" : "not found"})`)
    // The Pu Lilie medal trade-in (Trading Post rows paid with medal 49100): each line-up opens with the Trial (ranking
    // event) that brings it, on JP (line-up 1 and Trial by Water both 2020-08-21) and on global (2022-04-18, 06-28,
    // 09-28, 12-24, 2023-03-13: line-ups 1-5 with Trials 1-5), and runs until the next line-up. CN's files and the fork
    // keep JP's 2020-21 dates on line-ups 1-5 while CN's Trials ran 2022-06 to 2023-05, so the trade-in sold nothing
    // from 2021-11-27 until CN's own line-up 6 (2023-09-07), with the Trials' medals piling up (a player's report,
    // 2026-12-14). Line-ups dated before CN's launch take the Trials' CN starts in order (not reruns), back to back.
    const tradeMoved = []
    {
        const SHOP = "master/shop/general_shop.orderedmap", FROM = 20, MEDAL = "49100", CN_LAUNCH = "2021-10-26"
        const RANKING = "master/quest/event/ranking_event.orderedmap", RANKING_START = 18
        if (!rawTables.has(SHOP)) await rawRow(SHOP, "")
        if (!rawTables.has(RANKING)) await rawRow(RANKING, "")
        const lineups = new Map() // start -> [{ key, from, until }]
        for (const [key, recs] of rawTables.get(SHOP)) {
            const r = recs[0]
            if (recs.length !== 1 || !r.includes(MEDAL) || !DATE.test(r[FROM] ?? "")) continue
            ;(lineups.get(r[FROM]) ?? lineups.set(r[FROM], []).get(r[FROM])).push({ key, from: r[FROM], until: r[FROM + 1] })
        }
        const starts = [...lineups.keys()].sort()
        const old = starts.filter(s => s < CN_LAUNCH), firstOwn = starts.find(s => s >= CN_LAUNCH)
        const trials = [...rawTables.get(RANKING)].filter(([key, recs]) => !key.includes("/") && Number(key) < 1000 && recs.length === 1)
            .sort((a, b) => Number(a[0]) - Number(b[0]))
            .map(([key, recs]) => tables[RANKING]?.[key]?.[String(RANKING_START)]?.[1] ?? recs[0][RANKING_START])
        if (old.length > 0 && firstOwn && trials.length >= old.length && trials.slice(0, old.length).every(t => DATE.test(t) && t >= CN_LAUNCH && t < firstOwn)) {
            const newStarts = trials.slice(0, old.length)
            old.forEach((start, i) => {
                const until = utcDate(utcMs(i + 1 < old.length ? newStarts[i + 1] : firstOwn) - 1000)
                for (const row of lineups.get(start)) {
                    if (tables[SHOP]?.[row.key]) continue
                    ;(tables[SHOP] ??= {})[row.key] = { [String(FROM)]: [row.from, newStarts[i]], ...(DATE.test(row.until ?? "") ? { [String(FROM + 1)]: [row.until, until] } : {}) }
                    tradeMoved.push(row.key)
                }
            })
            console.log(`Pu Lilie trade-in line-ups put on their Trials' CN dates: ${old.length} (${tradeMoved.length} rows; ${newStarts.join(", ")}, until ${firstOwn})`)
        } else console.log(`Pu Lilie trade-in left as it is: ${old.length} early line-up(s), ${trials.length} Trial(s), first CN line-up ${firstOwn ?? "none"}`)
    }
    // Trading Post armaments paid with Amity Scrolls: CN added them in three updates, each announced on Bilibili, but its
    // files and the fork keep JP's dates on the first two pairs, so they were on sale from day one (a player's report,
    // 2026-12-27). The third pair (100007, 100008: 2024-07-11, post 951261378344124432) already has CN's date.
    const scrollArmamentsDated = []
    {
        const SHOP = "master/shop/general_shop.orderedmap", FROM = 20
        const ADDED = {
            100003: "2022-11-03 12:00:00", 100004: "2022-11-03 12:00:00", // Mistilteinn, Parashu (post 723911858828869680)
            100005: "2023-03-09 12:00:00", 100006: "2023-03-09 12:00:00", // Pollux, Taipingjing (post 770264606239097014)
        }
        if (!rawTables.has(SHOP)) await rawRow(SHOP, "")
        for (const [key, start] of Object.entries(ADDED)) {
            const recs = rawTables.get(SHOP).get(key), from = recs?.[0]?.[FROM]
            if (recs?.length !== 1 || !DATE.test(from ?? "") || from >= start || tables[SHOP]?.[key]) continue
            ;(tables[SHOP] ??= {})[key] = { [String(FROM)]: [from, start] }
            scrollArmamentsDated.push(key)
        }
    }
    console.log(`Amity Scroll armaments on CN's announced dates: ${scrollArmamentsDated.length} rows`)
    const copies = gachaRows ? cnBannerCopies(gachaRows.mine, gachaRows.cn, tables[GACHA] ??= {}, new Set(hidden.filter(h => h.startsWith(GACHA + " ")).map(h => h.slice(GACHA.length + 1)))) : []
    console.log(`summon banners run as CN's own copy: ${copies.length} (copies hidden)`)
    const sha = crypto.createHash("sha256")
    if (source.endsWith(".zip")) sha.update(fs.readFileSync(source))
    fs.writeFileSync(OUT, JSON.stringify({
        _note: "CN's own calendar, taken from 晓之车's starpoint-cn tables by scripts/import_cn_calendar.cjs: table -> row key -> cell -> [CN game files' date, CN's real date]. Cell = column, or record:column. 'hidden' = rows of events CN never ran: dated before 2013 by CN, or listed in the script's JP_ONLY; 'hiddenYears' = how many years each moved back so its event starts in 2020 (their final dates are in 'tables' like every other row). Rows the fork changed in other ways are left out (see the import report), apart from the few cells the script's FORK_CELLS takes (banner pools and pictures).",
        source: { name: path.basename(source), sha256: source.endsWith(".zip") ? sha.digest("hex") : null, imported: new Date().toISOString().slice(0, 10) },
        hidden, hiddenYears, bannerCopies: Object.fromEntries(copies.map(([orig, copy]) => [copy, orig])), tables,
    }, null, 1) + "\n")
    const counts = { tables: fork.size, tablesWithDates: Object.keys(tables).length, rowsDated, cells, hidden: hidden.length, changedRowsWithDates: rowsChanged }
    fs.writeFileSync(reportFile, JSON.stringify({ counts, perTable, ...review }, null, 1))
    console.log(counts)
    console.log(`not in the CN files: ${review.notInCn.length}, rows with a different shape: ${review.structure.length}, ` +
        `tables with other edits: ${Object.keys(review.otherCells).length}, rows only in the fork: ${Object.values(review.onlyInFork).flat().length}, ` +
        `rows only in the CN files: ${Object.values(review.onlyInCn).flat().length}`)
    console.log(`wrote ${OUT} and ${reportFile}`)
})()
