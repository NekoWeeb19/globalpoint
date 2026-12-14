// The co-op partner pool (dashboard, player page): a save's own list of COM partner teams, made of any units and
// armaments, owned or not. Each co-op room draws its two partners from it at random by weight (src/lib/coop.ts
// drawPoolTeams); the usual order (dashboard picks, "NPC" parties, the strongest) fills a slot the pool can't.
// Kept in the save's database, so it moves with save export/import.

import { readFileSync } from "fs"
import path from "path"
import getDatabase, { Database } from "../data"
import { getCharacterDataSync, getCharacterManaNodesSync } from "../lib/assets"
import { characterExpCaps, characterMaxOverLimits, cnCharacterExpCaps } from "../lib/character"
import { evolutionLevelFromManaNodes } from "../lib/characterEvolution"
import {
    CoopCharacter, CoopParty, POOL_DEFAULT_ELEMENT_BOOST, POOL_FILE_FORMAT, POOL_FILE_VERSION, POOL_MAX_ELEMENT_BOOST, POOL_MAX_TEAMS,
    PoolTeam, PoolUnit, UnitLookup, checkPoolTeams, drawPoolTeams, normalizePoolTeam, poolFileTeams,
} from "../lib/coop"

let tablesReady = false
function db() {
    const database = getDatabase(Database.WDFP_DATA)
    if (!tablesReady) {
        database.prepare(`CREATE TABLE IF NOT EXISTS players_coop_partner_pool (
            player_id INTEGER NOT NULL,
            position INTEGER NOT NULL,
            team TEXT NOT NULL,
            PRIMARY KEY (player_id, position),
            FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
        )`).run()
        database.prepare(`CREATE TABLE IF NOT EXISTS players_coop_partner_pool_settings (
            player_id INTEGER NOT NULL PRIMARY KEY,
            element_boost REAL NOT NULL,
            FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
        )`).run()
        tablesReady = true
    }
    return database
}

/** Units as the pool needs them: rarity and element from the game data (custom units included). */
export const unitLookup: UnitLookup = (id: number) => {
    const data = getCharacterDataSync(id)
    return data === null ? null : { rarity: data.rarity, element: data.element }
}

export interface PoolState {
    teams: PoolTeam[]
    /** A team of the stage's recommended element is drawn this many times as often. */
    elementBoost: number
}

export function getCoopPartnerPoolSync(playerId: number): PoolState {
    const database = db()
    const rows = database.prepare("SELECT team FROM players_coop_partner_pool WHERE player_id = ? ORDER BY position").all(playerId) as { team: string }[]
    const teams: PoolTeam[] = []
    for (const row of rows) {
        // a team saved earlier that no longer checks out (a custom unit removed since) is left out, not an error
        try {
            const checked = normalizePoolTeam(JSON.parse(row.team), unitLookup, characterMaxOverLimits, teams.length)
            if (checked.ok) teams.push(checked.team)
        } catch { /* unreadable row */ }
    }
    const settings = database.prepare("SELECT element_boost FROM players_coop_partner_pool_settings WHERE player_id = ?").get(playerId) as { element_boost: number } | undefined
    return { teams, elementBoost: settings?.element_boost ?? POOL_DEFAULT_ELEMENT_BOOST }
}

/** Replaces the save's pool with these teams (in this order) and sets the element boost. Nothing is saved if any team is refused. */
export function setCoopPartnerPoolSync(playerId: number, rawTeams: unknown, rawBoost: unknown): { ok: true, pool: PoolState } | { ok: false, message: string } {
    if (!Array.isArray(rawTeams)) return { ok: false, message: "teams must be a list." }
    if (rawTeams.length > POOL_MAX_TEAMS) return { ok: false, message: `The pool holds at most ${POOL_MAX_TEAMS} teams.` }
    const boost = rawBoost === undefined || rawBoost === null || rawBoost === "" ? POOL_DEFAULT_ELEMENT_BOOST : Number(rawBoost)
    if (!Number.isFinite(boost) || boost < 1 || boost > POOL_MAX_ELEMENT_BOOST) return { ok: false, message: `The element boost must be from 1 to ${POOL_MAX_ELEMENT_BOOST}.` }
    const teams: PoolTeam[] = []
    for (const [index, raw] of rawTeams.entries()) {
        const checked = normalizePoolTeam(raw, unitLookup, characterMaxOverLimits, index)
        if (!checked.ok) return checked
        teams.push(checked.team)
    }
    const database = db()
    database.transaction(() => {
        database.prepare("DELETE FROM players_coop_partner_pool WHERE player_id = ?").run(playerId)
        const insert = database.prepare("INSERT INTO players_coop_partner_pool (player_id, position, team) VALUES (?, ?, ?)")
        teams.forEach((team, position) => insert.run(playerId, position, JSON.stringify(team)))
        database.prepare(`INSERT INTO players_coop_partner_pool_settings (player_id, element_boost) VALUES (?, ?)
            ON CONFLICT (player_id) DO UPDATE SET element_boost = excluded.element_boost`).run(playerId, boost)
    })()
    console.log(`[co-op] Player ${playerId}: partner pool saved (${teams.filter(t => t.enabled).length} of ${teams.length} team(s) on, element boost x${boost}).`)
    return { ok: true, pool: { teams, elementBoost: boost } }
}

/** A pool unit as a co-op character: the highest level its uncap allows, with the chosen Mana Boards learned. */
export function poolCharacter(unit: PoolUnit | null, cn: boolean): CoopCharacter | null {
    if (unit === null) return null
    const data = getCharacterDataSync(unit.id)
    if (data === null) return null
    const caps = (cn ? cnCharacterExpCaps : characterExpCaps)[data.rarity] ?? []
    const uncap = Math.min(unit.uncap, characterMaxOverLimits[data.rarity] ?? 0, Math.max(caps.length - 1, 0))
    const boardOne = getCharacterManaNodesSync(unit.id, 1) ?? {}
    const boards = unit.manaBoards >= 2 ? [boardOne, getCharacterManaNodesSync(unit.id, 2) ?? {}] : unit.manaBoards === 1 ? [boardOne] : []
    const manaNodeIds = boards.flatMap(board => Object.keys(board).map(Number)).filter(Number.isInteger)
    return {
        id: unit.id,
        evolutionLevel: evolutionLevelFromManaNodes(boardOne, new Set(manaNodeIds)),
        exp: caps[uncap] ?? 0,
        overLimitStep: uncap,
        manaNodeIds,
    }
}

/** A pool team as a co-op party. */
export function poolParty(team: PoolTeam, cn: boolean): CoopParty {
    return {
        characters: team.units.map(u => poolCharacter(u, cn)),
        unisonCharacters: team.unisonUnits.map(u => poolCharacter(u, cn)),
        equipments: team.armaments.map(a => a === null ? null : { id: a.id, level: a.level, enhancementLevel: a.augment }),
        abilitySoulIds: [...team.souls],
    }
}

/** This room's draw from the save's pool (0-2 teams), as parties. */
export function drawPoolPartners(playerId: number, stageElement: number | undefined, cn: boolean, random: () => number = Math.random): { name: string, party: CoopParty }[] {
    const { teams, elementBoost } = getCoopPartnerPoolSync(playerId)
    return drawPoolTeams(teams, unitLookup, stageElement, elementBoost, random)
        .map(team => ({ name: team.name, party: poolParty(team, cn) }))
        .filter(p => p.party.characters.some(c => c !== null))
}

/**
 * The starter teams (assets/coop_partner_pool_starter.json): five per element, weak, moderate and whale, for the
 * dashboard's "Add starter teams". Checked like saved teams; a team this server's game data can't take is left out.
 */
export function starterPoolTeamsSync(): PoolTeam[] {
    let raw: { teams?: unknown[] }
    try {
        raw = JSON.parse(readFileSync(path.join(__dirname, "..", "..", "assets", "coop_partner_pool_starter.json"), "utf8"))
    } catch (error) {
        console.error(`[co-op] starter pool not read: ${(error as Error).message}`)
        return []
    }
    const teams: PoolTeam[] = []
    for (const [index, team] of (Array.isArray(raw.teams) ? raw.teams : []).entries()) {
        const checked = normalizePoolTeam(team, unitLookup, characterMaxOverLimits, index)
        if (checked.ok) teams.push(checked.team)
        else console.warn(`[co-op] starter pool: ${checked.message}`)
    }
    return teams
}

/**
 * The save's pool as a file to share (dashboard: Export pool). `names` (unit id -> name) adds each team's unit names as
 * "_who", for people reading the file; importing ignores it.
 */
export function exportCoopPartnerPoolSync(playerId: number, names?: ReadonlyMap<number, string>) {
    const { teams, elementBoost } = getCoopPartnerPoolSync(playerId)
    const who = (list: (PoolUnit | null)[]) => list.filter((u): u is PoolUnit => u !== null).map(u => names?.get(u.id) ?? `#${u.id}`)
    return {
        format: POOL_FILE_FORMAT,
        version: POOL_FILE_VERSION,
        exported: new Date().toISOString(),
        elementBoost,
        teams: teams.map(team => names ? { ...team, _who: { main: who(team.units), unison: who(team.unisonUnits) } } : team),
    }
}

/** An imported file's teams, checked (dashboard: Import teams). Null when the file holds no teams. */
export function checkImportedPoolSync(raw: unknown): { teams: PoolTeam[], refused: { number: number, message: string }[], elementBoost?: number } | null {
    const found = poolFileTeams(raw)
    if (found === null) return null
    return { ...checkPoolTeams(found.teams, unitLookup, characterMaxOverLimits), ...(found.elementBoost !== undefined ? { elementBoost: found.elementBoost } : {}) }
}
