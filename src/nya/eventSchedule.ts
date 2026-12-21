// Wiring for the event schedule (src/lib/eventSchedule.ts): keeps the schedule in
// .database/event_schedule.json, moves the server's own copies of the moved rows (missions, event
// shop items, event tokens, boss event and raid dates, summon banners), and rebuilds the game's mod
// (.cdn/mods/event_schedule.zip, by scripts/gen_event_schedule_mod.cjs) so the game shows the
// same dates.

import { createHash } from "crypto"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs"
import path from "path"
import catalogData from "../../assets/event_catalog.json"
import missionData from "../../assets/missions.json"
import eventShopData from "../../assets/event_item_shop.json"
import itemRulesData from "../../assets/item_rules.json"
import adventRulesData from "../../assets/advent_event_rules.json"
import raidData from "../../assets/raid_event.json"
import periodicRewardData from "../../assets/periodic_reward.json"
import loginBonusData from "../../assets/login_bonus.json"
import gachaData from "../../assets/gacha.json"
import cnSharedGachaData from "../../assets/gacha_cn_shared.json"
import {
    CatalogEvent, checkEntry, dateFields, EventCatalog, eventWindow, parseSchedule, planRowMoves, remapRecordDates,
    RowMove, Schedule, ScheduleEntry
} from "../lib/eventSchedule"
import { getServerDate } from "../utils"
import getDatabase, { Database } from "../data"
import { cdnDir, cnCdnRoot, cnCopyWindow, cnPatches, compareVersions } from "../lib/cnClient"
import { reloadMods } from "../routes/api/asset"

// global's events, plus the events only the CN client has (assets/event_catalog_cn.json, from
// scripts/gen_event_catalog.cjs --cn): scheduling one of those changes only the CN game files
// (scripts/gen_cn_event_schedule.cjs); global's event mod skips it
// eslint-disable-next-line @typescript-eslint/no-require-imports
const nameFixes = require(path.join(__dirname, "..", "..", "scripts", "cn_name_fixes.cjs")) as Record<string, Record<string, [number, string, string]>>
const catalog = withCnEvents(catalogData as unknown as EventCatalog)

function withCnEvents(global: EventCatalog): EventCatalog {
    const file = path.join(__dirname, "..", "..", "assets", "event_catalog_cn.json")
    if (!existsSync(file)) return global
    try {
        const cn = JSON.parse(readFileSync(file, "utf-8")) as EventCatalog & { shared?: string[] }
        // global's entries the CN files also have (same id and internal name) are in both apps
        const shared = new Set(cn.shared ?? [])
        const known = new Set(global.events.map(e => e.key))
        // a shared event whose English name the translation took from another event shows CN's right one
        // (scripts/cn_name_fixes.cjs, the same fixes the CN game files get), e.g. story event 200024
        const fixedName = (e: CatalogEvent): string => {
            const fix = nameFixes[`master/quest/event/${e.family}.orderedmap`]?.[String(e.id)]
            return shared.has(e.key) && fix && e.name === fix[1] ? fix[2] : e.name
        }
        const tagged = global.events.map(e => ({ ...e, name: fixedName(e), servers: shared.has(e.key) ? ["global", "cn"] : ["global"] } as CatalogEvent))
        const extra = cn.events.filter(e => !known.has(e.key)).map(e => ({ ...e, servers: ["cn"] } as CatalogEvent))
        return { ...global, families: { ...cn.families, ...global.families }, tables: { ...cn.tables, ...global.tables }, events: [...tagged, ...extra] }
    } catch (error) {
        console.error(`[cn] event_catalog_cn.json not read: ${(error as Error).message}`)
        return global
    }
}
const SCHEDULE_FILE = path.join(process.cwd(), ".database", "event_schedule.json")
const MOD_SCRIPT = path.join(__dirname, "..", "..", "scripts", "gen_event_schedule_mod.cjs")
// the same schedule for the CN client: a new CN game-file update (scripts/gen_cn_event_schedule.cjs)
const CN_SCRIPT = path.join(__dirname, "..", "..", "scripts", "gen_cn_event_schedule.cjs")
// the scripts run as worker threads, not second Node processes (the phone companion's embedded Node
// can't start one): scripts/run_script.cjs
type ScriptResult = { code: number, stdout: string, stderr: string }
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { runScript } = require(path.join(__dirname, "..", "..", "scripts", "run_script.cjs")) as { runScript: (file: string, options?: { args?: string[] }) => Promise<ScriptResult> }

/**
 * Builds the slim CN folder (<CDN_DIR>/cn_slim: CN's tables and file names, and the skill preview's art, ~145 MB) at
 * start-up when the full CN game files are here and it's missing, or was made before the art was added (no
 * preview_art.txt, or an older one: scripts/gen_cn_slim.cjs ART_VERSION). A phone copying from this PC needs it
 * for dashboard schedule edits and the Unit editor's skill preview (src/routes/companion.ts); it can't come from GitHub, since it's made from the game's own files.
 */
const CN_SLIM_ART_VERSION = 1 // scripts/gen_cn_slim.cjs ART_VERSION
const artVersion = (dir: string) => { try { return parseInt(readFileSync(path.join(dir, "preview_art.txt"), "utf8"), 10) || 0 } catch { return 0 } }
function buildCnSlimIfMissing() {
    const root = cnCdnRoot()
    const isSlim = (dir: string) => existsSync(path.join(dir, "tables")) && existsSync(path.join(dir, "names.txt"))
    if (!existsSync(root) || isSlim(root)) return // no CN files, or this server runs on the slim set itself (the phone)
    if (process.env.CN_SLIM_DIR && isSlim(path.resolve(process.env.CN_SLIM_DIR))) return
    const out = path.join(cdnDir(), "cn_slim")
    if (isSlim(out) && artVersion(out) >= CN_SLIM_ART_VERSION) return
    console.log(`[cn] ${isSlim(out) ? "adding the skill preview's art to" : "building"} the slim CN folder for phones (.cdn/cn_slim, a few minutes)`)
    runScript(path.join(__dirname, "..", "..", "scripts", "gen_cn_slim.cjs"), { args: [out] }).then(({ code, stdout, stderr }) => {
        if (code !== 0) console.error(`[cn] the slim CN folder could not be built: ${lastLines(stderr || stdout, 3)}`)
        else console.log(`[cn] ${lastLines(stdout, 1)}`)
    })
}
const lastLines = (text: string, n: number) => text.trim().split("\n").slice(-n).join(" ")
let cnRunning = false, cnAgain = false
/** Rebuilds the CN client's schedule update in the background (only when the CN game files are set up). */
/** The units some save has on Mana Board 2 (the CN update keeps their board 2 open, see checkCnClockDependents). */
function unitsOnBoard2(): string[] {
    try {
        const rows = getDatabase(Database.WDFP_DATA).prepare(`SELECT DISTINCT id FROM players_characters WHERE mana_board_index >= 2`).all() as { id: number }[]
        return rows.map(r => String(r.id)).sort()
    } catch {
        return []
    }
}

function rebuildCnSchedule() {
    if (!existsSync(cnCdnRoot())) return
    // tests run on a throwaway save folder, but the builder writes into the server's real .cdn/cn_patches: a test
    // that saved summon rates added a schedule-less update to the real list every run (1.4.3002-1.4.3004)
    if (process.env.STARPOINT_NO_CN_REBUILD === "1") return
    if (cnRunning) { cnAgain = true; return }
    cnRunning = true
    console.log("[cn] rebuilding the CN game update (wait before opening the game)...")
    // read by scripts/gen_cn_event_schedule.cjs
    try { writeFileSync(path.join(process.cwd(), ".database", "cn_mb2_in_use.json"), JSON.stringify(unitsOnBoard2())) } catch { }
    runScript(CN_SCRIPT).then(({ code, stdout, stderr }) => {
        cnRunning = false
        if (code !== 0) console.error(`[cn] schedule update failed: ${lastLines(stderr || stdout, 3)}`)
        else {
            // the build's summary line ("CN schedule 1.4.809: ..."), not its last line (other files it wrote)
            const summary = stdout.split("\n").reverse().find(l => l.startsWith("CN schedule ")) ?? lastLines(stdout, 1)
            console.log(`[cn] game update ready: ${summary.trim()}${cnAgain ? " (another change came in: rebuilding again)" : ". Open the game (or close and reopen it) to get it."}`)
            // the build wrote the CN game's own dates (cn_event_windows.json): the server's steps that use
            // them (the CN dates of the seasonal login bonuses) run again
            applyToServerData()
        }
        if (cnAgain) { cnAgain = false; rebuildCnSchedule() }
    })
}
/** Rebuilds the CN game update now (e.g. after the unit editor saved a change), queued behind a running build. */
export function rebuildCnUpdate() {
    rebuildCnSchedule()
}

/** Whether the CN game update is being rebuilt (or queued to rebuild): opening the game now would get the old one. */
export function cnUpdateBusy(): boolean {
    return cnRunning || cnAgain
}

/**
 * Keeps the highest CN update version this install has seen (a game's report, an update it built or had
 * on its list) in .database/cn_client_version.json; the next build is numbered above it.
 */
function raiseSeenCnVersion(version: string | undefined) {
    if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) return
    const file = path.join(process.cwd(), ".database", "cn_client_version.json")
    let max: string | null = null
    try { max = JSON.parse(readFileSync(file, "utf8")).max ?? null } catch { }
    if (max === null || compareVersions(version, max) > 0) {
        try { writeFileSync(file, JSON.stringify({ max: version })) } catch { }
    }
}
/**
 * Called with the game files' version a CN client reports on its update check. The highest one is kept
 * (.database/cn_client_version.json, read by scripts/gen_cn_event_schedule.cjs, which numbers its next update
 * above it): a phone's server numbers its own updates, so after its update list changes (a Wi-Fi copy, a
 * data pack) a rebuild could otherwise reuse a number the game already has, with other contents, and the
 * game would skip it. Returns true when the client is ahead of `target` (the newest update here): the
 * update is rebuilt above its version, and the client gets that on its next check (a small download)
 * instead of every StarPoint update again.
 */
export function noteCnClientVersion(resVer: string | undefined, target: string): boolean {
    if (resVer === undefined || !/^\d+\.\d+\.\d+$/.test(resVer)) return false
    raiseSeenCnVersion(resVer)
    if (compareVersions(resVer, target) <= 0 || !existsSync(cnCdnRoot())) return false
    if (!cnRunning) {
        console.log(`[cn] the game has update ${resVer}, newer than this server's ${target}: the CN game update is rebuilt above it`)
        rebuildCnSchedule()
    }
    return true
}

/**
 * The CN update has yearly campaign copies only for a few years around the game clock (the CN client
 * scans them all for every event banner). Rebuilds it when the game year gets near the window's edge.
 */
function checkCnCopyWindow() {
    const w = cnCopyWindow()
    if (w === null) return
    const year = getServerDate().getUTCFullYear()
    if (year - 1 < w.from || year + 1 > w.until) {
        console.log(`[cn] game year ${year} is outside the yearly copies (${w.from}-${w.until}): the CN game update is rebuilt`)
        rebuildCnSchedule()
    }
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { scheduleFingerprint, readBuilt } = require(path.join(__dirname, "..", "..", "scripts", "schedule_fingerprint.cjs")) as {
    scheduleFingerprint: (dataDir: string) => string, readBuilt: (dataDir: string) => { fingerprint?: string } | null
}
/**
 * Rebuilds the CN update when the saved schedules aren't the ones it was built from: a save imported with
 * its own schedules, a data pack, a copy from a PC. Without this the client keeps the old tables, and a
 * save naming a yearly copy they lack stops it (C8601). An update with no record (the shared package's or a
 * data pack's) is rebuilt too: nothing says which builder made it, and an older one lacks later fixes. So is
 * one whose update is no longer on the update list (a data pack or a Wi-Fi copy replaced the list).
 */
function checkCnScheduleMatches() {
    if (!existsSync(cnCdnRoot())) return
    const dir = path.join(process.cwd(), ".database")
    const now = scheduleFingerprint(dir)
    const record = readBuilt(dir) as { fingerprint?: string, version?: string } | null
    const built = record?.fingerprint ?? null
    const patches = cnPatches()
    const listed = record?.version !== undefined && patches.some(p => p.version === record.version)
    // whatever this install built or had on its list may be on the game: later builds go above it
    raiseSeenCnVersion(record?.version)
    raiseSeenCnVersion(patches.length > 0 ? patches[patches.length - 1].version : undefined)
    // a custom unit left out because its files weren't there (docs/CUSTOM_UNITS.md) gets in once a newer update
    // is listed (its art update, built on this PC or copied from one)
    const waiting = (record as { customWaitingForFiles?: string[] } | null)?.customWaitingForFiles ?? []
    const newest = patches.length > 0 ? patches[patches.length - 1].version : undefined
    if (waiting.length > 0 && listed && newest !== undefined && record?.version !== undefined && compareVersions(newest, record.version) > 0) {
        console.log(`[cn] custom unit(s) ${waiting.join(", ")} waited for their files and a newer game update is listed: the CN game update is rebuilt`)
        rebuildCnSchedule()
        return
    }
    // an update built before the dashboard showed CN's dates has no cn_event_windows.json yet
    if (now === built && listed && existsSync(path.join(dir, "cn_event_windows.json"))) return
    console.log("[cn] the saved schedules differ from the ones the game update was built from: the CN game update is rebuilt")
    rebuildCnSchedule()
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const LIMITED_BOSSES = require(path.join(__dirname, "..", "..", "scripts", "limited_boss_runs.cjs")) as { runState(nowMs: number): string }
const KIT = require(path.join(__dirname, "..", "..", "scripts", "kit_dates.cjs")) as {
    readKits: (file: string) => unknown, kitState: (kits: unknown, nowMs: number) => string
}
const KIT_FILE = path.join(__dirname, "..", "..", "assets", "kit_dates.json")
/** CN time ("YYYY-MM-DD hh:mm:ss", UTC+8) to ms. */
const cnTimeMs = (text: string) => Date.parse(String(text).replace(" ", "T") + "+08:00")

/**
 * Rebuilds the CN update when the game clock has moved past something the update was built for:
 * - a unit kit date (assets/kit_dates.json): the old or the game's own rows have to be swapped in;
 * - a unit some save has on Mana Board 2 now has its board 2 date ahead of the clock (the clock went
 *   back): the CN client would crash on its board screen (F1009) until the update keeps it open.
 * Runs every 10 minutes and right after the clock is set.
 */
export function checkCnClockDependents() {
    if (!existsSync(cnCdnRoot())) return
    const dir = path.join(process.cwd(), ".database")
    const built = readBuilt(dir) as { kitState?: string } | null
    if (built === null) return // no update yet: the start-up check builds one
    const now = getServerDate().getTime()
    const kits = existsSync(KIT_FILE) ? KIT.readKits(KIT_FILE) : null
    if ((built.kitState ?? "") !== KIT.kitState(kits, now)) {
        console.log("[cn] the game clock crossed a unit kit date: the CN game update is rebuilt")
        rebuildCnSchedule()
        return
    }
    // a limited Boss Battle boss (a Queen) has another run in effect: its quests take that run's dates
    // (scripts/limited_boss_runs.cjs; an update built before this has no state and rebuilds once)
    if ((built as { limitedBossState?: string }).limitedBossState !== LIMITED_BOSSES.runState(now)) {
        console.log("[cn] the game clock moved to another run of a limited Boss Battle boss: the CN game update is rebuilt")
        rebuildCnSchedule()
        return
    }
    let mb2: { keptOpen?: string[], dates?: Record<string, string> } = {}
    try { mb2 = JSON.parse(readFileSync(path.join(dir, "cn_mb2_dates.json"), "utf8")) } catch { return }
    const kept = new Set(mb2.keptOpen ?? [])
    const risky = unitsOnBoard2().filter(id => !kept.has(id) && mb2.dates?.[id] !== undefined && cnTimeMs(mb2.dates[id]) > now)
    if (risky.length > 0) {
        console.log(`[cn] ${risky.length} unit(s) on Mana Board 2 have their board 2 date ahead of the game clock: the CN game update is rebuilt`)
        rebuildCnSchedule()
    }
}

const SALT = "K6R9T9Hz22OpeIGEWB0ui6c6PYFQnJGy"

const fileOf = (logical: string) => {
    const h = createHash("sha1").update(logical + SALT).digest("hex")
    return `production/upload/${h.slice(0, 2)}/${h.slice(2)}`
}

type DatedRecord = Record<string, unknown>

/** The server's own records that copy a row of the game's data: [row key, record]. */
function* serverRecords(): Generator<[string, DatedRecord]> {
    const missionTables: Record<string, string> = {
        "1": "master/mission/regular_mission.orderedmap",
        "2": "master/mission/daily_mission.orderedmap",
        "3": "master/mission/event_mission.orderedmap",
        "4": "master/mission/collect_item_event_mission.orderedmap",
    }
    const missions = (missionData as unknown as { missions: Record<string, Record<string, DatedRecord>> }).missions
    for (const [category, table] of Object.entries(missionTables)) {
        const file = fileOf(table)
        for (const [id, record] of Object.entries(missions[category] ?? {})) yield [`${file}#${id}`, record]
    }

    const shopFile = fileOf("master/shop/event_item_shop.orderedmap")
    for (const byEvent of Object.values(eventShopData as unknown as Record<string, Record<string, Record<string, DatedRecord>>>)) {
        for (const rows of Object.values(byEvent)) for (const [id, record] of Object.entries(rows)) yield [`${shopFile}#${id}`, record]
    }

    const itemFile = fileOf("master/item/item.orderedmap")
    for (const [id, record] of Object.entries((itemRulesData as unknown as { items: Record<string, DatedRecord> }).items)) yield [`${itemFile}#${id}`, record]

    // boss event quests: quest id = event id * 1000 + quest number
    const adventQuestFile = fileOf("master/quest/event/advent_event_quest.orderedmap")
    for (const [questId, record] of Object.entries((adventRulesData as unknown as { quests: Record<string, DatedRecord> }).quests)) {
        const id = Number(questId)
        yield [`${adventQuestFile}#${Math.floor(id / 1000)}/${id % 1000}`, record]
    }

    const raidFile = fileOf("master/quest/event/raid_event.orderedmap")
    for (const [id, record] of Object.entries((raidData as unknown as { events: Record<string, DatedRecord> }).events)) yield [`${raidFile}#${id}`, record]

    const pointFile = fileOf("master/reward/periodic_reward_point.orderedmap")
    for (const [id, record] of Object.entries((periodicRewardData as unknown as { points: Record<string, DatedRecord> }).points)) yield [`${pointFile}#${id}`, record]

    // a login bonus group's rows are "<group>/<day>"; the group follows its first day's row
    const bonusFile = fileOf("master/bonus/login_bonus.orderedmap")
    for (const [group, record] of Object.entries((loginBonusData as unknown as { groups: Record<string, DatedRecord> }).groups)) yield [`${bonusFile}#${group}/1`, record]

    const gachaFile = fileOf("master/gacha/gacha.orderedmap")
    for (const [id, record] of Object.entries(gachaData as unknown as Record<string, DatedRecord>)) yield [`${gachaFile}#${id}`, record]
}

// untouched date fields of every server record, so a new schedule always starts from the originals
const originals = new WeakMap<DatedRecord, Record<string, string>>()

let schedule: Schedule = { entries: [] }
let lastProblems: string[] = []
let lastConflicts: string[] = []
let modStatus: { state: "idle" | "building" | "failed", message: string } = { state: "idle", message: "" }

// later steps that change the same server records (the yearly campaigns), run after every move
const serverDataSteps: ((moves: Map<string, RowMove>) => void)[] = []

/** Adds a step run after the event schedule moves the server's records (and each time it does again). */
export function addServerDataStep(step: (moves: Map<string, RowMove>) => void) {
    serverDataSteps.push(step)
}

/** The key of a server record in the moves (see serverRecords). */
export const serverRecordKey = (table: string, rowPath: string) => `${fileOf(table)}#${rowPath}`

/** Puts the server's records back to their original dates, moves the scheduled ones, then runs the later steps. */
export function applyEventScheduleToServerData(): number {
    return applyToServerData()
}

function applyToServerData() {
    const { moves, conflicts } = planRowMoves(catalog, schedule)
    lastConflicts = conflicts
    let moved = 0
    for (const [key, record] of serverRecords()) {
        let original = originals.get(record)
        if (original === undefined) {
            original = dateFields(record)
            originals.set(record, original)
        }
        if (Object.keys(original).length === 0) continue
        const move: RowMove | undefined = moves.get(key)
        remapRecordDates(record, original, move)
        if (move !== undefined) moved++
    }
    for (const step of serverDataSteps) step(moves)
    return moved
}

function saveSchedule() {
    mkdirSync(path.dirname(SCHEDULE_FILE), { recursive: true })
    writeFileSync(SCHEDULE_FILE, JSON.stringify({ entries: schedule.entries }, null, 1))
}

/** Where the game's mod is (being) updated. */
export const getScheduleModStatus = () => modStatus

/**
 * Rebuilds the game's mod from the saved schedules (events and yearly campaigns), then tells the game
 * a new download is ready.
 */
export function rebuildMod(): Promise<void> {
    modStatus = { state: "building", message: "Updating the game's data files..." }
    // the CN client's update doesn't depend on the global one: it is rebuilt either way
    rebuildCnSchedule()
    // a CN-only setup (the shared package) has no global game files to build the global mod from
    if (!existsSync(path.join(cdnDir(), "en", "entities"))) {
        modStatus = { state: "idle", message: "Schedule saved (CN game update rebuilding)." }
        return Promise.resolve()
    }
    return runScript(MOD_SCRIPT).then(({ code, stdout, stderr }) => {
        if (code !== 0) {
            modStatus = { state: "failed", message: `The game's data files could not be updated: ${lastLines(stderr || stdout, 3)}` }
            console.error(modStatus.message)
        } else {
            reloadMods()
            modStatus = { state: "idle", message: lastLines(stdout, 1) }
        }
    })
}

/**
 * Loads the saved schedule and moves the server's data to match. Call once when the server starts.
 */
export function initEventSchedule() {
    // first check after a minute: the server clock (initServerClock) is set after this runs
    setTimeout(checkCnCopyWindow, 60 * 1000).unref()
    setInterval(checkCnCopyWindow, 10 * 60 * 1000).unref()
    setTimeout(checkCnScheduleMatches, 5 * 1000).unref()
    setTimeout(checkCnClockDependents, 70 * 1000).unref()
    setTimeout(buildCnSlimIfMissing, 20 * 1000).unref()
    setInterval(checkCnClockDependents, 10 * 60 * 1000).unref()
    if (existsSync(SCHEDULE_FILE)) {
        try {
            const { schedule: loaded, problems } = parseSchedule(JSON.parse(readFileSync(SCHEDULE_FILE, "utf-8")), catalog)
            schedule = loaded
            lastProblems = problems
            for (const problem of problems) console.warn(`Event schedule: ${problem} (skipped)`)
        } catch (error) {
            console.error(`Could not read the event schedule: ${(error as Error).message}`)
        }
    }
    if (schedule.entries.length === 0) return
    const moved = applyEventScheduleToServerData()
    console.log(`Event schedule: ${schedule.entries.length} event(s) moved (${moved} server records).`)
}

export interface EventOverview {
    key: string,
    /** Which apps it is in: ["global"], ["cn"] or both. */
    servers: ("global" | "cn")[],
    family: string,
    familyLabel: string,
    id: string,
    name: string,
    rerun: boolean,
    original: { start: string, end: string, close: string },
    /** When the CN game runs it when it isn't moved (its own dates in CN's data), or null when unknown. */
    cn: { start: string, end: string } | null,
    scheduled: { start: string, end: string, moveBanners: boolean, skipBanners: string[] } | null,
    rowCount: number,
    bannerCount: number,
    bannerType: "unit" | "armament" | null, // summon banners only
    image: string | null, // URL of the event's banner picture
    banners: { name: string, image: string | null }[], // summon banners that opened with it
    /** Summon banners: the featured (rate-up) unit or armament ids, global's and CN's version. Not shown;
     *  the dashboard's search finds a banner by their names. */
    featured: number[],
    state: "upcoming" | "live" | "ended"
}

type PoolEntry = { id: number, isRateUp?: boolean }
type GachaPools = Record<string, { pool?: Record<string, PoolEntry[]> }>
/** A summon banner's featured ids (both apps' versions of the banner number). */
function featuredIds(id: string): number[] {
    const out = new Set<number>()
    for (const source of [gachaData as unknown as GachaPools, cnSharedGachaData as unknown as GachaPools]) {
        for (const entries of Object.values(source[id]?.pool ?? {})) {
            for (const entry of entries) if (entry.isRateUp) out.add(entry.id)
        }
    }
    return [...out]
}

/** Every event's own dates in CN's data (.database/cn_event_windows.json, written by each CN update build), or null. */
let cnWindowsCache: { mtimeMs: number, windows: Record<string, { start: string, end: string, copyOf?: string }> } | null = null
export function cnEventWindows(): Record<string, { start: string, end: string, copyOf?: string }> | null {
    const file = path.join(process.cwd(), ".database", "cn_event_windows.json")
    try {
        const mtimeMs = statSync(file).mtimeMs
        if (cnWindowsCache === null || cnWindowsCache.mtimeMs !== mtimeMs) cnWindowsCache = { mtimeMs, windows: JSON.parse(readFileSync(file, "utf8")) }
        return cnWindowsCache.windows
    } catch {
        return null
    }
}

const imageUrl = (id: string | null | undefined) => id ? `/api/server/event-image/${id}.png` : null

/** Where the dashboard's copy of a game picture is (see scripts/gen_event_catalog.cjs), or null. */
export function eventImagePath(id: string): string | null {
    if (!/^[0-9a-f]{40}$/.test(id)) return null
    const file = path.join(cdnDir(), "dashboard_images", `${id}.png`)
    return existsSync(file) ? file : null
}

const iso = (ms: number) => new Date(ms).toISOString()

/** Every event with its original dates, its scheduled dates (if any) and whether it's on now. */
export function getEventOverview(): { serverDate: string, events: EventOverview[], problems: string[], conflicts: string[], mod: typeof modStatus } {
    const now = getServerDate().getTime()
    const events: EventOverview[] = []
    const cnDates = cnEventWindows()
    for (const event of catalog.events) {
        const window = eventWindow(event)
        if (window === null) continue
        const entry = schedule.entries.find(e => e.key === event.key) ?? null
        const cnWindow = cnDates?.[event.key] ?? null
        // CN's own copy of a banner, hidden in the game: its original (the same banner, CN's settings) is listed instead
        if (cnWindow?.copyOf && !entry) continue
        const cn = cnWindow ? { start: cnWindow.start, end: cnWindow.end } : null
        // an event that isn't moved runs on its CN dates in the CN game (the game this server is for)
        const start = entry ? Date.parse(entry.start) : cn ? Date.parse(cn.start) : window.start
        const end = entry ? Date.parse(entry.end) : cn ? Date.parse(cn.end) : window.end
        events.push({
            key: event.key,
            servers: event.servers ?? ["global"],
            family: event.family,
            familyLabel: catalog.families[event.family] ?? event.family,
            id: event.id,
            name: event.name,
            rerun: event.rerunOf !== null,
            original: { start: iso(window.start), end: iso(window.end), close: iso(window.close) },
            cn,
            scheduled: entry ? { start: entry.start, end: entry.end, moveBanners: entry.moveBanners, skipBanners: entry.skipBanners ?? [] } : null,
            rowCount: event.rowCount,
            bannerCount: Object.values(event.banners).reduce((n, list) => n + list.length, 0),
            image: imageUrl(event.image),
            bannerType: event.bannerType ?? null,
            banners: (event.bannerInfo ?? []).map(b => ({ id: b.id, name: b.name, image: imageUrl(b.image) })),
            featured: event.family === "gacha" ? featuredIds(event.id) : [],
            state: now < start ? "upcoming" : now <= end ? "live" : "ended"
        })
    }
    return { serverDate: iso(now), events, problems: lastProblems, conflicts: lastConflicts, mod: modStatus }
}

/**
 * Adds or replaces an event's schedule entry, then updates the server's data and the game's mod.
 *
 * @returns null when saved, or why it wasn't.
 */
export async function setEventSchedule(entry: ScheduleEntry): Promise<string | null> {
    const others = schedule.entries.filter(e => e.key !== entry.key)
    const problem = checkEntry(entry, catalog, others)
    if (problem !== null) return problem
    schedule = { entries: [...others, entry] }
    saveSchedule()
    applyToServerData()
    await rebuildMod()
    return null
}

/**
 * Adds or replaces several events' schedule entries at once (one update of the game's files).
 *
 * @returns null when saved, or why not (nothing is saved then).
 */
export async function setEventSchedules(entries: ScheduleEntry[]): Promise<string | null> {
    if (entries.length === 0) return "no events were picked"
    const keys = new Set(entries.map(e => e.key))
    if (keys.size !== entries.length) return "an event was picked twice"
    const kept = schedule.entries.filter(e => !keys.has(e.key))
    const accepted: ScheduleEntry[] = [...kept]
    for (const given of entries) {
        // a group change keeps the banners an event was already set to leave behind
        const previous = schedule.entries.find(e => e.key === given.key)
        const entry = given.skipBanners === undefined && previous?.skipBanners ? { ...given, skipBanners: previous.skipBanners } : given
        const problem = checkEntry(entry, catalog, accepted)
        if (problem !== null) return `${catalog.events.find(e => e.key === entry.key)?.name ?? entry.key}: ${problem}`
        accepted.push(entry)
    }
    schedule = { entries: accepted }
    saveSchedule()
    applyToServerData()
    await rebuildMod()
    return null
}

/**
 * Puts several events back on their original dates at once.
 *
 * @returns How many were scheduled.
 */
export async function removeEventSchedules(keys: string[]): Promise<number> {
    const before = schedule.entries.length
    schedule = { entries: schedule.entries.filter(e => !keys.includes(e.key)) }
    const removed = before - schedule.entries.length
    if (removed === 0) return 0
    saveSchedule()
    applyToServerData()
    await rebuildMod()
    return removed
}

/**
 * Removes an event's schedule entry (it goes back to its original dates).
 *
 * @returns Whether there was one.
 */
export async function removeEventSchedule(key: string): Promise<boolean> {
    const before = schedule.entries.length
    schedule = { entries: schedule.entries.filter(e => e.key !== key) }
    if (schedule.entries.length === before) return false
    saveSchedule()
    applyToServerData()
    await rebuildMod()
    return true
}
