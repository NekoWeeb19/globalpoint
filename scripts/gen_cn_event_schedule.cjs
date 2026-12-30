// The dashboard's event schedule (Events/Summons tabs, .database/event_schedule.json) for the CN
// client: the same events and banners move to the same new dates in the CN game files, shipped as the
// next CN update (scripts/build_cn_patch.cjs, served by StarPoint).
//
// CN ran events on its own dates, so each event's window is measured from its CN rows (the earliest
// and latest real date in them; far-future "never ends" dates like 2050/2199 don't count), and every
// date in those rows moves from that window to the new one, the same way as for global
// (src/lib/eventSchedule.ts mapInstant). CN master dates are China time (UTC+8).
//
// The rows are edited on top of the newest translated copy of each file (the "globalized" English
// text), and every file the schedule can touch is sent every time, so an event taken off the
// schedule goes back to its CN dates. Run it again after building a new translation update, since
// that update ships whole files without the moves.
//
//   npx tsc && node scripts/gen_cn_event_schedule.cjs [translated dir]
const fs = require("fs")
const { cnZips } = require("./cn_archives.cjs")
const path = require("path")
const unzipper = require("unzipper")
const R = require("./cdn_rows.cjs")
const { templateProblem } = require("./template_check.cjs")
// the follow-up generators run as worker threads (no second Node process: see run_script.cjs)
const { runScriptOrThrow } = require("./run_script.cjs")
const { parseSchedule, planRowMoves } = require("../out/lib/eventSchedule.js")

/**
 * Moves a CN date from the event's CN window to its new one. Dates inside the window are scaled to
 * the new window (global's mapInstant clamps them to the new end when the new window is shorter,
 * which puts distinct dates such as a raid's battle end and reward end on the same second, and the
 * client then builds banner ranges that end before they start: error C2044). Scaling keeps every
 * date in order. Dates outside the window keep their distance from it.
 */
// each family's own table and its start/end columns in CN's data (scripts/gen_event_catalog.cjs, CN layout)
const OWN_WINDOW = {
    story_event: { table: "master/quest/event/story_event.orderedmap", start: 16, end: 17 },
    world_story_event: { table: "master/quest/event/world_story_event.orderedmap", start: 22, end: 23 },
    advent_event: { table: "master/quest/event/advent_event.orderedmap", start: 24, end: 25 },
    carnival_event: { table: "master/quest/event/carnival_event.orderedmap", start: 20, end: 21 },
    hard_multi_event: { table: "master/quest/event/hard_multi_event.orderedmap", start: 23, end: 24 },
    raid_event: { table: "master/quest/event/raid_event.orderedmap", start: 22, end: 23 },
    ranking_event: { table: "master/quest/event/ranking_event.orderedmap", start: 18, end: 19 },
    rush_event: { table: "master/quest/event/rush_event.orderedmap", start: 15, end: 16 },
    gacha: { table: "master/gacha/gacha.orderedmap", start: 29, end: 30 },
    pass_card_event: { table: "master/pass_card/pass_card_event.orderedmap", start: 8, end: 9 },
}

function mapCnInstant(ms, from, to) {
    if (ms <= from.start) return to.start + (ms - from.start)
    if (ms >= from.end) return to.end + (ms - from.end)
    const span = from.end - from.start
    return to.start + Math.floor((ms - from.start) * (to.end - to.start) / span / 1000) * 1000
}
const { build } = require("./build_cn_patch.cjs")

const ROOT = path.join(__dirname, "..")
const CN_DIR = require("./cn_archives.cjs").cnDir()
const TRANSLATED = process.argv[2] ?? require("./cn_archives.cjs").cnTextDir()
const { cdnDir, dataDir } = require("./cn_archives.cjs")
const { scheduleFingerprint } = require("./schedule_fingerprint.cjs")
const ES = require("./enemy_scaling.cjs")
// the banners that take the general tickets instead of their own (scripts/gen_cn_gacha_tickets.cjs)
const GENERAL_TICKET_BANNERS = new Set(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "assets", "cn_general_ticket_banners.json"), "utf8")).banners)
const GO = require("./gacha_odds.cjs")
const { uploadPath: fileOf } = require("./cdn_hash.cjs")
// CN's real calendar (assets/cn_calendar_dates.json): applied to every table first, and its tables always ship
const CAL = require("./cn_calendar.cjs")
// story scripts CN's own files cut short, shipped as global's complete English copies (assets/cn_story_fixes)
const STORY_FIXES_DIR = path.join(__dirname, "..", "assets", "cn_story_fixes")
// cells still in Japanese (events CN never ran), with their English: global's (scripts/gen_cn_jp_text_fixes.cjs ->
// assets/cn_jp_text_fixes.json) and our own where global never had the text (the Black Clover collab:
// assets/cn_jp_translations.json). stored path -> row key -> column -> [Japanese, English]; a cell changes only while it
// still holds that Japanese
const JP_TEXT_FIXES = (() => {
    const out = {}
    for (const name of ["cn_jp_text_fixes.json", "cn_jp_translations.json"]) {
        let tables = {}
        try { tables = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "assets", name), "utf8")).tables } catch { }
        for (const [file, rows] of Object.entries(tables)) for (const [key, cells] of Object.entries(rows)) Object.assign(((out[file] ??= {})[key] ??= {}), cells)
    }
    return out
})()
const STORY_FIXES = (() => { try { return JSON.parse(fs.readFileSync(path.join(STORY_FIXES_DIR, "index.json"), "utf8")).files } catch { return {} } })()
// ...and complete in Chinese for the game in Chinese (assets/cn_story_fixes_zh, 晓之车's: scripts/gen_cn_story_fixes_zh.cjs)
const STORY_FIXES_ZH_DIR = path.join(__dirname, "..", "assets", "cn_story_fixes_zh")
const STORY_FIXES_ZH = require("./game_language.cjs").readGameLanguage(dataDir()) === "zh"
    ? (() => { try { return JSON.parse(fs.readFileSync(path.join(STORY_FIXES_ZH_DIR, "index.json"), "utf8")).files } catch { return {} } })()
    : {}
// the yearly free pull copies this update has (.database/cn_schedule_built.json): the server never sends the
// CN client a used copy it doesn't have (an unknown campaign id stops it with C8601)
const builtFreePullCopyIds = []
const PATCHES = path.join(cdnDir(), "cn_patches", "patches.json")
// CN's own copies of banners that run under their original's number (assets/cn_calendar_dates.json bannerCopies: copy -> original)
const BANNER_COPIES = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "assets", "cn_calendar_dates.json"), "utf8")).bannerCopies ?? {} } catch { return {} } })()
const OFFSET = 8 * 3600 * 1000
const DATE = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g
const parse = t => { const ms = Date.parse(t.replace(" ", "T") + "Z"); return isNaN(ms) ? null : ms - OFFSET }
const format = ms => new Date(ms + OFFSET).toISOString().slice(0, 19).replace("T", " ")
const FAR = Date.UTC(2049, 0, 1)

// every file name in the CN game files (hashed, without "production/"), to check pictures exist
const cnNames = new Set()
async function cnFiles(wanted) {
    const map = new Map()
    // a slim CN folder (scripts/gen_cn_slim.cjs, no archives): its tables and file-name list
    if (cnZips(CN_DIR).length === 0 && fs.existsSync(path.join(CN_DIR, "names.txt"))) {
        for (const name of fs.readFileSync(path.join(CN_DIR, "names.txt"), "utf8").split(/\r?\n/)) if (name) cnNames.add(name)
        for (const p of wanted) {
            const file = path.join(CN_DIR, "tables", p)
            if (fs.existsSync(file)) map.set(p, { buffer: async () => fs.readFileSync(file) })
        }
        return map
    }
    for (const z of cnZips(CN_DIR)) for (const e of (await unzipper.Open.file(z)).files) {
        cnNames.add(e.path.split("\\").join("/").replace(/^production\/[a-z_]+\//, ""))
        if (wanted.has(e.path)) map.set(e.path, e)
    }
    return map
}
// a banner page's artwork: its feature content (master/gacha/gacha_feature_content, "<banner>/<n>":
// kind 0 = an animated feature, kind 1 = a picture in column 1), else its list picture (gacha column 3)
let featureContent = null
function cnBannerHasArt(id, listPicture) {
    const rows = Object.entries(featureContent ?? {}).filter(([k]) => k.split("/")[0] === id).map(([, line]) => R.splitCsv(line))
    if (rows.some(c => c[0] === "0" && c[2])) return true
    const pictures = rows.filter(c => c[0] === "1" && c[1]).map(c => c[1])
    if (pictures.length > 0) return pictures.some(cnHasPicture)
    return !listPicture || cnHasPicture(listPicture)
}
/** Whether the CN files have a picture (logical path without ".png"). */
const cnHasPicture = logical => cnNames.has(fileOf(logical + ".png").replace(/^production\/upload\//, ""))

/**
 * The game needs a regular (everyday) login bonus open at every date: its login bonus screen stops with
 * error C2030 ("no normal bonus within its period") otherwise. CN's regular bonuses (kind 0, column 0)
 * leave a gap: "normal" ends 2020-01-01 and the next one starts 2021-11-25. Any gap between regular
 * bonuses is closed by keeping the earlier one open until the next starts (CN columns 41 open, 42 close).
 */
function fillNormalLoginBonusGaps(tree) {
    const groups = new Map()
    for (const { path: keys, leaf } of R.leaves(tree)) {
        const fields = R.splitCsv(leaf.text.replace(/\n$/, ""))
        if (fields[0] !== "0" || fields.length < 43) continue
        const g = groups.get(keys[0]) ?? { key: keys[0], start: fields[41], end: fields[42], leaves: [] }
        g.leaves.push(leaf)
        groups.set(keys[0], g)
    }
    const sorted = [...groups.values()].filter(g => parse(g.start) !== null).sort((a, b) => parse(a.start) - parse(b.start))
    for (let i = 0; i + 1 < sorted.length; i++) {
        const cur = sorted[i], next = sorted[i + 1]
        const end = parse(cur.end), nextStart = parse(next.start)
        if (end === null || nextStart === null || end + 1000 >= nextStart) continue
        const newEnd = format(nextStart - 1000)
        for (const leaf of cur.leaves) {
            const fields = R.splitCsv(leaf.text.replace(/\n$/, ""))
            fields[42] = newEnd
            R.setLeafText(leaf, fields.map(R.csvField).join(",") + (leaf.text.endsWith("\n") ? "\n" : ""))
        }
        console.log(`regular login bonus "${cur.key}" kept open until ${newEnd} (the next, "${next.key}", starts then)`)
    }
}

/**
 * A login bonus day that gives a unit shows the unit's 212x212 icon (ui/square_0), which the login bonus screen draws
 * as pixel art (6 layout units per pixel, made for 20x20 item pictures), over the whole card (normal_ny20_jan day 5,
 * Mew (New Year)), with no reward tile or frame. The day is shown as an item (column 6 kind 1) with the unit's 20x20
 * pixel sprite every update carries (ui/login_bonus_icon, scripts/gen_cn_art_fixes.cjs rule 4), so the game draws its
 * own tile and frame. Display only: the server pays the day from assets/login_bonus.json, still the unit. A day whose
 * picture isn't there is left as it is.
 */
function loginBonusUnitIcons(tree) {
    let fixes = []
    try { fixes = JSON.parse(fs.readFileSync(path.join(ROOT, "assets", "cn_art_fixes.json"), "utf8")) } catch { }
    const shipped = new Set(fixes.map(f => f.path.replace(/^production\/[a-z_]+\//, "production/upload/")))
    let changed = 0
    for (const { leaf } of R.leaves(tree)) {
        const fields = R.splitCsv(leaf.text.replace(/\n$/, ""))
        const m = fields[6] === "2" ? /^character\/([a-z0-9_]+)\/ui\/square_0$/.exec(fields[4] ?? "") : null
        if (!m || !shipped.has(fileOf(`character/${m[1]}/ui/login_bonus_icon.png`))) continue
        fields[4] = `character/${m[1]}/ui/login_bonus_icon`
        fields[6] = "1" // shown as an item: the game's own reward tile
        R.setLeafText(leaf, fields.map(R.csvField).join(",") + (leaf.text.endsWith("\n") ? "\n" : ""))
        changed++
    }
    if (changed) console.log(`Login bonus unit rewards: ${changed} day(s) shown as an item with the unit's sprite`)
}

/** Splits the pass home banner into one row per pass window (start/end of each pass, after moves). */
function passBannerWindows(trees, { banner, pass, id }) {
    const bt = trees.get(banner), pt = trees.get(pass)
    if (!bt || !pt) return
    const entry = bt.entries.find(e => e.key === id)
    if (!entry || entry.node.kind !== "leaf") return
    const fields = R.splitCsv(entry.node.text.replace(/\n$/, ""))
    const dateCols = fields.map((v, i) => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v) ? i : -1).filter(i => i >= 0)
    if (dateCols.length < 2) return
    const [startCol, endCol] = dateCols
    const windows = []
    for (const { path: keys, leaf } of R.leaves(pt)) {
        const c = R.splitCsv(leaf.text.replace(/\n$/, ""))
        if (/^\d{4}-/.test(c[8] ?? "") && /^\d{4}-/.test(c[9] ?? "")) windows.push({ pass: Number(keys[0]), start: c[8], end: c[9] })
    }
    bt.entries = bt.entries.filter(e => !(e.key === id || (e.key.startsWith(id) && e.key.length === id.length + 3)))
    windows.forEach((w, i) => {
        const f = [...fields]; f[startCol] = w.start; f[endCol] = w.end
        bt.entries.push({ key: i === 0 ? id : id + String(w.pass).padStart(3, "0"), node: { kind: "leaf", text: f.map(R.csvField).join(","), original: "" } })
    })
    bt.entries.sort((a, b) => Number(a.key) - Number(b.key))
    console.log(`pass banner: ${windows.length} window(s)`)
}

/** The game clock now (.database/server_time.json, src/lib/serverClock.ts), else real time. */
function gameNowMs() {
    try {
        const clock = JSON.parse(fs.readFileSync(path.join(dataDir(), "server_time.json"), "utf8"))
        if (typeof clock.serverMs === "number") return clock.pinned || typeof clock.realMs !== "number" ? clock.serverMs : clock.serverMs + (Date.now() - clock.realMs)
    } catch { }
    return Date.now()
}

/**
 * Writes the yearly campaigns into the CN tables: a chosen login bonus gets a yearly window (its end
 * goes; CN's rows have the dates one column later than global's: 41/42 open, 43/44 yearly), a chosen
 * free pull a row for every year in the copy window listing every regular unit banner CN has, and a chosen
 * stamina/reward campaign run a copy of its rows for every year in the copy window. Global's dates (UTC) become
 * China time. Returns a summary.
 */
/**
 * The Haunt's months outside CN's 48 (src/lib/towerRotation.ts): copies of the floor sets, one per month on the
 * same loop, each with its own quest ids so the floors reset monthly. Only for the game clock's year -1 to +1 (the
 * same window as the yearly campaign copies, rebuilt when the clock leaves it): copies for every year to 2199
 * would be thousands of rows. Dates are China time, like the table's.
 */
function addTowerCopies(tree) {
    const T = require("../out/lib/towerRotation.js")
    const list = tree.entries.find(e => e.key === "1")?.node
    if (!list || list.kind !== "map") return "The Haunt: no floor list, no copies"
    const rows = new Map(list.entries.filter(e => e.node.kind === "leaf").map(e => [Number(R.splitCsv(e.node.text.replace(/\n$/, ""))[0]), e.node.text]))
    const gameYear = new Date(gameNowMs()).getUTCFullYear()
    const pad = n => String(n).padStart(2, "0")
    let months = 0
    for (let year = gameYear - 1; year <= gameYear + 1; year++) for (let month = 1; month <= 12; month++) {
        if (!T.isTowerCopyMonth(year, month)) continue
        const set = T.towerSetForMonth(year, month)
        const next = month === 12 ? [year + 1, 1] : [year, month + 1]
        const first = year === T.TOWER_FIRST_MONTH.year && month === T.TOWER_FIRST_MONTH.month
        const start = `${year}-${pad(month)}-12 ${first ? "12:00:00" : "05:00:00"}`
        const end = `${next[0]}-${pad(next[1])}-12 04:59:59`
        for (let floor = 1; floor <= 10; floor++) {
            const text = rows.get(T.towerQuestId(set, floor))
            if (!text) continue
            const lines = R.splitCsvLines(text.replace(/\n$/, "")), c = R.splitCsv(lines[0])
            c[0] = String(T.towerCopyQuestId(year, month, floor))
            c[5] = start
            c[6] = end
            // the floor before it is the copy's own floor, not CN's: column 12 is its key (what the game unlocks the
            // floor by: event 1, quest key; left as CN's key, floors 4-6 on stayed locked in copy months), column 13
            // its quest id
            const before = Number(c[13])
            if (before >= T.towerQuestId(set, 1) && before <= T.towerQuestId(set, 10)) {
                const beforeFloor = before - T.towerQuestId(set, 1) + 1
                c[13] = String(T.towerCopyQuestId(year, month, beforeFloor))
                if (/^\d+$/.test(c[12])) c[12] = String(T.towerCopyKey(year, month, beforeFloor))
            }
            lines[0] = c.map(R.csvField).join(",")
            // the game takes the quest id from the key (1000 + key), so the key is fixed per month and floor
            list.entries.push({ key: String(T.towerCopyKey(year, month, floor)), node: { kind: "leaf", text: lines.join("\n") + (text.endsWith("\n") ? "\n" : ""), original: "" } })
        }
        months++
    }
    if (months > 0) { list.entries.sort((a, b) => Number(a.key) - Number(b.key)); list.dirty = true }
    return `The Haunt: ${months} month(s) of floor copies for ${gameYear - 1}-${gameYear + 1}`
}

function applyYearlyCampaigns(trees, files, cnWindows = {}) {
    const C = require("../out/lib/campaignSchedule.js")
    const read = file => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"))
    // Copies only for the game clock's year -1 to +1 (last year: runs over New Year; next year: ready before the year changes). The CN client scans every
    // stamina/reward campaign row for every event banner it shows, so copies up to 2099 (17,000+ rows)
    // froze the Events screen for ~20 s. The server rebuilds this update when the game clock leaves the
    // window (src/nya/eventSchedule.ts checkCnCopyWindow), using .database/cn_copy_window.json.
    const gameYear = new Date(gameNowMs()).getUTCFullYear()
    const window = { from: gameYear - 1, until: gameYear + 1 }
    const inWindow = w => w.year >= window.from && w.year <= window.until
    fs.writeFileSync(path.join(dataDir(), "cn_copy_window.json"), JSON.stringify(window))
    const scheduleFile = path.join(dataDir(), "campaign_schedule.json")
    const runTables = { reward: read("assets/reward_campaign.json").campaigns, stamina: read("assets/stamina_campaign.json").campaigns }
    const runs = { reward: C.campaignRuns(runTables.reward), stamina: C.campaignRuns(runTables.stamina) }
    const known = { reward: runs.reward.map(r => r.key), stamina: runs.stamina.map(r => r.key) }
    const { schedule: chosen } = C.parseCampaignSchedule(fs.existsSync(scheduleFile) ? JSON.parse(fs.readFileSync(scheduleFile, "utf8")) : {}, known)
    const seasonal = read("assets/seasonal_campaigns.json")
    const cnOwn = read("assets/campaigns_cn.json")
    // the CN game runs the shared campaigns on CN's own dates (cnWindows), so their copies come from those
    // (src/nya/campaignSchedule.ts gives the CN client the same copies); the chosen runs are named by global's keys
    const allPulls = [...seasonal.freePulls.map(p => C.withCnDates(p, cnWindows[`freePull:${p.id}`])), ...cnOwn.freePulls]
    const cnRuns = {}
    for (const kind of ["reward", "stamina"]) cnRuns[kind] = C.campaignRuns(runTables[kind].map(row => C.withCnDates(row, cnWindows[`${kind}:${row.id}`])))
    const cnRunOf = (kind, run) => cnRuns[kind].find(r => r.ids.includes(run.ids[0])) ?? run
    const toCn = text => { const ms = Date.parse(String(text).replace(" ", "T") + "Z"); return isNaN(ms) ? text : format(ms) }
    let login = 0, pulls = 0, runRows = 0

    const loginTree = trees.get(files.login)
    // picked ones that overlap: only the longer repeats (the server makes the same choice), on the dates the
    // CN table has (CN's own, or moved by the event schedule)
    const firstDays = new Map(loginTree ? R.leaves(loginTree).filter(l => l.path[1] === "1").map(l => [l.path[0], R.splitCsv(l.leaf.text.replace(/\n$/, ""))]) : [])
    const loginKept = C.yearlyLoginBonusesKept(chosen.yearlyLoginBonuses.flatMap(id => {
        const f = firstDays.get(id)
        return f && f.length >= 45 && parse(f[41] ?? "") !== null && parse(f[42] ?? "") !== null ? [{ key: id, start: f[41], end: f[42] }] : []
    }), parse)
    if (loginTree) for (const { path: keys, leaf } of R.leaves(loginTree)) {
        if (!loginKept.has(keys[0])) continue
        const fields = R.splitCsv(leaf.text.replace(/\n$/, ""))
        const columns = fields.length >= 45 ? C.yearlyLoginColumns(fields[41], fields[42]) : null
        if (columns === null) { console.log(`yearly login bonus ${keys.join("/")}: its dates can't be made yearly`); continue }
        fields[42] = "(None)"
        fields[43] = columns.yearlyFrom
        fields[44] = columns.yearlyUntil
        R.setLeafText(leaf, fields.map(R.csvField).join(",") + (leaf.text.endsWith("\n") ? "\n" : ""))
        login++
    }

    const pullTree = trees.get(files.freePull)
    const gachaTree = trees.get(fileOf("master/gacha/gacha.orderedmap"))
    if (pullTree && chosen.yearlyFreePulls.length > 0) {
        const cnBanners = new Set(gachaTree ? R.leaves(gachaTree).map(l => l.path[0]) : [])
        const gachas = read("assets/gacha.json")
        const banners = Object.entries(gachas).filter(([id, g]) => C.isFreePullBanner(g) && (cnBanners.size === 0 || cnBanners.has(id))).map(([id]) => Number(id)).sort((a, b) => a - b)
        const names = new Map(R.leaves(pullTree).map(l => [l.path.join("/"), R.splitCsv(l.leaf.text.replace(/\n$/, ""))[1]]))
        // no two copies at once: the longer campaign keeps a year (the server makes the same choice)
        const kept = C.keepLongerOnOverlap(chosen.yearlyFreePulls.flatMap(id => {
            const original = allPulls.find(c => c.id === id)
            return original ? [{ key: id, length: C.runLength(original, C.parseUtcText), copies: C.freePullCopies(original, allPulls) }] : []
        }), C.parseUtcText)
        for (const id of chosen.yearlyFreePulls) {
            const original = allPulls.find(c => c.id === id)
            if (!original) continue
            const cnOnly = !seasonal.freePulls.some(c => c.id === id)
            for (const found of (kept.get(id) ?? []).filter(c => c.year <= window.until).filter(inWindow)) {
                const copy = cnOnly ? { ...found, id: C.cnFreePullCopyId(found.year, found.originalId) } : found
                const row = C.freePullCopyRow({ ...original, name: names.get(String(id)) ?? original.name }, { ...copy, start: toCn(copy.start), end: toCn(copy.end) }, banners)
                pullTree.entries.push({ key: String(copy.id), node: { kind: "leaf", text: row, original: "" } })
                builtFreePullCopyIds.push(copy.id)
                pulls++
            }
        }
        if (pulls > 0) pullTree.entries.sort((a, b) => Number(a.key) - Number(b.key))
    }

    for (const kind of ["reward", "stamina"]) {
        const tree = trees.get(files[kind])
        if (!tree) continue
        const added = []
        const keys = kind === "reward" ? chosen.yearlyRewardRuns : chosen.yearlyStaminaRuns
        // no two copies at once: the longer run keeps a year (the server makes the same choice)
        const kept = C.keepLongerOnOverlap(keys.flatMap(key => {
            const run = runs[kind].find(r => r.key === key)
            if (!run) return []
            const own = cnRunOf(kind, run)
            return [{ key, length: C.runLength(own, C.parseUtcText), copies: C.runCopies(own, cnRuns[kind]) }]
        }), C.parseUtcText)
        for (const key of keys) {
            const run = runs[kind].find(r => r.key === key)
            if (!run) continue
            for (const copyWindow of (kept.get(key) ?? []).filter(c => c.year <= window.until).filter(inWindow)) for (const id of run.ids) {
                const entry = tree.entries.find(e => e.key === String(id))
                if (!entry || entry.node.kind !== "leaf") continue
                const fields = R.splitCsv(entry.node.text.replace(/\n$/, ""))
                fields[1] = toCn(copyWindow.start)
                fields[2] = toCn(copyWindow.end)
                const index = runTables[kind].findIndex(row => row.id === id)
                added.push({ key: String(C.campaignCopyId(copyWindow.year, index)), node: { kind: "leaf", text: fields.map(R.csvField).join(","), original: "" } })
            }
        }
        if (added.length > 0) {
            tree.entries.push(...added)
            tree.entries.sort((a, b) => Number(a.key) - Number(b.key))
            runRows += added.length
        }
    }
    return `${login} yearly login bonus rows, ${pulls} free pull copies, ${runRows} stamina/reward campaign copies`
}

/**
 * Replaces rows of a table (assets/kit_dates.json stages, unit changes): row key ("/"-joined path) -> the whole
 * row's text, or { cols: { <index>: value } } for some columns of its first line. Returns how many were found.
 */
function replaceRows(tree, wanted) {
    let set = 0
    for (const { path: keys, leaf } of R.leaves(tree)) {
        const row = wanted.get(keys.join("/"))
        if (row === undefined) continue
        const end = leaf.text.endsWith("\n") ? "\n" : ""
        if (typeof row === "string") R.setLeafText(leaf, row.replace(/\n$/, "") + end)
        else {
            const lines = R.splitCsvLines(leaf.text.replace(/\n$/, "")), cols = R.splitCsv(lines[0])
            for (const [i, v] of Object.entries(row.cols ?? {})) cols[+i] = String(v)
            lines[0] = cols.map(R.csvField).join(",")
            R.setLeafText(leaf, lines.join("\n") + end)
        }
        set++
    }
    return set
}

async function main() {
    // the schedules this update is built from (compared by the server at start, src/nya/eventSchedule.ts)
    const fingerprint = scheduleFingerprint(dataDir())
    const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, "assets", "event_catalog.json"), "utf8"))
    // plus the events only CN has (scripts/gen_event_catalog.cjs --cn)
    const cnCatalogFile = path.join(ROOT, "assets", "event_catalog_cn.json")
    const clashes = new Set()
    if (fs.existsSync(cnCatalogFile)) {
        const cnCatalog = JSON.parse(fs.readFileSync(cnCatalogFile, "utf8"))
        const known = new Set(catalog.events.map(e => e.key))
        // an event both games have moves CN's own rows: CN added rows of its own (missions, shop items, home
        // banners...), and some of global's row numbers are another event's rows in CN's files
        const sharedRows = cnCatalog.sharedRows ?? {}
        for (const e of catalog.events) if (sharedRows[e.key]) e.rows = sharedRows[e.key]
        // global's events whose number is a different event in CN: left out here (CN's has a key of its own)
        for (const key of cnCatalog.clashes ?? []) clashes.add(key)
        catalog.events = catalog.events.filter(e => !clashes.has(e.key))
        catalog.events.push(...cnCatalog.events.filter(e => !known.has(e.key)))
        catalog.tables = { ...cnCatalog.tables, ...catalog.tables }
    }
    const scheduleFile = path.join(dataDir(), "event_schedule.json")
    const raw = fs.existsSync(scheduleFile) ? JSON.parse(fs.readFileSync(scheduleFile, "utf8")) : { entries: [] }
    if (Array.isArray(raw.entries)) raw.entries = raw.entries.filter(e => !clashes.has(e?.key))
    const { schedule } = parseSchedule(raw, catalog)
    const { moves } = planRowMoves(catalog, schedule)
    // the banner rows the schedule moves (a banner without art is still moved when it's on the schedule)
    const GACHA_FILE = fileOf("master/gacha/gacha.orderedmap")
    const movedGacha = new Set([...moves.keys()].filter(k => k.startsWith(GACHA_FILE + "#")).map(k => k.slice(GACHA_FILE.length + 1)))

    // every file the schedule can touch, from the newest translated copy (else CN's own)
    // tables CN closed on its shutdown day (2025-08-14 23:59:59, China time) that global keeps open:
    // their rows ending then are kept open (2199-12-31), so e.g. the Star Sliver exchange isn't empty
    // ...and what CN's last update (2025-06-26) made permanent until the shutdown, which the CN fork these dates come
    // from keeps open too: raid 7's quests and missions, the two constant boss events (Cross Blue, the Uma Musume
    // collab) and their quests, their news pages, a tutorial. (The constant Haniwa Carnival and Grand Gauntlet and
    // CN's last 8 banners the fork doesn't keep, so they still close then; the dashboard can move them.)
    const EOS_TABLES = ["master/shop/star_crumb_exchange.orderedmap", "master/quest/event/raid_event_quest.orderedmap",
        "master/mission/event_mission.orderedmap", "master/quest/event/advent_event.orderedmap",
        "master/quest/event/advent_event_quest.orderedmap", "master/feature_banner/feature_announcement.orderedmap",
        "master/tutorial/triggered_tutorial.orderedmap"].map(fileOf)
    // Permanent Events-tab dungeons whose CN dates leave a hole (the early rows are JP's schedule):
    // - element dungeons: the weekday rotation rows ended in 2018 and the every-element rows only open
    //   2020-01-15, so a save starting 2019-12-01 had none; the every-element rows open from 2001 instead
    //   (until 2022-05-31 as before, when the combined dungeon takes over)
    // - The Haunt (2022-05-12 to 2026-05-12 04:59:59, China time) opens on CN's own date and stays
    //   open (2199-12-31). Its floors change monthly: 48 sets of 10 quests, each with its own month. The months
    //   outside CN's get copies that carry on the same monthly loop (addTowerCopies, src/lib/towerRotation.ts).
    // the pop-up dialog table (its logical name isn't known; this is its stored path) and the dates that hide a row
    const GUIDE_DIALOGS = "production/upload/f3/5dbdf5b3c941d0a975bd5eabb5652fa411ebf9"
    // the Trials' rank rewards the server pays (global's, scripts/gen_ranking.cjs)
    const RANKING_GLOBAL = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "assets", "ranking_event.json"), "utf8")) } catch { return {} } })()
    const HIDDEN = ["2000-01-01 00:00:00", "2000-01-01 00:00:01"]
    // a unit banner without art: a week in 2011, before any save starts
    const NO_ART_DATES = ["2011-01-01 12:00:00", "2011-01-08 11:59:59"]
    const worldStoryStart = new Map() // world story event id -> its first date (filled when tables load)
    const cnMs = text => Date.parse(text.replace(" ", "T") + "Z")
    const cnText = ms => new Date(ms).toISOString().slice(0, 19).replace("T", " ")
    const hideBannerWithoutPicture = c => {
        const i = c.findIndex(v => /^dynamic\/home_banner\/[a-z0-9_\/]*[a-z0-9]$/.test(v))
        if (i < 0 || cnHasPicture(c[i]) || c[i + 2] === HIDDEN[0]) return false
        c[i + 1] = "0"; c[i + 2] = HIDDEN[0]; c[i + 3] = HIDDEN[1]
        return true
    }
    const TOWER_QUESTS = fileOf("master/quest/event/tower_dungeon_event_quest.orderedmap")
    // UI text pieces whose English template doesn't parse (global's own text, kept by the translation), which crashed
    // the game wherever it showed them (U_f72d75 "Unclosed 'else'" on the team screen with Megumin, whose ability
    // uses the "...level is N or less" piece): key -> [broken part, fixed part]
    const TEXT_FIXES = {
        ability_description_during_trigger_kind_accumulation_unique_condition_low: ["doesn't have::end:: ::condition::::if", "doesn't have::end:: ::condition::::end::::if"],
        ability_description_during_trigger_kind_multiball_count_high_detail: [", :if isFirst::", ", ::if isFirst::"],
        field_cancel_trigger_kind_multiball_appear: ["::if has_constraint::  ::constraint:::end:: summon(s)", "::if has_constraint::::constraint:: ::end::summon(s)"],
        field_cancel_trigger_kind_multiball_remove: ["::if has_constraint:: ::constraint::'s:end:: multiballs", "::if has_constraint::::constraint::'s ::end::multiballs"],
        ability_description_instant_trigger_kind_same_element_member: ["::if once::::if is_max::::else::or more:: units", "::if once::::if is_max::::else:: or more::end::::else::::end:: units"],
        // global's own text for these two was still Japanese ("3秒後に", "…の「X」を消去"): English in its place
        ability_description_delay: ["::delay::&nbsp;秒後に::end::", "after ::delay::&nbsp;second(s) ::end::"],
        ability_description_instant_content_delete_unique_condition: ["::if !withoutTarget::::target::の::end::「::name::」を消去", "remove 「::name::」::if !withoutTarget:: from ::target::::end::"],
    }
    const UI_TEXT = "production/upload/d6/88e4a5f7d84cc422357cc8acbdb72817bc8670"
    // campaign mission groups take their missions' window when CN's calendar moved the missions but not the group
    // (scripts/cn_campaign_windows.cjs): filled from the mission table before the tables are written
    const CW = require("./cn_campaign_windows.cjs")
    // ways into the promo mission groups (scripts/cn_promo_entries.cjs): carousel banners, the Events badge, no home icon
    const PROMO = require("./cn_promo_entries.cjs")
    const SECONDARY_BANNERS = fileOf("master/feature_banner/feature_banner_secondary.orderedmap")
    const CAMPAIGN_GROUPS = fileOf("master/reward/event/collect_item_event.orderedmap")
    const CAMPAIGN_MISSIONS = fileOf("master/mission/collect_item_event_mission.orderedmap")
    let campaignWindows = {}
    // each campaign group's window as shipped ({ from, until, close: the exchange's end }), for its pop-ups
    let campaignGroupWindows = {}
    const DATE_CELL = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/
    const NAME_FIXES = require("./cn_name_fixes.cjs")
    const DUNGEON_FIXES = {
        // event names the translation took from another event (scripts/cn_name_fixes.cjs)
        ...Object.fromEntries(Object.entries(NAME_FIXES).map(([table, rows]) => [fileOf(table), (key, c) => {
            const fix = rows[key]
            if (!fix || c[fix[0]] !== fix[1]) return false
            c[fix[0]] = fix[2]
            return true
        }])),
        [UI_TEXT]: (key, c) => {
            // CN turned off the voices of 12 units by string id (character_voice_exclude, "ruin_girl|...|dragon_slayer|
            // berserker": Nephtim, Azel, ...), though their voice files are in the game: their lines said "This unit has
            // no voice lines" (GlobalLogic.noPlayVoice: any voice path containing a listed part). The list can't be
            // left empty (an empty part is in every path, which would silence every unit), so it gets a part no path has.
            if (key === "character_voice_exclude") {
                const none = "no-voice-is-excluded"
                if (c[0] === none) return false
                c[0] = none
                return true
            }
            const fix = TEXT_FIXES[key]
            let changed = false
            if (fix && typeof c[0] === "string" && c[0].includes(fix[0])) { c[0] = c[0].replace(fix[0], fix[1]); changed = true }
            const problem = templateProblem(c[0])
            if (problem) console.log(`UI text ${key}: template still broken (${problem}): ${c[0].slice(0, 120)}`)
            return changed
        },
        [CAMPAIGN_GROUPS]: (key, c) => {
            const promo = PROMO.fixGroup(key, c)
            const window = CW.alignedWindow(c[20], c[21], campaignWindows[key])
            if (!window) return promo
            c[20] = window[0]; c[21] = window[1]
            return true
        },
        // two "answer a help request" missions for boss event 2 (Inferno Dragon) kept JP's 2020 run: on CN's first run
        [fileOf("master/mission/regular_mission.orderedmap")]: (key, c) => {
            if (key !== "88" && key !== "89") return false
            let changed = false
            for (let i = 0; i < c.length; i++) {
                if (c[i] === "2020-02-15 12:00:00") { c[i] = "2021-12-30 12:00:00"; changed = true }
                else if (c[i] === "2020-02-29 11:59:59") { c[i] = "2022-01-13 11:59:59"; changed = true }
            }
            return changed
        },
        [fileOf("master/quest/event/daily_week_event.orderedmap")]: (key, c) => {
            if (c[0].endsWith("_campaign") && c[16] === "2020-01-15 12:00:00") { c[16] = "2001-01-01 05:00:00"; return true }
            return false
        },
        // ...and their quests too (the every-element events 13-18, their levels 1-5; level 6, added 2020-08-13, keeps
        // its date): opened from 2020-01-15, a save before then saw the event with no quests in it
        [fileOf("master/quest/event/daily_week_event_quest.orderedmap")]: (key, c) => {
            const event = Number(key.split("/")[0])
            if (event >= 13 && event <= 18 && c[4] === "2020-01-15 12:00:00") { c[4] = "2001-01-01 05:00:00"; return true }
            return false
        },
        [fileOf("master/quest/event/tower_dungeon_event.orderedmap")]: (key, c) => {
            let changed = false
            for (let i = 0; i < c.length; i++) if (c[i] === "2026-05-12 04:59:59") { c[i] = "2199-12-31 23:59:59"; changed = true }
            return changed
        },
        // two Launch Gala banners at once (1 and 61): see the end of this fix.
        // Armament portals (equipment odds in columns 22-24) whose ticket deadline (column 31) is after their
        // pull window's end (column 30) stay listed and take ticket pulls after the end, but the client only
        // loads armament rates for portals before their end, so such a pull's result crashed (C8013 "...
        // gacha_odds/normal_equipment_3 ... not loaded"). Their ticket deadline is set to their end.
        [fileOf("master/gacha/gacha.orderedmap")]: (key, c) => {
            const date = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/
            let changed = false
            // a unit banner (character lineup, column 14) whose list picture (column 3) the CN files don't have shows
            // a blank banner and a stray preview in the game: dated 2011 so it never comes up by itself (the
            // dashboard labels it); moved on the Summons tab, it keeps the dates it was given there
            if (c[14] && c[14] !== "(None)" && c[3] && !cnHasPicture(c[3]) && !movedGacha.has(key) && date.test(c[29] ?? "") && c[29] > NO_ART_DATES[1]) {
                c[29] = NO_ART_DATES[0]; c[30] = NO_ART_DATES[1]
                if (date.test(c[31] ?? "")) c[31] = NO_ART_DATES[1]
                changed = true
            }
            if (c[22] && c[22] !== "(None)" && !(c[14] && c[14] !== "(None)") && date.test(c[30] ?? "") && date.test(c[31] ?? "") && c[31] > c[30]) {
                c[31] = c[30]
                changed = true
            }
            // Armament portals with column 44 (freemium_guarantee_available) false show no Exchange button, and the
            // client then keeps their armament rates loaded only by chance (e.g. a featured list), yet the pull
            // result screen reads them for the exchange points: C8013 "gacha_odds/... not loaded" (e.g. 5008 and
            // the JP-era 3, normal_equipment_3). Set true: their rates stay loaded and the Exchange button shows
            // (the server has /gacha/exchange_equipment).
            if (c[22] && c[22] !== "(None)" && !(c[14] && c[14] !== "(None)") && c[44] === "false") { c[44] = "true"; changed = true }
            // the old unit and armament banners' own tickets cleared: the client offers the general tickets (999001/999003,
            // 999004/999005) only on banners without their own and with their general-ticket column on (a unit banner's 20,
            // an armament banner's 26: off on most 2019-2020 ones, on for the later ones that showed the general tickets), and flag 32 on
            // (CN leaves it off on a few, e.g. banner 3); /load turns a save's own tickets for them into general ones (assets/
            // cn_general_ticket_banners.json, scripts/gen_cn_gacha_tickets.cjs; Launch Gala keeps its own)
            const unitBanner = c[14] && c[14] !== "(None)"
            const generalColumn = unitBanner ? 20 : 26
            if (GENERAL_TICKET_BANNERS.has(Number(key.split("/")[0])) && (c[27] !== "(None)" || c[28] !== "(None)" || c[32] !== "true" || c[generalColumn] !== "true")) {
                c[27] = "(None)"; c[28] = "(None)"; c[32] = "true"; c[generalColumn] = "true"
                changed = true
            }
            // 61 (newnormal_1) is the same Launch Gala as 1 (normal_1, same picture), open from 2011 to CN's 2021-11-04.
            // On CN's calendar (scripts/cn_calendar.cjs) 1 runs CN's own launch dates, the paid test 2021-08-17 to
            // 2021-11-04, so 61 would be a second copy beside it: it opens at its own end instead (never shows)
            if (key !== "61" || c[0] !== "newnormal_1") return changed
            if (c[29] === "2011-12-24 12:00:00" && /^\d{4}-/.test(c[30] ?? "")) { c[29] = c[30]; return true }
            return changed
        },
        // login announcements ("TAP SCREEN" pages) and pop-up dialogs whose picture is in neither the CN files
        // nor StarPoint's patches (scripts/gen_cn_art_fill.cjs adds global's) show blank: hidden (dates in 2000)
        [fileOf("master/feature_banner/feature_announcement.orderedmap")]: (key, c) => {
            if (!c[1] || c[1] === "(None)" || cnHasPicture(c[1]) || c[2] === HIDDEN[0]) return false
            c[2] = HIDDEN[0]; c[3] = HIDDEN[1]
            return true
        },
        // home banners too (their picture column, then show kind, start, end): a picture found nowhere hides the banner
        // (names ending in "_" are completed by the client, left alone)
        // a world story event's banner (link kind 6, event id in column 15) whose dates (column 27) aren't its
        // event's (CN copied JP's: e.g. Cyberpunk's banner 100100 carries Fake Princess's dates; reruns keep the
        // first run's) is moved to start with its event, keeping its own steps (prequel, sequel, end)
        [fileOf("master/feature_banner/feature_banner.orderedmap")]: (key, c) => {
            let changed = false
            const start = c[14] === "6" ? worldStoryStart.get(c[15]) : undefined
            const dates = (c[27] ?? "").split(",")
            if (start && /^\d{4}-/.test(dates[0]) && dates[0] !== start) {
                const shift = cnMs(start) - cnMs(dates[0])
                c[27] = dates.map(d => /^\d{4}-/.test(d) ? cnText(cnMs(d) + shift) : d).join(",")
                changed = true
            }
            return hideBannerWithoutPicture(c) || changed
        },
        [SECONDARY_BANNERS]: (key, c) => { const linked = PROMO.fixBanner(key, c); return hideBannerWithoutPicture(c) || linked },
        // Trials 2-5 (Light, Wind, Thunder, Fire): CN cut their rank rewards to one ★5 ingot per tier, global gives a
        // title, 5-50 Pu Lilie medals, beads and the ingot, as for Trial by Water. The server pays global's
        // (assets/ranking_event.json), so the game's Rewards list showed less than it paid (a player's report,
        // 2026-12-17; the user chose global's). Their rows are rebuilt from the same data, in CN's layout: slots of
        // (kind, id, amount) from column 3, CN's title kind 7 (global 6), empty slots "(None)", "", "(None)".
        [fileOf("master/quest/event/ranking_event_ranking_reward.orderedmap")]: (key, c) => {
            if (!["2", "3", "4", "5"].includes(key)) return false
            const tier = RANKING_GLOBAL.events?.[key]?.tiers?.find(t => String(t.id) === c[0])
            if (!tier) return false
            const slots = tier.rewards.map(r => [r.kind === 6 ? "7" : String(r.kind), r.id === undefined ? "" : String(r.id), String(r.amount)])
            const SLOTS = Math.floor((c.length - 3) / 3)
            if (slots.length > SLOTS) return false
            const rebuilt = [...c.slice(0, 3), ...slots.flat(), ...Array.from({ length: SLOTS - slots.length }, () => ["(None)", "", "(None)"]).flat(), ...c.slice(3 + SLOTS * 3)]
            if (rebuilt.join(",") === c.join(",")) return false
            c.splice(0, c.length, ...rebuilt)
            return true
        },
        [GUIDE_DIALOGS]: (key, c) => {
            const i = c.findIndex(v => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v))
            if (i < 0 || c[i] === HIDDEN[0]) return false
            // a Treasure Hunt's "ending soon" pop-up (link kind 3, its group in column 14) that kept JP's dates while
            // CN's calendar runs the group a year or more later (12 of them, e.g. Treasure Hunt 14: pop-up 2022-03-24,
            // event 2023-12-07): it came up at login and led to a closed hunt with an empty exchange. It now ends when
            // its group's missions end, keeping its own length (not before the group opens).
            let moved = false
            const group = c[10] === "3" ? campaignGroupWindows[c[14]] : undefined
            if (group && DATE_CELL.test(c[i + 1]) && (c[i + 1] < group.from || c[i] > group.close)) {
                const end = cnMs(group.until), start = Math.max(cnMs(group.from), end - (cnMs(c[i + 1]) - cnMs(c[i])))
                c[i] = cnText(start); c[i + 1] = cnText(end)
                moved = true
            }
            if (c[3] && c[3] !== "(None)" && cnHasPicture(c[3])) return moved
            c[i] = HIDDEN[0]; c[i + 1] = HIDDEN[1]
            return true
        },
    }
    // the yearly campaigns (dashboard Campaigns tab) are written in these, every time
    const CAMPAIGN_TABLES = {
        login: fileOf("master/bonus/login_bonus.orderedmap"),
        freePull: fileOf("master/gacha/gacha_campaign.orderedmap"),
        reward: fileOf("master/campaign/reward_campaign.orderedmap"),
        stamina: fileOf("master/campaign/stamina_campaign.orderedmap"),
    }
    // the home "Way of Practice" banner (feature_banner_secondary 20016) runs 2024-2099 in CN, which had a
    // pass every month; here it gets one row per pass window, so it's only up while a pass is (C25000 otherwise)
    const PASS_BANNER = { banner: fileOf("master/feature_banner/feature_banner_secondary.orderedmap"), pass: fileOf("master/pass_card/pass_card_event.orderedmap"), id: "20016" }
    // Unit kits before a balance change (assets/kit_dates.json, scripts/kit_dates.cjs): until a stage's date
    // on the game clock its rows ship instead of the game's own. The tables are shipped whenever the file
    // exists, so a later update puts the game's own rows back. A stage with a far "until" (e.g. 2199) is a
    // lasting change to an existing unit (docs/CUSTOM_UNITS.md, "Changing an existing unit"). Tables are named by
    // logical name or by stored path (upload/xx/..., for tables without a known name, e.g. character_status).
    const CU = require("./custom_units.cjs")
    const KIT = require("./kit_dates.cjs")
    const kits = KIT.readKits(path.join(ROOT, "assets", "kit_dates.json"))
    const kitRows = new Map() // file -> Map(row key -> old text or column patch)
    const kitTables = new Set()
    const kitNow = gameNowMs()
    for (const [unit, stages] of kits ?? []) {
        for (const stage of stages) for (const ref of Object.keys(stage.rows)) kitTables.add(CU.tableFile(ref.slice(0, ref.indexOf("#"))))
        const stage = KIT.activeStages(new Map([[unit, stages]]), kitNow).get(unit)
        if (stage === null) continue
        for (const [ref, text] of Object.entries(stage.rows)) {
            const file = CU.tableFile(ref.slice(0, ref.indexOf("#")))
            if (!kitRows.has(file)) kitRows.set(file, new Map())
            kitRows.get(file).set(ref.slice(ref.indexOf("#") + 1), text)
        }
    }
    const kitState = KIT.kitState(kits, kitNow)
    // Changes to existing units (<custom units folder>/changes/*.json, docs/CUSTOM_UNITS.md): always, on top of the
    // game's rows and of any kit stage above
    const changes = CU.readUnitChanges()
    for (const p of changes.problems) console.log(`Unit change skipped: ${p}`)
    // Enemy strength (dashboard, scripts/enemy_scaling.cjs): every enemy's HP and attack multiplied
    const enemy = ES.readEnemyScaling(dataDir())
    const enemyTables = ES.isDefault(enemy) ? [] : ES.TABLES.map(fileOf)
    // Summon rates (dashboard, scripts/gacha_odds.cjs): the Rates screen's rarity tables show the rates the server draws
    const gachaRates = GO.readGachaRates(dataDir())
    const rateFiles = GO.isDefault(gachaRates) ? new Map() : new Map(GO.TABLES.map(t => [fileOf(t), t]))
    // tables the last build changed ship once more, so a change taken away goes back to the game's own rows
    const lastChanged = (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir(), "cn_schedule_built.json"), "utf8")).changedTables ?? [] } catch { return [] } })()
    // The CN client opens each unit's Mana Board 2 from a date in this table ("<unit>": "<from>,<until>") and
    // the game clock. A unit a save already has on board 2 (.database/cn_mb2_in_use.json, written by the
    // server before each build) crashes its board screen (F1009) while that date is ahead of the clock, so
    // its board 2 is kept open. The dates are also saved for the server, to rebuild when the clock goes back.
    // (its logical name isn't known; this is its stored path, found by the unit -> date rows matching each
    // unit's "finish Mana Board 2" title mission)
    const MB2_OPEN = "production/upload/bc/0bc800f482670f3ec8a7f2fee9b9deeeca3a04"
    const mb2InUse = new Set((() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir(), "cn_mb2_in_use.json"), "utf8")).map(String) } catch { return [] } })())
    // Custom units (assets/custom_units/*.json, scripts/custom_units.cjs, docs/CUSTOM_UNITS.md): their rows are
    // added to every table they touch, and those tables always ship, so a rebuild never drops a unit a save has
    // (C8601). The unit's own files (art, voices) are a separate update; a unit whose files aren't in the CN
    // files or StarPoint's updates yet is left out (the game would ask for them: "Insufficient data").
    // Items only global's game has (assets/cn_global_items.json, scripts/gen_cn_global_items.cjs): added to CN's item
    // table when it lacks them, so a save holding one (e.g. 50107 Polar Bear Cookies) doesn't stop the game (C8601)
    const globalItems = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "assets", "cn_global_items.json"), "utf8")) } catch { return null } })()
    const globalItemTable = globalItems ? fileOf(globalItems.table) : null
    // the Star Speck Exchange's English rows that belonged to other products (assets/cn_star_grain_text.json,
    // scripts/gen_cn_star_grain_text.cjs): each product's own name and description
    const starGrainText = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "assets", "cn_star_grain_text.json"), "utf8")) } catch { return null } })()
    const starGrainTable = starGrainText ? fileOf(starGrainText.table) : null
    // event shop rows whose English belonged to another item (assets/cn_event_shop_text.json,
    // scripts/gen_cn_event_shop_text.cjs: A Not-So-Silent Night's shop showed "Sleighbell Buckler" on its tickets)
    const eventShopText = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "assets", "cn_event_shop_text.json"), "utf8")) } catch { return null } })()
    const eventShopTextTable = eventShopText ? fileOf(eventShopText.table) : null
    // voice actors CN's unit text leaves blank ("--") while global names them (assets/cn_voice_actors.json; the
    // Voices screen showed "VA --" for Azel)
    const voiceActors = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "assets", "cn_voice_actors.json"), "utf8")).rows } catch { return null } })()
    const voiceActorTable = voiceActors ? fileOf("master/character/character_text.orderedmap") : null
    const custom = CU.readCustomUnits()
    for (const p of custom.problems) console.log(`Custom unit skipped: ${p}`)
    const customTables = CU.unitTables(custom.units)
    const fileList = [...new Set([...Object.keys(catalog.tables), ...EOS_TABLES, ...Object.values(CAMPAIGN_TABLES), PASS_BANNER.banner, PASS_BANNER.pass, ...(globalItemTable ? [globalItemTable] : []), ...(starGrainTable ? [starGrainTable] : []), ...(eventShopTextTable ? [eventShopTextTable] : []), ...(voiceActorTable ? [voiceActorTable] : []), ...kitTables, ...CAL.FILES, ...Object.keys(STORY_FIXES), ...Object.keys(JP_TEXT_FIXES), MB2_OPEN, TOWER_QUESTS, ...Object.keys(DUNGEON_FIXES), ...customTables, ...changes.rows.keys(), ...enemyTables, ...rateFiles.keys(), ...lastChanged])].sort()
    const featureFile = fileOf("master/gacha/gacha_feature_content.orderedmap")
    const cn = await cnFiles(new Set([...fileList, featureFile]))
    // art StarPoint's patches added (scripts/gen_cn_banner_art.cjs) counts too: their file names and
    // their newest copy of the feature table (only for this check; tables are still edited from the
    // translated/CN copies, never from an earlier schedule's output)
    let featureBuf = cn.has(featureFile) ? await cn.get(featureFile).buffer() : null
    // the files of StarPoint's updates up to the 3-part OBB's version (1.4.800), which the OBB holds: the data pack
    // leaves those updates out (scripts/build_pack.cjs OBB_VERSION), so a phone's update folder doesn't list them.
    // Without their names every unit banner whose picture came in them counted as having none and was hidden (315 on
    // a phone, the Launch Gala too). Names only (8,780), listed from the PC's updates 1.4.55-1.4.800.
    const OBB_NAMES = path.join(ROOT, "assets", "cn_obb_update_names.txt.gz")
    if (fs.existsSync(OBB_NAMES)) for (const name of require("zlib").gunzipSync(fs.readFileSync(OBB_NAMES)).toString("utf8").split("\n")) if (name) cnNames.add(name)
    if (fs.existsSync(PATCHES)) for (const p of JSON.parse(fs.readFileSync(PATCHES, "utf8"))) for (const a of p.archives) {
        const zf = path.join(path.dirname(PATCHES), a.file)
        if (!fs.existsSync(zf)) continue
        for (const e of (await unzipper.Open.file(zf)).files) {
            const name = e.path.split("\\").join("/")
            cnNames.add(name.replace(/^production\/[a-z_]+\//, ""))
            if (name === featureFile) featureBuf = await e.buffer()
        }
    }
    // CN reruns whose own summon page is wrong in CN's files: a picture CN never shipped (blank page), or another
    // banner's art (1526-1530 all show one New Faces banner's units; 1518 and 25010 the neighbouring banner's
    // picture). Each gets its original's rows (same unit pools; 25010 by name, armaments have none), whose art is in
    // CN's files. Found 2026-11-12 after a player saw a summon banner without its picture; 71 opens with "A
    // Not-So-Silent Night". Applied to the newest copy, so the art checks below and the shipped table both see it.
    // 45 and 1513 (Halloween 2020 New Faces: Dia, Falsche, Renoir, Corinna): CN's new_character_pickup_20/top files
    // hold a summer rerun's picture (swimsuit units), so they take the Halloween 2020 rerun 96's rows: the same four
    // units, CN's full-screen top art with them (global's own top is the old short strip). Found 2026-12-08 by
    // comparing every banner's top art with global's (D:\claude-work\banner-art\scan.cjs): the only one showing
    // other units.
    // 44 (Zombie Land Saga part 2: Lily, Junko, Ai): CN keeps its rows under its own copy 1512, which runs in 44's
    // place on CN's calendar (2022-07-21 to 08-04; the copy itself is hidden, revision 46). Without rows 44 counted
    // as having no art and was hidden on phones (the PC had global's rows from an art patch the data pack leaves
    // out). Found 2026-12-13 from a player's Portal on 2022-07-21 showing only the Armament Portal.
    const RERUN_ART = { 70: 13, 71: 6, 1547: 10074, 1526: 53, 1527: 54, 1528: 55, 1529: 56, 1530: 58, 1518: 155, 25010: 15010, 45: 96, 1513: 96, 44: 1512 }
    if (featureBuf) {
        const tree = R.decodeFile(featureBuf)
        const byId = new Map(tree.entries.map(e => [e.key, e]))
        const copy = node => node.kind === "leaf" ? { kind: "leaf", text: node.text, original: "" } : { kind: "map", entries: node.entries.map(e => ({ key: e.key, node: copy(e.node) })), dirty: true }
        let fixed = 0
        for (const [rerun, original] of Object.entries(RERUN_ART)) {
            const from = byId.get(String(original))
            if (!from) { console.log(`summon art fix: banner ${original} has no rows, ${rerun} left as it is`); continue }
            const node = copy(from.node)
            // CN's new_character_pickup_37 (10074) has no top page row (global's copy has one): the top animation
            // goes first when its files are in the CN files
            const firstMovie = node.entries.map(e => R.splitCsv(e.node.text)).find(c => c[0] === "0" && c[2])
            const top = firstMovie && firstMovie[2].replace(/\/[^/]+\/feature$/, "/top/feature")
            if (!node.entries.some(e => e.key === "1") && top && top !== firstMovie[2]
                && cnNames.has(fileOf(top + ".timeline.amf3.deflate").replace(/^production\/upload\//, ""))) {
                node.entries.unshift({ key: "1", node: { kind: "leaf", text: `0,,${top},,,,(None),,`, original: "" } })
            }
            const entry = byId.get(rerun)
            if (entry) entry.node = node
            else tree.entries.push({ key: rerun, node })
            fixed++
        }
        tree.entries.sort((a, b) => Number(a.key) - Number(b.key))
        tree.dirty = true
        featureBuf = R.encodeFile(tree)
        console.log(`summon banners with wrong art in CN's files: ${fixed} given their original's`)
    }
    if (featureBuf) {
        featureContent = {}
        for (const { path: keys, leaf } of R.leaves(R.decodeFile(featureBuf))) featureContent[keys.join("/")] = leaf.text
    }
    const trees = new Map()
    // the translated dir's files.json names every translated table, also the ones kept from an
    // earlier step's dir (only the tables the last step changed are in the dir itself)
    const listFile = path.join(TRANSLATED, "files.json")
    const translatedFrom = new Map(fs.existsSync(listFile) ? JSON.parse(fs.readFileSync(listFile, "utf8")).map(f => [f.path, f.from]) : [])
    // each world story event's first date (CN time), for its home banners (BANNER_FIXES below)
    {
        const file = fileOf("master/quest/event/world_story_event.orderedmap")
        const from = translatedFrom.get(file)
        const translated = from && fs.existsSync(from) ? from : path.join(TRANSLATED, file)
        const buf = CAL.applyToBuffer(file, fs.existsSync(translated) ? fs.readFileSync(translated) : await cn.get(file)?.buffer())
        if (buf) for (const { path: keys, leaf } of R.leaves(R.decodeFile(buf))) {
            const first = (leaf.text.match(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/) ?? [])[0]
            if (first && keys.length === 1) worldStoryStart.set(keys[0], first)
        }
    }
    // files.json's paths are the PC's; on a phone the copy sits in the dir itself (src/routes/companion.ts)
    const tableBuffer = async file => {
        if (STORY_FIXES_ZH[file]) return fs.readFileSync(path.join(STORY_FIXES_ZH_DIR, STORY_FIXES_ZH[file].file))
        if (STORY_FIXES[file]) return fs.readFileSync(path.join(STORY_FIXES_DIR, STORY_FIXES[file].file))
        const from = translatedFrom.get(file)
        const translated = from && fs.existsSync(from) ? from : path.join(TRANSLATED, file)
        return fs.existsSync(translated) ? fs.readFileSync(translated) : await cn.get(file)?.buffer()
    }
    // the custom units this update carries: not a CN unit's id or string id, and their files are there
    const customUnits = [], customWaiting = []
    if (custom.units.length > 0) {
        const charBuf = await tableBuffer(CU.CHARACTER_TABLE)
        const cnChars = charBuf ? R.decodeFile(charBuf).entries : []
        const cnIds = new Set(cnChars.map(e => e.key))
        const cnDevs = new Set(R.leaves({ kind: "map", entries: cnChars }).map(l => R.splitCsv(l.leaf.text)[0]))
        for (const unit of custom.units) {
            const missing = (unit.art?.files ?? []).filter(f => !cnNames.has(f.replace(/^production\/[a-z_]+\//, "")))
            if (cnIds.has(unit.id)) console.log(`Custom unit ${unit.id} skipped: the CN game has a unit with that id`)
            else if (cnDevs.has(unit.dev)) console.log(`Custom unit ${unit.id} skipped: the CN game has a unit with string id ${unit.dev}`)
            else if (missing.length > 0) {
                customWaiting.push(unit.id)
                console.log(`Custom unit ${unit.id} skipped: ${missing.length} of its files aren't in the game files yet (build its art update first${unit.art?.patch ? `, ${unit.art.patch}` : ""})`)
            }
            else {
                if (!unit.art?.files?.length) console.log(`Custom unit ${unit.id}: no files listed (art.files), shipped anyway`)
                customUnits.push(unit)
            }
        }
    }
    {
        const buf = await tableBuffer(CAMPAIGN_MISSIONS)
        if (buf) {
            const tree = R.decodeFile(buf)
            CAL.applyToTree(CAMPAIGN_MISSIONS, tree)
            campaignWindows = CW.missionWindows(Object.fromEntries(R.leaves(tree).map(l => [l.path.join("/"), l.leaf.text])))
        }
        const groups = await tableBuffer(CAMPAIGN_GROUPS)
        if (groups) {
            const tree = R.decodeFile(groups)
            CAL.applyToTree(CAMPAIGN_GROUPS, tree)
            for (const { path: keys, leaf } of R.leaves(tree)) {
                if (keys.length !== 1) continue
                const c = R.splitCsv(R.splitCsvLines(leaf.text.replace(/\n$/, ""))[0])
                const [from, until] = CW.alignedWindow(c[20], c[21], campaignWindows[keys[0]]) ?? [c[20], c[21]]
                if (DATE_CELL.test(from) && DATE_CELL.test(until)) campaignGroupWindows[keys[0]] = { from, until, close: DATE_CELL.test(c[22]) && c[22] > until ? c[22] : until }
            }
        }
    }
    for (const file of fileList) {
        const buf = await tableBuffer(file)
        if (!buf) continue // a table CN doesn't have
        const tree = R.decodeFile(buf)
        // CN's real calendar first (scripts/cn_calendar.cjs): the fixes below look for CN's dates
        const onCnCalendar = CAL.applyToTree(file, tree)
        if (onCnCalendar > 0) console.log(`CN calendar: ${onCnCalendar} row(s) in ${file}`)
        // custom units' rows first, so the fixes below (e.g. Mana Board 2 kept open for a save) apply to them too
        for (const unit of customUnits) {
            const rows = Object.entries(unit.rows).filter(([ref]) => CU.tableFile(ref) === file)
            for (const [, r] of rows) CU.addRows(tree, r)
        }
        if (file === SECONDARY_BANNERS) {
            const template = tree.entries.find(e => e.key === PROMO.BANNER_TEMPLATE)?.node
            const rows = template?.kind === "leaf" ? PROMO.newBanners(R.splitCsv(R.splitCsvLines(template.text.replace(/\n$/, ""))[0])) : {}
            const end = template?.text.endsWith("\n") ? "\n" : ""
            const added = CU.addRows(tree, Object.fromEntries(Object.entries(rows).map(([k, c]) => [k, c.map(R.csvField).join(",") + end])))
            if (added > 0) console.log(`Promo mission banners added: ${Object.keys(rows).join(", ")}`)
        }
        if (file === globalItemTable) {
            const have = new Set(tree.entries.map(e => e.key))
            const missing = Object.fromEntries(Object.entries(globalItems.rows).filter(([id]) => !have.has(id)))
            if (CU.addRows(tree, missing) > 0) console.log(`Global-only items added: ${Object.keys(missing).join(", ")}`)
        }
        if (file === starGrainTable) {
            const fixes = new Map(Object.entries(starGrainText.rows).map(([key, cols]) => [key, { cols }]))
            console.log(`Star Speck Exchange text: ${replaceRows(tree, fixes)} row(s) given their own product's English`)
        }
        if (file === eventShopTextTable) {
            const fixes = new Map(Object.entries(eventShopText.rows).map(([key, cols]) => [key, { cols }]))
            console.log(`Event shop text: ${replaceRows(tree, fixes)} row(s) given the English of the item they sell`)
        }
        if (EOS_TABLES.includes(file)) for (const { leaf } of R.leaves(tree)) {
            if (leaf.text.includes("2025-08-14 23:59:59")) R.setLeafText(leaf, leaf.text.split("2025-08-14 23:59:59").join("2199-12-31 23:59:59"))
        }
        if (file === CAMPAIGN_TABLES.login) { fillNormalLoginBonusGaps(tree); loginBonusUnitIcons(tree) }
        if (JP_TEXT_FIXES[file]) {
            let fixed = 0
            for (const { path: keys, leaf } of R.leaves(tree)) {
                const cells = JP_TEXT_FIXES[file][keys.join("/")]
                if (!cells) continue
                const end = leaf.text.endsWith("\n") ? "\n" : ""
                const lines = R.splitCsvLines(leaf.text.replace(/\n$/, "")), c = R.splitCsv(lines[0])
                let changed = false
                for (const [col, [japanese, english]] of Object.entries(cells)) if (c[col] === japanese) { c[col] = english; changed = true }
                if (!changed) continue
                lines[0] = c.map(R.csvField).join(",")
                R.setLeafText(leaf, lines.join("\n") + end)
                fixed++
            }
            if (fixed) console.log(`Japanese text: ${fixed} row(s) given their English in ${file}`)
        }
        if (DUNGEON_FIXES[file]) {
            let fixed = 0
            for (const { path: keys, leaf } of R.leaves(tree)) {
                const end = leaf.text.endsWith("\n") ? "\n" : ""
                const lines = R.splitCsvLines(leaf.text.replace(/\n$/, "")), c = R.splitCsv(lines[0])
                if (!DUNGEON_FIXES[file](keys[0], c)) continue
                lines[0] = c.map(R.csvField).join(",")
                R.setLeafText(leaf, lines.join("\n") + end)
                fixed++
            }
            console.log(`Date fixes: ${fixed} row(s) changed in ${file}`)
        }
        if (file === TOWER_QUESTS) console.log(addTowerCopies(tree))
        // limited Boss Battle bosses (the Queens, Arch Guardian; scripts/limited_boss_runs.cjs): their quests take the
        // dates of the run in effect at the game's date, so they're listed during the pick-ups CN featured them in
        // (their rows hold only CN's last run). The server rebuilds when the run in effect changes (limitedBossState).
        if (file === fileOf("master/quest/boss_battle_quest.orderedmap")) {
            const LBR = require("./limited_boss_runs.cjs"), bosses = LBR.readRuns()
            let dated = 0
            for (const { path: keys, leaf } of R.leaves(tree)) {
                if (keys.length !== 3 || keys[0] !== "1" || !bosses[keys[1]]) continue
                const run = bosses[keys[1]].length === 0 ? LBR.NEVER : LBR.runAt(bosses[keys[1]], kitNow)
                const end = leaf.text.endsWith("\n") ? "\n" : ""
                const lines = R.splitCsvLines(leaf.text.replace(/\n$/, "")), c = R.splitCsv(lines[0])
                if (!run || !/^\d{4}-/.test(c[5] ?? "") || !/^\d{4}-/.test(c[6] ?? "") || (c[5] === run[0] && c[6] === run[1])) continue
                c[5] = run[0]; c[6] = run[1]
                lines[0] = c.map(R.csvField).join(",")
                R.setLeafText(leaf, lines.join("\n") + end)
                dated++
            }
            console.log(`limited Boss Battle bosses: ${dated} quest row(s) on the run in effect (${LBR.runState(kitNow, bosses)})`)
        }
        if (file === MB2_OPEN) {
            const dates = {}
            let kept = 0
            // CN's own waves (assets/cn_mb2_waves.json, from CN's Bilibili wave posts): the table folds CN's first three
            // waves (2022-05-26, 06-16, 07-14) into 2015-03-01 and dates wave 4 a week after its post; each unit opens on
            // its wave's date (the CN calendar switch, 2026-11-22; before it, JP's waves from assets/mb2_jp_waves.json)
            const rows = R.leaves(tree)
            const cnWaves = JSON.parse(fs.readFileSync(path.join(ROOT, "assets", "cn_mb2_waves.json"), "utf8")).units
            for (const { path: keys, leaf } of rows) {
                const end = leaf.text.endsWith("\n") ? "\n" : ""
                const fields = R.splitCsv(leaf.text.replace(/\n$/, ""))
                const target = cnWaves[keys[0]]
                if (target !== undefined && fields[0] !== target) {
                    fields[0] = target
                    R.setLeafText(leaf, fields.map(R.csvField).join(",") + end)
                }
                if (mb2InUse.has(keys[0]) && fields[0] > "2015-03-01 15:00:00") {
                    fields[0] = "2015-03-01 15:00:00"
                    R.setLeafText(leaf, fields.map(R.csvField).join(",") + end)
                    kept++
                }
                dates[keys[0]] = fields[0]
            }
            fs.writeFileSync(path.join(dataDir(), "cn_mb2_dates.json"), JSON.stringify({ keptOpen: [...mb2InUse].sort(), dates }))
            if (kept > 0) console.log(`Mana Board 2: ${kept} unit(s) a save already uses kept open`)
        }
        if (kitRows.has(file)) console.log(`Unit kits before a balance change: ${replaceRows(tree, kitRows.get(file))} row(s) in ${file}`)
        if (changes.rows.has(file)) console.log(`Unit changes: ${replaceRows(tree, changes.rows.get(file))} of ${changes.rows.get(file).size} row(s) in ${file}`)
        if (enemyTables.includes(file)) console.log(`Enemy strength: HP x${enemy.hp}, attack x${enemy.atk} on ${ES.scaleTree(tree, enemy, R)} row(s) in ${file}`)
        if (rateFiles.has(file)) console.log(`Summon rates: ${GO.writeTree(tree, rateFiles.get(file), gachaRates, R)} row(s) in ${rateFiles.get(file)}`)
        if (file === voiceActorTable) {
            // after kits and unit changes, so a changed row still gets its name; only a blank ("--") last column
            let filled = 0
            for (const { path: keys, leaf } of R.leaves(tree)) {
                const name = voiceActors[keys[0]]
                if (!name) continue
                const end = leaf.text.endsWith("\n") ? "\n" : ""
                const fields = R.splitCsv(leaf.text.replace(/\n$/, ""))
                if (fields[fields.length - 1] !== "--") continue
                fields[fields.length - 1] = name
                R.setLeafText(leaf, fields.map(R.csvField).join(",") + end)
                filled++
            }
            if (filled) console.log(`Voice actors: ${filled} unit(s) given global's name for a blank VA`)
        }
        trees.set(file, tree)
    }

    // Boss Coin Exchange items open when their coin can be earned (scripts/boss_coin_gates.cjs): e.g. Ancient Golem's
    // purple-coin armaments wait for its Advanced+ and Expert (CN 2021-12-02), the only quests that drop that coin
    {
        const questFile = fileOf("master/quest/boss_battle_quest.orderedmap"), shopFile = fileOf("master/shop/boss_coin_shop.orderedmap")
        const categoryFile = fileOf("master/shop/boss_coin_shop_category.orderedmap")
        // (the category table isn't translated: CN's own copy, from the archives or a slim folder)
        const categoryBuf = !trees.has(questFile) || !trees.has(shopFile) ? null
            : await tableBuffer(categoryFile) ?? (await require("./cn_language.cjs").readCnOriginals(CN_DIR, [categoryFile])).get(categoryFile) ?? null
        if (categoryBuf) {
            const moved = require("./boss_coin_gates.cjs").gateBossShop(trees.get(questFile), trees.get(shopFile), R.decodeFile(categoryBuf), R)
            console.log(`Boss Coin Exchange: ${moved.length} item(s) open with the quests that drop their coin`)
        } else console.log("Boss Coin Exchange: not checked (its tables aren't in this update)")
    }

    // the catalog names global's banner ids; CN gave some of global's banners new ids (usually
    // 10000 + the global id) and reused the old ids for its own reruns, so a banner is found by its
    // internal name (gacha column 0) when the same id is a different banner in CN. Global's names are
    // in assets/global_gacha_names.json, so this works without the global game files.
    const gachaFile = fileOf("master/gacha/gacha.orderedmap")
    let cnBannerId = id => id
    const namesFile = path.join(ROOT, "assets", "global_gacha_names.json")
    if (trees.has(gachaFile) && fs.existsSync(namesFile)) {
        const globalNames = JSON.parse(fs.readFileSync(namesFile, "utf8")).names
        const name = line => R.splitCsv(String(line))[0]
        const cnRows = new Map(R.leaves(trees.get(gachaFile)).map(l => [l.path.join("/"), name(l.leaf.text)]))
        const cnByName = new Map([...cnRows].map(([id, n]) => [n, id]))
        cnBannerId = id => {
            const g = globalNames[id]
            if (!g || cnRows.get(id) === g || !cnByName.has(g)) return id
            return cnByName.get(g)
        }
    }

    // moves grouped by event: the CN rows and their CN window
    const byEvent = new Map()
    for (const [key, move] of moves) {
        let [file, p] = [key.slice(0, key.indexOf("#")), key.slice(key.indexOf("#") + 1)]
        if (file === gachaFile && cnBannerId(p) !== p) {
            console.log(`${move.eventKey}: global banner ${p} is CN banner ${cnBannerId(p)}`)
            p = cnBannerId(p)
        }
        if (!byEvent.has(move.eventKey)) byEvent.set(move.eventKey, { move, rows: [] })
        byEvent.get(move.eventKey).rows.push({ file, p })
    }
    const EVENT_SHOP_FILE = fileOf("master/shop/event_item_shop.orderedmap")
    // Each event's own dates in CN's data, before any move (.database/cn_event_windows.json, ISO UTC): the
    // dashboard shows these, since they are when the CN game runs an event that isn't moved (global's
    // dates, which the catalog has, can be years apart).
    const cnWindows = {} // also what the yearly campaigns' CN copies are built from (applyYearlyCampaigns)
    {
        const windows = cnWindows
        const rowOf = new Map()
        for (const [family, own] of Object.entries(OWN_WINDOW)) {
            const tree = trees.get(fileOf(own.table))
            if (tree) rowOf.set(family, new Map(R.leaves(tree).filter(l => l.path.length === 1).map(l => [l.path[0], l.leaf.text])))
        }
        for (const event of catalog.events) {
            const own = OWN_WINDOW[event.family], rows = rowOf.get(event.family)
            if (!own || !rows) continue
            const id = event.family === "gacha" ? cnBannerId(event.id) : event.id
            const text = rows.get(id)
            if (text === undefined) continue
            const c = R.splitCsv(text)
            const first = v => parse(((v ?? "").match(DATE) ?? [])[0] ?? "")
            const last = v => { const all = (v ?? "").match(DATE) ?? []; return parse(all[all.length - 1] ?? "") }
            const start = first(c[own.start]), end = last(c[own.end])
            if (start !== null && end !== null && end >= start) windows[event.key] = { start: new Date(start).toISOString(), end: new Date(end).toISOString() }
            // CN's own copy of a banner, hidden: its original runs in its place (scripts/import_cn_calendar.cjs
            // cnBannerCopies); the dashboard leaves it out
            if (windows[event.key] && event.family === "gacha" && BANNER_COPIES[id]) windows[event.key].copyOf = BANNER_COPIES[id]
        }
        // the Campaigns tab's rows: "login:<group>" (a group's first day, columns 41/42), "freePull:<id>"
        // (gacha_campaign 3/4), "reward:<id>" and "stamina:<id>" (1/2), before the yearly copies are added
        for (const [kind, table, s, e, firstDayOnly] of [["login", CAMPAIGN_TABLES.login, 41, 42, true], ["freePull", CAMPAIGN_TABLES.freePull, 3, 4], ["reward", CAMPAIGN_TABLES.reward, 1, 2], ["stamina", CAMPAIGN_TABLES.stamina, 1, 2]]) {
            const tree = trees.get(table)
            if (!tree) continue
            for (const { path: keys, leaf } of R.leaves(tree)) {
                if (firstDayOnly ? keys[1] !== "1" : keys.length !== 1) continue
                const c = R.splitCsv(leaf.text.replace(/\n$/, ""))
                const start = parse(c[s] ?? ""), end = parse(c[e] ?? "")
                if (start !== null && end !== null && end >= start) windows[`${kind}:${keys[0]}`] = { start: new Date(start).toISOString(), end: new Date(end).toISOString() }
            }
        }
        fs.writeFileSync(path.join(dataDir(), "cn_event_windows.json"), JSON.stringify(windows))
        console.log(`CN event dates: ${Object.keys(windows).length} event(s)`)
    }

    // Parts of an event on the other launch's dates. CN's data dates its events before CN's launch with JP's dates,
    // but some of their parts with CN's own (about 640-690 days later), and the other way round for some later
    // ones: e.g. the anniversary quests' daily attempts, Trial by Water's missions, Not Today Romero's shop, the
    // first Serpents' shops. Such a part never opened while its event ran. When none of an event's rows in one of
    // these tables falls inside the event, the ones 550-720 days off (a shop: any opening after the event) are put
    // on its dates: the first opens on the event's first day, the rest keep their spacing and length. Before any
    // move, so a moved event takes them along too.
    {
        const BOX_GACHA_FILE = fileOf("master/box_gacha/box_gacha.orderedmap")
        const WORLD_STORY_FILE = fileOf("master/quest/event/world_story_event.orderedmap")
        const LINEUP = new Map([
            [fileOf("master/mission/event_mission.orderedmap"), "missions"],
            [fileOf("master/mission/daily_mission.orderedmap"), "daily missions"],
            [fileOf("master/mission/collect_item_event_mission.orderedmap"), "item missions"],
            [EVENT_SHOP_FILE, "shop"],
            [fileOf("master/quest/event/daily_challenge_point.orderedmap"), "daily quest attempts"],
            ["production/upload/74/5671e8eba88e75cdc4f97e4c6ade23b04b1757", "home announcement"],
            [fileOf("master/feature_banner/feature_banner.orderedmap"), "home banner"],
            [fileOf("master/feature_banner/feature_banner_secondary.orderedmap"), "home banner"],
            // an event's box summon (world story events: the event row's column 14): Neon Skyline's box summon 1 kept
            // JP's 2020 dates while the event ran on CN's 2022 ones, so it never counted as open (C3425, "no box unlocked")
            [BOX_GACHA_FILE, "box summon"],
        ])
        const DAY = 864e5
        const leafIndex = new Map()
        const leafOf = (file, p) => {
            if (!leafIndex.has(file)) leafIndex.set(file, new Map(trees.has(file) ? R.leaves(trees.get(file)).map(l => [l.path.join("/"), l.leaf]) : []))
            return leafIndex.get(file).get(p)
        }
        const shifted = new Set()
        let lined = 0
        for (const event of catalog.events) {
            const window = cnWindows[event.key]
            if (event.family === "gacha" || !window) continue
            const start = Date.parse(window.start), end = Date.parse(window.end)
            const rerun = !!event.rerunOf || /\(Rerun\)$/.test(event.name ?? "")
            for (const [file, label] of LINEUP) {
                let keys = event.rows[file] ?? []
                // a world story event names its box summon itself (column 14), also when the catalog doesn't link it
                // (The Poppet Princess's box summon 2)
                if (file === BOX_GACHA_FILE && event.family === "world_story_event") {
                    const own = leafOf(WORLD_STORY_FILE, String(event.id))
                    const box = own ? R.splitCsv(own.text.split("\n")[0])[14] : undefined
                    if (box && box !== "(None)" && !keys.includes(box)) keys = [...keys, box]
                }
                const rows = keys.map(p => leafOf(file, p)).filter(Boolean).map(leaf => {
                    const ds = (leaf.text.match(DATE) ?? []).map(parse).filter(ms => ms !== null && ms < FAR)
                    return { leaf, first: Math.min(...ds), last: Math.max(...ds), dated: ds.length > 0 }
                }).filter(r => r.dated)
                if (rows.length === 0 || rows.some(r => r.first <= end && r.last >= start)) continue
                const pick = rows.filter(r => {
                    if (shifted.has(r.leaf)) return false
                    const days = Math.abs(r.first - start) / DAY
                    // a rerun's parts still on its first run's dates (e.g. Trial by Light (Rerun)'s daily mission, 2022-08-18 on
                    // the first run's dates, rerun 2022-10-20) come along too
                    return (days >= 550 && days <= 720) || (file === EVENT_SHOP_FILE && r.first > end) || (rerun && r.last < start)
                })
                if (pick.length === 0) continue
                const from = Math.min(...pick.map(r => r.first)), shift = start - from
                for (const r of pick) {
                    R.setLeafText(r.leaf, r.leaf.text.replace(DATE, found => { const ms = parse(found); return ms === null || ms >= FAR ? found : format(ms + shift) }))
                    shifted.add(r.leaf)
                }
                console.log(`${event.key} "${event.name}": its ${label} (${pick.length}, dated ${format(from).slice(0, 10)}) put on its dates, ${format(start).slice(0, 10)}`)
                lined++
            }
        }
        if (lined) console.log(`Event parts put on their events' dates: ${lined}`)
        // Leftovers from before CN's launch (2021-10-26): an event CN ran after its launch whose part is still dated
        // entirely before it (JP's dates) while the event's other rows in that table are CN's, or a part in a table the
        // step above doesn't look at: Trial by Light's 4 phase missions (2020-10-31; event 2022-08-18), the Lightcrest
        // Serpent exchange (all 40 items 2020-11-01 to 2021-03-01; event 2022-02-10, so its exchange was empty), quest 2
        // of Shifting Tracks, Distant Worlds (2020-03-07; event 2024-03-07), help pages and home announcements (found
        // 2026-12-14 auditing a phone build, D:\claude-work\prelaunch-audit). They're put on the event's dates: the
        // first opens on its first day, the rest keep their spacing and length. Reruns go last, so a first run keeps
        // its own parts. Then the event's currencies (item rows) whose use-by date is before CN's launch are kept
        // usable until its exchange closes (Serpent tokens 2020-01-17, Carnival medals...).
        const LAUNCH = parse("2021-10-26 00:00:00")
        const SHOWN = parse("2013-01-01 00:00:00") // earlier = hidden on purpose (HIDDEN, NO_ART_DATES, CN's own pre-2013 dates)
        const LEFTOVER = new Map([...LINEUP,
            [fileOf("master/quest/event/advent_event_quest.orderedmap"), "quests"],
            [fileOf("master/quest/event/story_event_single_quest.orderedmap"), "quests"],
            [fileOf("master/quest/event/world_story_event_quest.orderedmap"), "quests"],
            ["production/upload/85/8142ce3d4a07f9e4cc388045a5b29aa8cfc27e", "help page"],
            // an event's first-time "how to play" intro (A Not-So-Silent Night, Maelstrom Spiritbeast, Hanifolk Carnival 1)
            ["production/upload/68/f187ccb76e9cc852c48b3973df08f0ae61df8c", "how-to-play intro"],
        ])
        const ITEM_FILE = fileOf("master/item/item.orderedmap")
        const spanOf = leaf => { const ds = (leaf.text.match(DATE) ?? []).map(parse).filter(ms => ms !== null && ms < FAR); return ds.length ? { first: Math.min(...ds), last: Math.max(...ds), count: ds.length } : null }
        const isRerun = e => !!e.rerunOf || /\(Rerun\)$/.test(e.name ?? "")
        let leftovers = 0, items = 0
        for (const event of [...catalog.events].sort((a, b) => isRerun(a) - isRerun(b))) {
            const window = cnWindows[event.key]
            if (event.family === "gacha" || !window) continue
            const start = Date.parse(window.start), end = Date.parse(window.end)
            if (start < LAUNCH) continue
            for (const [file, label] of LEFTOVER) {
                const pick = (event.rows[file] ?? []).map(p => leafOf(file, p)).filter(leaf => leaf && !shifted.has(leaf))
                    .map(leaf => ({ leaf, s: spanOf(leaf) })).filter(r => r.s && r.s.last < LAUNCH && r.s.first >= SHOWN)
                if (pick.length === 0) continue
                const from = Math.min(...pick.map(r => r.s.first)), shift = start - from
                for (const { leaf } of pick) {
                    R.setLeafText(leaf, leaf.text.replace(DATE, found => { const ms = parse(found); return ms === null || ms >= FAR ? found : format(ms + shift) }))
                    shifted.add(leaf)
                }
                console.log(`${event.key} "${event.name}": its ${label} (${pick.length}, dated ${format(from).slice(0, 10)}, before CN's launch) put on its dates, ${format(start).slice(0, 10)}`)
                leftovers++
            }
            // its currencies: usable until the event and its exchange are over
            // the event's items, and the ones its exchange charges (CN's links for a shared event can leave its
            // currencies out: Hanifolk Carnival 2's medals)
            const shopLeaves = (event.rows[EVENT_SHOP_FILE] ?? []).map(p => leafOf(EVENT_SHOP_FILE, p)).filter(Boolean)
            const costIds = shopLeaves.flatMap(leaf => { const c = R.splitCsv(leaf.text.split("\n")[0]); return [18, 20, 22, 24].map(i => c[i]).filter(v => /^\d+$/.test(v ?? "")) })
            // ...and the ticket of a world story event's box summon (its row's column 14), which the catalog can leave out
            // (The Poppet Princess's 30102)
            const ownRow = event.family === "world_story_event" ? leafOf(WORLD_STORY_FILE, String(event.id)) : undefined
            const boxRow = ownRow && leafOf(BOX_GACHA_FILE, R.splitCsv(ownRow.text.split("\n")[0])[14])
            if (boxRow) costIds.push(R.splitCsv(boxRow.text.split("\n")[0])[2])
            const itemRows = [...new Set([...(event.rows[ITEM_FILE] ?? []), ...costIds])].map(p => leafOf(ITEM_FILE, p)).filter(Boolean)
            const stale = itemRows.filter(leaf => { const s = spanOf(leaf); return s && s.count >= 2 && s.last < LAUNCH && s.last >= SHOWN })
            if (stale.length === 0) continue
            const shopEnds = (event.rows[EVENT_SHOP_FILE] ?? []).map(p => leafOf(EVENT_SHOP_FILE, p)).filter(Boolean).map(spanOf).filter(Boolean).map(s => s.last)
            const close = Math.max(end, ...shopEnds), wereUntil = Math.max(...stale.map(l => spanOf(l).last))
            for (const leaf of stale) {
                const last = spanOf(leaf).last
                R.setLeafText(leaf, leaf.text.replace(DATE, found => parse(found) === last ? format(close) : found))
            }
            console.log(`${event.key} "${event.name}": ${stale.length} currency item(s) usable until ${format(close).slice(0, 10)} (were until ${format(wereUntil).slice(0, 10)})`)
            items += stale.length
        }
        if (leftovers || items) console.log(`Pre-launch leftovers put on their events: ${leftovers} part(s), ${items} currency item(s)`)
        // A box summon's boxes (box.orderedmap, keyed by box summon id) have dates of their own, and the game counts a
        // box as unlocked only inside them: lined up above, Neon Skyline's box summon still had its boxes on JP's 2020
        // dates, so no box was open (C3425). Boxes that don't overlap their box summon's dates are put on them: the
        // first opens with the box summon, the rest keep their spacing and length.
        const BOX_FILE = fileOf("master/box_gacha/box.orderedmap")
        const span = text => {
            const ds = (text.match(DATE) ?? []).map(parse).filter(ms => ms !== null && ms < FAR)
            return ds.length ? { first: Math.min(...ds), last: Math.max(...ds) } : null
        }
        if (trees.has(BOX_GACHA_FILE) && trees.has(BOX_FILE)) {
            const boxesOf = new Map()
            for (const l of R.leaves(trees.get(BOX_FILE))) {
                if (l.path.length !== 2) continue
                if (!boxesOf.has(l.path[0])) boxesOf.set(l.path[0], [])
                boxesOf.get(l.path[0]).push(l.leaf)
            }
            for (const l of R.leaves(trees.get(BOX_GACHA_FILE))) {
                const own = l.path.length === 1 && span(l.leaf.text)
                const boxes = (boxesOf.get(l.path[0]) ?? []).map(leaf => ({ leaf, s: span(leaf.text) })).filter(b => b.s)
                if (!own || boxes.length === 0 || boxes.some(b => b.s.first <= own.last && b.s.last >= own.first)) continue
                const from = Math.min(...boxes.map(b => b.s.first)), shift = own.first - from
                for (const { leaf } of boxes) R.setLeafText(leaf, leaf.text.replace(DATE, found => { const ms = parse(found); return ms === null || ms >= FAR ? found : format(ms + shift) }))
                console.log(`box summon ${l.path[0]}: its ${boxes.length} boxes (dated ${format(from).slice(0, 10)}) put on its dates, ${format(own.first).slice(0, 10)}`)
            }
        }
    }

    // World story events' box summons (scripts/story_box_summons.cjs): open until the event's exchange closes, and a moved
    // event takes its box summon, boxes and ticket along also when the catalog doesn't link them (The Poppet Princess's
    // box summon 2 stayed on CN's dates, so opening it in the moved event stopped the game with C3425)
    {
        const S = require("./story_box_summons.cjs")
        const files = { story: fileOf("master/quest/event/world_story_event.orderedmap"), boxGacha: fileOf("master/box_gacha/box_gacha.orderedmap"),
            box: fileOf("master/box_gacha/box.orderedmap"), item: fileOf("master/item/item.orderedmap") }
        if (Object.values(files).every(f => trees.has(f))) {
            const tables = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, trees.get(f)]))
            for (const event of catalog.events.filter(e => e.family === "world_story_event")) {
                const longer = S.keepOpenUntilExchangeCloses(tables, event.id, R)
                if (longer.length) console.log(`${event.key} "${event.name}": its ${longer.join(", ")} open until its exchange closes`)
                const rows = byEvent.get(event.key)?.rows
                const box = rows && S.storyBox(tables, event.id, R)
                if (!box) continue
                const parts = [{ file: files.boxGacha, p: box.id }, ...box.boxes.map(b => ({ file: files.box, p: b.p })), ...(box.ticket ? [{ file: files.item, p: box.ticketId }] : [])]
                const missing = parts.filter(x => !rows.some(r => r.file === x.file && r.p === x.p))
                rows.push(...missing)
                if (missing.length) console.log(`${event.key}: box summon ${box.id} moves with it (${missing.length} row(s) the catalog doesn't link)`)
            }
        } else console.log("Story events' box summons: not checked (their tables aren't in this update)")
    }

    let moved = 0, events = 0
    for (const [eventKey, { move, rows }] of byEvent) {
        const leaves = []
        let ownRow = null
        // the catalog's own id (a CN event whose number global uses for another event has a key of its own, "...-cn")
        const catalogEvent = catalog.events.find(e => e.key === eventKey)
        const [family, eventId] = [catalogEvent?.family ?? eventKey.slice(0, eventKey.indexOf(":")), catalogEvent?.id ?? eventKey.slice(eventKey.indexOf(":") + 1)]
        const own = OWN_WINDOW[family]
        for (const { file, p } of rows) {
            const tree = trees.get(file)
            const found = tree && R.leaves(tree).find(x => x.path.join("/") === p)
            if (!found) continue
            // a summon banner the CN files have no picture for shows as an empty page, but pulls work: it moves like any
            // other (unscheduled, it's dated 2011 by the date fixes above, and the dashboard labels it)
            if (file === fileOf("master/gacha/gacha.orderedmap") && !cnBannerHasArt(p, R.splitCsv(found.leaf.text)[3])) {
                console.log(`${eventKey}: banner ${p} has no artwork in the CN files (moved anyway; it shows blank)`)
            }
            leaves.push(found.leaf)
            if (own && file === fileOf(own.table) && p === eventId) ownRow = found.leaf
        }
        const dates = leaves.flatMap(l => (l.text.match(DATE) ?? []).map(parse)).filter(ms => ms !== null && ms < FAR)
        if (dates.length === 0) { console.log(`${eventKey}: not in the CN files, skipped`); continue }
        // the event's window is its own row's start and end in CN's data (like global's, which uses the
        // event's own dates); the dates in all its linked rows (missions, items...) can reach far before
        // or after it, which used to stretch the window and push the event to the wrong days
        let from = null
        if (ownRow) {
            const c = R.splitCsv(ownRow.text)
            const first = v => parse(((v ?? "").match(DATE) ?? [])[0] ?? "")
            const last = v => { const all = (v ?? "").match(DATE) ?? []; return parse(all[all.length - 1] ?? "") }
            const start = first(c[own.start]), end = last(c[own.end])
            if (start !== null && end !== null && end > start && end < FAR) from = { start, end }
        }
        if (from === null) {
            from = { start: Math.min(...dates), end: Math.max(...dates) }
            console.log(`${eventKey}: own dates not readable, using all its rows' dates`)
        }
        for (const leaf of leaves) {
            // far-future "never ends" dates (2050, 2199) stay as they are: moved, they can pass 2200, which the
            // client refuses (C7100, e.g. an item's expiry)
            const text = leaf.text.replace(DATE, found => { const ms = parse(found); return ms === null || ms >= FAR ? found : format(mapCnInstant(ms, from, move.to)) })
            if (text !== leaf.text) { R.setLeafText(leaf, text); moved++ }
        }        events++
    }

    // ---- yearly campaigns (.database/campaign_schedule.json, src/lib/campaignSchedule.ts), as the
    // global client's mod has them (scripts/gen_event_schedule_mod.cjs), in CN's layout and China time
    const campaignsMade = applyYearlyCampaigns(trees, CAMPAIGN_TABLES, cnWindows)
    passBannerWindows(trees, PASS_BANNER)

    // A banner with no feature content rows (its big picture and unit previews) stops the summon screen with
    // error C2032 ("no feature image for gacha ID") as soon as it's swiped to. 41 CN banners have none (mostly
    // CN's reruns of late 2021 - mid 2022, and a second Launch Gala, 61). A rerun of a banner that has them
    // ("x_1" of "x", "newx" of "x") gets that banner's rows; the rest are closed (all their dates go to
    // 2000-01-01, so the game never lists them, also when the schedule moved one). The feature table is
    // built on its newest copy, StarPoint's patches included (they add rows for translated art).
    if (featureBuf && trees.has(gachaFile)) {
        const featureTree = R.decodeFile(featureBuf)
        const featureById = new Map(featureTree.entries.map(e => [e.key, e]))
        const gachaRows = R.leaves(trees.get(gachaFile))
        const byDev = new Map(gachaRows.map(({ path: keys, leaf }) => [R.splitCsv(leaf.text)[0], keys[0]]))
        const copyNode = node => node.kind === "leaf" ? { kind: "leaf", text: node.text, original: "" } : { kind: "map", entries: node.entries.map(e => ({ key: e.key, node: copyNode(e.node) })), dirty: true }
        let copied = 0, closed = 0
        for (const { path: keys, leaf } of gachaRows) {
            const id = keys[0]
            if (featureById.has(id) || !/20\d\d-\d\d-\d\d \d\d:\d\d:\d\d/.test(leaf.text)) continue
            const dev = R.splitCsv(leaf.text)[0]
            const original = [dev.replace(/_1$/, ""), dev.replace(/^new/, ""), dev.replace(/^new/, "").replace(/_1$/, "")]
                .filter(d => d !== dev).map(d => byDev.get(d)).find(o => o !== undefined && featureById.has(o))
            if (original !== undefined) {
                featureTree.entries.push({ key: id, node: copyNode(featureById.get(original).node) })
                copied++
            } else {
                R.setLeafText(leaf, leaf.text.replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, "2000-01-01 00:00:00"))
                closed++
            }
        }
        // shipped in every update, also with nothing copied: the game keeps the feature table of the last update that
        // carried one, which can be another server's (a game set up from a PC, then played on a phone) and lack rows
        // this server's newest copy has. A player's game had banner 61 open (the second Launch Gala, from
        // 2020-01-27) with none of its rows and stopped with C2032 on the Portal (2026-11-11).
        if (copied > 0) featureTree.entries.sort((a, b) => Number(a.key) - Number(b.key))
        featureTree.dirty = true
        trees.set(featureFile, featureTree)
        if (copied || closed) console.log(`summon banners without feature content (C2032): ${copied} given their original's, ${closed} closed`)
    }

    // the stamina campaigns this update ships (after event moves and yearly copies), for real stamina's battle costs
    // (src/nya/stamina.ts): China time, as the CN game reads its tables
    {
        const tree = trees.get(CAMPAIGN_TABLES.stamina) ?? (await (async () => { const b = await tableBuffer(CAMPAIGN_TABLES.stamina); return b ? R.decodeFile(b) : null })())
        const cnMs = text => Date.parse(String(text).replace(" ", "T") + "+08:00")
        const selector = text => text === undefined || text === "(None)" ? null : text === "" ? [] : text.split(",").map(Number)
        const campaigns = []
        if (tree) for (const { leaf } of R.leaves(tree)) for (const line of R.splitCsvLines(leaf.text.replace(/\n$/, ""))) {
            const c = R.splitCsv(line)
            const startMs = cnMs(c[1]), endMs = cnMs(c[2]), rate = parseFloat(c[5]), questType = parseInt(c[6])
            if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(rate) || !Number.isFinite(questType)) continue
            campaigns.push({ startMs, endMs, rate, questType, selectors: [selector(c[7]), selector(c[8]), selector(c[9])] })
        }
        fs.writeFileSync(path.join(dataDir(), "cn_stamina_campaigns.json"), JSON.stringify({ campaigns }))
    }

    // the next CN update
    const patches = fs.existsSync(PATCHES) ? JSON.parse(fs.readFileSync(PATCHES, "utf8")) : []
    const last = patches.length ? patches[patches.length - 1].version : "1.4.54"
    // numbered above both the list's newest and the highest version a game reported (the server keeps it in
    // cn_client_version.json): a number the game already has, with other contents, would be skipped by it
    const versionNumbers = s => s.split(".").map(Number)
    const newer = (a, b) => { const x = versionNumbers(a), y = versionNumbers(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false }
    let base = last
    try {
        const seen = JSON.parse(fs.readFileSync(path.join(dataDir(), "cn_client_version.json"), "utf8")).max
        if (typeof seen === "string" && /^\d+\.\d+\.\d+$/.test(seen) && newer(seen, base)) base = seen
    } catch { }
    const v = versionNumbers(base); v[2]++
    let version = v.join(".")
    let tablesFrom = last
    // The game's language (dashboard Game settings: scripts/game_language.cjs, scripts/cn_language.cjs). In Chinese,
    // every table this update ships gets CN's own Chinese text back. When the language changed since the last build,
    // or a game reported a newer update than this server's (its copies can't be known), every table the translation
    // touched ships too, from its newest English copy, so the game's whole text follows the setting either way.
    const CL = require("./cn_language.cjs")
    const language = require("./game_language.cjs").readGameLanguage(dataDir())
    let languageBefore = "en", zhFixesBefore = null
    try {
        const built = JSON.parse(fs.readFileSync(path.join(dataDir(), "cn_schedule_built.json"), "utf8"))
        languageBefore = built.language ?? "en"
        zhFixesBefore = built.zhFixes ?? null
    } catch { }
    // the Chinese community's fixes (assets/cn_zh_fixes.json): a new version of them reaches every table again too
    const zhFixes = CL.zhFixes()
    const zhFixesNow = language === "zh" ? zhFixes.hash : null
    const wholeText = language !== languageBefore || base !== last || (language === "zh" && zhFixesNow !== zhFixesBefore)
    let languageTables = 0, chineseCells = 0, communityCells = 0
    if (wholeText) {
        const patchDir = path.join(cdnDir(), "cn_patches")
        const extra = [...new Set([...CL.translatedPaths(TRANSLATED), ...Object.keys(zhFixes.cells)])].filter(p => !trees.has(p))
        const english = await CL.newestEnglishCopies(patchDir, extra)
        for (const p of extra) {
            const buf = english.get(p) ?? await tableBuffer(p)
            if (!buf) continue
            try { trees.set(p, R.decodeFile(buf)); languageTables++ } catch { }
        }
    }
    if (language === "zh") {
        const originals = await CL.readCnOriginals(CN_DIR, [...trees.keys()])
        for (const [p, tree] of trees) {
            const cnBuf = originals.get(p)
            // the cut stories are complete in Chinese already (CN's own copies lack rows, so their rows don't line up)
            if (!cnBuf || STORY_FIXES_ZH[p]) continue
            try {
                const cnRoot = R.decodeFile(cnBuf)
                chineseCells += CL.chineseTree(tree, cnRoot)
                // then the Chinese community's fixes: Chinese for cells CN left in Japanese, their rewordings, 生命值 -> HP
                communityCells += CL.applyZhFixes(p, tree, cnRoot)
            } catch { }
        }
        if (communityCells > 0) console.log(`game language zh: ${communityCells} cells from the Chinese community's fixes (晓之车) and GlobalPoint's own`)
        // rows the builder adds that CN doesn't have (global-only items): their text in Chinese
        for (const [file, byKey] of Object.entries(zhFixes.rows ?? {})) if (trees.has(file)) replaceRows(trees.get(file), new Map(Object.entries(byKey)))
        // what the Unit editor (and kit files in changes/) changed in existing units and armaments wins over CN's text:
        // their edited cells go back in (in English or Chinese, as typed); the cells they didn't touch stay CN's
        let kept = 0
        for (const [file, wanted] of changes.rows) if (trees.has(file)) kept += replaceRows(trees.get(file), wanted)
        if (kept > 0) console.log(`game language zh: ${kept} edited row(s) keep their edits`)
    }
    if (wholeText || language !== "en") console.log(`game language ${language}${wholeText ? ` (whole text: ${languageTables} more tables)` : ""}${language === "zh" ? `, ${chineseCells} cells in CN's Chinese` : ""}`)
    // the pictures follow too (assets/cn_lang_art.json), as their own update before the tables' one: when the game's
    // pictures are in another language than the setting, or the game came from elsewhere. CN's originals need a PC's CN
    // archives or the phone's Chinese art pack; without them the pictures stay as they are until the pack is there.
    let artLanguage = "en"
    try { artLanguage = JSON.parse(fs.readFileSync(path.join(dataDir(), "cn_schedule_built.json"), "utf8")).artLanguage ?? "en" } catch { }
    if (language !== artLanguage || base !== last) {
        const patchDir = path.join(cdnDir(), "cn_patches")
        const art = await CL.artArchives(language, patchDir, CN_DIR, CL.artPaths())
        if (art) {
            CL.registerArt(patchDir, version, last, art)
            CL.recordLanguage(patchDir, version, language)
            console.log(`pictures in ${language}: update ${version}, ${art.files} files (${(art.archives.reduce((n, a) => n + a.size, 0) / 1e6).toFixed(0)} MB, kept for later switches)`)
            tablesFrom = version
            const w = versionNumbers(version); w[2]++
            version = w.join(".")
            artLanguage = language
        } else if (language === "zh") {
            console.log("pictures stay in English: CN's original pictures aren't here (import the Chinese art pack, docs/CHINESE.md)")
        }
    }
    const outDir = path.join(cdnDir(), "cn_schedule_files")
    fs.rmSync(outDir, { recursive: true, force: true })
    const list = []
    for (const [file, tree] of trees) {
        const out = path.join(outDir, file)
        fs.mkdirSync(path.dirname(out), { recursive: true })
        fs.writeFileSync(out, R.encodeFile(tree))
        list.push({ path: file, from: out })
    }
    // small art fixes that ship with the server code (scripts/gen_cn_art_fixes.cjs: Vagner's sprites, the guest units'
    // icons): in every update, so a player gets them with a normal companion or code update
    const artFixes = path.join(ROOT, "assets", "cn_art_fixes.json")
    if (fs.existsSync(artFixes)) {
        for (const fix of JSON.parse(fs.readFileSync(artFixes, "utf8"))) {
            const from = path.join(ROOT, "assets", "cn_art_fixes", fix.path)
            if (fs.existsSync(from) && !list.some(f => f.path === fix.path)) list.push({ path: fix.path, from })
        }
    }
    // skill scripts saved by the unit editor's Skill tab (scripts/skill_editor.cjs, <custom units folder>/skills/): every
    // one a change file or a custom unit points at, in every update (small; a phone may have missed an earlier one)
    {
        const SE = require("./skill_editor.cjs")
        const used = JSON.stringify([...changes.rows.values()].map(m => [...m.values()])) + JSON.stringify(custom.units.map(u => u.rows ?? u))
        let shipped = 0
        for (const [logical, from] of SE.customScripts()) {
            if (!used.includes(logical)) continue
            const file = fileOf(logical + ".action.dsl.amf3.deflate")
            if (!list.some(f => f.path === file)) { list.push({ path: file, from }); shipped++ }
        }
        // and the ones a kit file in changes/ carries itself (dropped in there rather than imported on the page)
        for (const [logical, base64] of changes.scripts) {
            if (!SE.isScriptPath(logical) || !used.includes(logical)) continue
            const file = fileOf(logical + ".action.dsl.amf3.deflate")
            if (list.some(f => f.path === file)) continue
            const out = path.join(outDir, file)
            fs.mkdirSync(path.dirname(out), { recursive: true })
            fs.writeFileSync(out, Buffer.from(base64, "base64"))
            list.push({ path: file, from: out }); shipped++
        }
        if (shipped) console.log(`edited skill scripts: ${shipped}`)
    }
    await build(version, tablesFrom, list)
    // an update in another language than English is never an "English copy" for a later switch back
    CL.recordLanguage(path.join(cdnDir(), "cn_patches"), version, language)
    fs.writeFileSync(path.join(dataDir(), "cn_schedule_built.json"), JSON.stringify({ fingerprint, version, language, artLanguage, zhFixes: zhFixesNow, freePullCopyIds: builtFreePullCopyIds.sort((a, b) => a - b), kitState, limitedBossState: require("./limited_boss_runs.cjs").runState(kitNow), customUnits: customUnits.map(u => u.id),
        // units left out only because their files weren't there yet: the server rebuilds once a newer update is listed
        customWaitingForFiles: customWaiting, changedTables: [...new Set([...changes.rows.keys(), ...enemyTables, ...rateFiles.keys()])].sort() }))
    console.log(`CN schedule ${version}: ${events} event(s), ${moved} rows moved, ${campaignsMade}, ${list.length} files`)
    if (custom.units.length > 0) console.log(`Custom units: ${customUnits.map(u => `${u.id} ${u.name ?? u.dev}`).join(", ") || "none"} (${customUnits.length} of ${custom.units.length}, rows in ${customTables.length} tables)`)
    // the server's copy of the CN missions follows the new dates
    await runScriptOrThrow(path.join(__dirname, "gen_cn_missions.cjs"), { env: { ...process.env, CN_TRANSLATED_DIR: TRANSLATED }, echo: true })
    // and the server's copy of the CN passes (a pass can be moved too)
    await runScriptOrThrow(path.join(__dirname, "gen_cn_pass_card.cjs"), { env: { ...process.env, CN_TRANSLATED_DIR: TRANSLATED }, echo: true })
    // and the server's copy of the CN shops (event shops follow moved events)
    await runScriptOrThrow(path.join(__dirname, "gen_cn_shops.cjs"), { env: { ...process.env, CN_TRANSLATED_DIR: TRANSLATED }, echo: true })
}

main().catch(e => { console.error(e.stack || e.message); process.exit(1) })
