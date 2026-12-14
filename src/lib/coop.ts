// Co-op (multiplayer) battles played alone with COM partners: the pure parts.
//
// The protocol follows the Chinese StarPoint fork (src/multi/, docs/protocol/multi-battle.md), worked
// out from its client, and the global recordings in docs/routes/multi_battle_quest_*.md. The partners
// are the player's own parties: on global the server's /summon handed out other players' teams;
// here there are no other players, so the player's saved parties stand in.
//
// Two party formats exist and must not be mixed:
// - HTTP /summon (as recorded on global): snake_case, mana_node_ids a list, plain null slots.
// - The battle connection's session party (as in the fork): camelCase equipment and cores, every slot
//   wrapped as an Option ([0, value] or [1] for empty), mana_node_ids a map { nodeId: awakeLevel }.
//   Global has no node awakening, so the map's values are 0; COOP_MANA_NODE_FORMAT=list sends a list
//   instead, in case the global client expects that.

export type Option<T> = readonly [0, T] | readonly [1]
const some = <T>(value: T): Option<T> => [0, value]
const none = <T>(): Option<T> => [1]

export interface CoopCharacter {
    id: number
    evolutionLevel: number
    exp: number
    overLimitStep: number
    manaNodeIds: number[]
    exBoost?: { statusId: number, abilityIdList: number[] }
}

export interface CoopEquipment {
    id: number
    level: number
    enhancementLevel: number
}

/** A party with its units and armaments looked up (null for an empty slot or a missing unit). */
export interface CoopParty {
    characters: (CoopCharacter | null)[]
    unisonCharacters: (CoopCharacter | null)[]
    equipments: (CoopEquipment | null)[]
    abilitySoulIds: (number | null)[]
}

export type ManaNodeFormat = "map" | "list"

const three = <T>(list: (T | null | undefined)[]): (T | null)[] => [0, 1, 2].map(i => list[i] ?? null)

function sessionCharacter(c: CoopCharacter | null, format: ManaNodeFormat): Option<object> {
    if (c === null) return none()
    return some({
        id: c.id,
        evolution_level: c.evolutionLevel,
        exp: c.exp,
        over_limit_step: c.overLimitStep,
        mana_node_ids: format === "list" ? [...c.manaNodeIds] : Object.fromEntries(c.manaNodeIds.map(id => [String(id), 0])),
        ex_boost: c.exBoost && c.exBoost.abilityIdList.length > 0
            ? some({ ability_id_list: [...c.exBoost.abilityIdList], status_id: c.exBoost.statusId })
            : none(),
        illustration_settings: none(),
    })
}

/**
 * The party as the battle connection sends it (Welcome, Mates, Start), in the shape the global game
 * itself sends (its Enter message): the CN fork's fields plus `options: null`, Mana nodes a list.
 */
export function sessionParty(party: CoopParty, format: ManaNodeFormat = "list") {
    return {
        equipments: three(party.equipments).map(e => e === null ? none() : some({ level: e.level, equipmentId: e.id, enhancementLevel: e.enhancementLevel })),
        abilitySoulIds: three(party.abilitySoulIds).map(id => id === null ? none() : some(id)),
        options: null,
        unison_characters: three(party.unisonCharacters).map(c => sessionCharacter(c, format)),
        characters: three(party.characters).map(c => sessionCharacter(c, format)),
    }
}

/**
 * The party as HTTP /summon returns it (the recorded global shape). The CN client reads mana_node_ids
 * as a map { node id: awake level } here too (a list stops it with C8601, "key=0").
 */
export function summonParty(party: CoopParty, format: ManaNodeFormat = "list") {
    const character = (c: CoopCharacter | null) => c === null ? null : {
        id: c.id,
        mana_node_ids: format === "map" ? Object.fromEntries(c.manaNodeIds.map(id => [String(id), 0])) : [...c.manaNodeIds],
        evolution_level: c.evolutionLevel,
        exp: c.exp,
        over_limit_step: c.overLimitStep,
    }
    return {
        characters: three(party.characters).map(character),
        unison_characters: three(party.unisonCharacters).map(character),
        equipments: three(party.equipments).map(e => e === null ? null : { equipment_id: e.id, level: e.level, enhancement_level: e.enhancementLevel }),
        ability_soul_ids: three(party.abilitySoulIds),
    }
}

export interface CoopPlayerInfo {
    viewerId: number
    name: string
    rank: number
    degreeId: number
    mainCharacterId: number
}

/**
 * A room member entry: the host, or a COM partner. Exactly the fields the global game sends for itself
 * in its Enter message (logged from the game; the CN fork's version has isHost, isNewbie,
 * mainCharacterId and currentPartyId, which the global game doesn't, and lacks comId, which it needs):
 * comId is null for a player and the partner's number for a COM.
 */
export function memberEntry(
    player: CoopPlayerInfo,
    party: CoopParty,
    connectionId: string,
    options: { comId?: number, name?: string, viewerId?: number, format?: ManaNodeFormat, entryTime: number, playerRoleKind?: number }
) {
    const isCom = options.comId !== undefined
    return {
        party: sessionParty(party, options.format),
        viewerId: options.viewerId ?? player.viewerId,
        comId: isCom ? options.comId : null,
        autoSpeedLevel: 1,
        skillAbilityBehaviorMode: 1,
        autoplayMode: isCom,
        autoStart: false,
        rank: player.rank,
        playerRoleKind: options.playerRoleKind ?? (isCom ? 99 : 1),
        dashBehaviorMode: 1,
        allowHealFromOtherPlayers: true,
        autoskillMode: 1,
        entryTime: options.entryTime,
        connectionId,
        name: options.name ?? player.name,
        state: [0],
        degreeId: player.degreeId,
    }
}

/** A saved party, by its global id (1-120: group (id-1)/10+1, slot (id-1)%10+1). */
export interface SavedParty {
    partyId: number
    name: string
    characterIds: (number | null)[]
    /** Total EXP of its main units, to rank parties by how built-up they are. */
    strength: number
}

// Element words in a party name (0 fire ... 5 dark, as in Element and assets/quest_elements.json). English words
// are whole words ("Light" isn't found in "Lightning"); the CN/JP characters anywhere in the name.
const ELEMENT_WORDS: Record<string, number> = { fire: 0, water: 1, thunder: 2, lightning: 2, wind: 3, light: 4, dark: 5 }
const ELEMENT_CHARACTERS: Record<string, number> = { "火": 0, "水": 1, "雷": 2, "风": 3, "風": 3, "光": 4, "暗": 5 }

/**
 * The element a party's name gives it ("Thunder NPC", "[Water NPC]", "火 NPC"), or undefined when it names
 * none, or more than one.
 */
export function partyNameElement(name: string): number | undefined {
    const found = new Set<number>()
    for (const word of name.toLowerCase().split(/[^a-z]+/)) if (word in ELEMENT_WORDS) found.add(ELEMENT_WORDS[word])
    for (const character of name) if (character in ELEMENT_CHARACTERS) found.add(ELEMENT_CHARACTERS[character])
    return found.size === 1 ? [...found][0] : undefined
}

/**
 * The two parties that partner the player: parties named with "NPC" first (as in the fork), then the
 * player's other strongest parties, never the party the player is using; if there aren't enough, the
 * player's own party fills in. When the stage's recommended element is known, the "NPC" parties named
 * with that element ("Thunder NPC") come first, then "NPC" parties with no element, then the others.
 * Parties picked on the dashboard (`chosen`, the save's co-op partners) come before all of these, in their order,
 * when they still exist, have units and aren't the party in use.
 */
export function pickPartnerParties(parties: SavedParty[], currentPartyId: number, stageElement?: number, chosen: number[] = []): number[] {
    const usable = parties.filter(p => p.partyId !== currentPartyId && p.characterIds.some(id => id !== null))
    const picks = [...new Set(chosen)].map(id => usable.find(p => p.partyId === id)).filter((p): p is SavedParty => p !== undefined)
    const rank = (p: SavedParty) => {
        if (stageElement === undefined) return 0
        const element = partyNameElement(p.name)
        return element === stageElement ? 0 : element === undefined ? 1 : 2
    }
    const named = usable.filter(p => !picks.includes(p) && p.name.toUpperCase().includes("NPC"))
        .map((p, order) => ({ p, order })).sort((a, b) => rank(a.p) - rank(b.p) || a.order - b.order).map(x => x.p)
    const rest = usable.filter(p => !picks.includes(p) && !named.includes(p)).sort((a, b) => b.strength - a.strength || a.partyId - b.partyId)
    const picked = [...picks, ...named, ...rest].slice(0, 2).map(p => p.partyId)
    while (picked.length < 2) picked.push(currentPartyId)
    return picked
}

/** The global party id's group and slot. */
export function partyGroupSlot(partyId: number): { group: number, slot: number } | null {
    if (!Number.isInteger(partyId) || partyId < 1 || partyId > 120) return null
    return { group: Math.floor((partyId - 1) / 10) + 1, slot: ((partyId - 1) % 10) + 1 }
}

/** A six-digit room number not already in use. */
export function newRoomNumber(inUse: (roomNumber: string) => boolean, random: () => number = Math.random): string {
    for (let i = 0; i < 1000; i++) {
        const number = String(100000 + Math.floor(random() * 900000))
        if (!inUse(number)) return number
    }
    throw new Error("No free room number.")
}

/** Splits a TCP stream into its \0-terminated JSON frames; returns the frames and the unfinished rest. */
export function splitFrames(buffer: string): { frames: unknown[], rest: string, invalid: number } {
    const parts = buffer.split("\0")
    const rest = parts.pop() ?? ""
    const frames: unknown[] = []
    let invalid = 0
    for (const part of parts) {
        if (part.trim() === "") continue
        try { frames.push(JSON.parse(part)) } catch { invalid++ }
    }
    return { frames, rest, invalid }
}

// --- the partner pool --------------------------------------------------------------------------------
//
// A save's own list of COM partner teams (dashboard, player page: "Co-op partner pool"), built from any units and
// armaments, owned or not. Each room draws its two partners from the teams that are on, at random by weight, without
// drawing the same team twice; a team of the stage's recommended element has its weight multiplied by the pool's
// element boost. Stored in the save's database (src/nya/coopPartnerPool.ts); turned into parties there.

/** A unit in a pool team: which unit, how far uncapped, and which Mana Boards are learned. */
export interface PoolUnit {
    id: number
    /** Over limit steps (0 to the rarity's max, higher counts as the max); the unit is at the highest level that uncap allows. */
    uncap: number
    /** 0 no Mana Board nodes, 1 every node of Board 1, 2 every node of Boards 1 and 2. */
    manaBoards: number
}

export interface PoolArmament {
    id: number
    /** The armament's level (awakening), 1 to its max. */
    level: number
    /** Its augment level (0 for none). */
    augment: number
}

/** "auto": the element most of its main units share; "none": never boosted; 0-5: fire ... dark. */
export type PoolElement = "auto" | "none" | number

export interface PoolTeam {
    name: string
    enabled: boolean
    /** How often it's drawn compared with the other teams: 1 to 100. */
    weight: number
    element: PoolElement
    units: (PoolUnit | null)[]
    unisonUnits: (PoolUnit | null)[]
    armaments: (PoolArmament | null)[]
    /** Ability soul slots: armament ids. */
    souls: (number | null)[]
}

export const POOL_MAX_TEAMS = 50
export const POOL_MAX_WEIGHT = 100
export const POOL_DEFAULT_ELEMENT_BOOST = 3
export const POOL_MAX_ELEMENT_BOOST = 20
const MAX_ARMAMENT_LEVEL = 10
const MAX_AUGMENT = 50

/** What validating a team needs to know about units: their rarity and element, or null for a unit the game doesn't have. */
export type UnitLookup = (id: number) => { rarity: number, element: number } | null

const int = (value: unknown): number | null => {
    const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value
    return typeof n === "number" && Number.isInteger(n) ? n : null
}

/**
 * Checks and tidies a team sent by the dashboard: whole numbers in range, three slots of each kind, a known unit in
 * every filled unit slot, at least one main unit. Returns the team or why it can't be saved.
 */
export function normalizePoolTeam(raw: unknown, lookup: UnitLookup, maxUncaps: Readonly<Record<number, number>>, index = 0): { ok: true, team: PoolTeam } | { ok: false, message: string } {
    const r = (raw ?? {}) as Record<string, unknown>
    const label = typeof r.name === "string" && r.name.trim() ? `"${r.name.trim()}"` : `Team ${index + 1}`
    const fail = (message: string) => ({ ok: false as const, message: `${label}: ${message}` })
    const name = (typeof r.name === "string" ? r.name.trim() : "").slice(0, 40) || `Team ${index + 1}`

    const weight = int(r.weight) ?? 10
    if (weight < 1 || weight > POOL_MAX_WEIGHT) return fail(`the weight must be from 1 to ${POOL_MAX_WEIGHT}.`)

    let element: PoolElement = "auto"
    if (r.element === "none" || r.element === null) element = "none"
    else if (r.element !== undefined && r.element !== "auto" && r.element !== "") {
        const e = int(r.element)
        if (e === null || e < 0 || e > 5) return fail("unknown element.")
        element = e
    }

    const units = (list: unknown, what: string): (PoolUnit | null)[] | string => {
        const slots = Array.isArray(list) ? list : []
        const out: (PoolUnit | null)[] = []
        for (let i = 0; i < 3; i++) {
            const u = slots[i] as Record<string, unknown> | null | undefined
            const id = u && typeof u === "object" ? int(u.id) : null
            if (id === null || id === 0) { out.push(null); continue }
            const data = lookup(id)
            if (data === null) return `${what} ${i + 1}: there is no unit ${id}.`
            const max = maxUncaps[data.rarity] ?? 0
            // above the rarity's max (picked before the names loaded, say) is the max
            const uncap = Math.min(int(u!.uncap) ?? max, max)
            if (uncap < 0) return `${what} ${i + 1}: the uncap can't be below 0.`
            const manaBoards = int(u!.manaBoards) ?? 2
            if (manaBoards < 0 || manaBoards > 2) return `${what} ${i + 1}: Mana Boards must be 0, 1 or 2.`
            out.push({ id, uncap, manaBoards })
        }
        return out
    }
    const main = units(r.units, "unit")
    if (typeof main === "string") return fail(main)
    if (!main.some(u => u !== null)) return fail("it needs at least one main unit.")
    const unison = units(r.unisonUnits, "unison unit")
    if (typeof unison === "string") return fail(unison)
    const used = [...main, ...unison].filter((u): u is PoolUnit => u !== null).map(u => u.id)
    if (new Set(used).size !== used.length) return fail("the same unit is in it twice.")

    const armamentSlots = Array.isArray(r.armaments) ? r.armaments : []
    const armaments: (PoolArmament | null)[] = []
    for (let i = 0; i < 3; i++) {
        const a = armamentSlots[i] as Record<string, unknown> | null | undefined
        const id = a && typeof a === "object" ? int(a.id) : null
        if (id === null || id === 0) { armaments.push(null); continue }
        if (id < 0) return fail(`armament ${i + 1}: bad id.`)
        const level = int(a!.level) ?? 1
        if (level < 1 || level > MAX_ARMAMENT_LEVEL) return fail(`armament ${i + 1}: the level must be from 1 to ${MAX_ARMAMENT_LEVEL}.`)
        const augment = int(a!.augment) ?? 0
        if (augment < 0 || augment > MAX_AUGMENT) return fail(`armament ${i + 1}: the augment level must be from 0 to ${MAX_AUGMENT}.`)
        armaments.push({ id, level, augment })
    }
    const soulSlots = Array.isArray(r.souls) ? r.souls : []
    const souls: (number | null)[] = []
    for (let i = 0; i < 3; i++) {
        const id = int(soulSlots[i])
        if (id !== null && id < 0) return fail(`soul ${i + 1}: bad id.`)
        souls.push(id === null || id === 0 ? null : id)
    }

    return { ok: true, team: { name, enabled: r.enabled !== false, weight, element, units: main, unisonUnits: unison, armaments, souls } }
}

/**
 * The element a team counts as: its own setting, or for "auto" the element of more than half of its main units
 * (2 of 3, 1 of 1); undefined when it has none.
 */
export function poolTeamElement(team: PoolTeam, lookup: UnitLookup): number | undefined {
    if (team.element === "none") return undefined
    if (typeof team.element === "number") return team.element
    const elements = team.units.filter((u): u is PoolUnit => u !== null).map(u => lookup(u.id)?.element).filter((e): e is number => e !== undefined)
    if (elements.length === 0) return undefined
    const counts = new Map<number, number>()
    for (const e of elements) counts.set(e, (counts.get(e) ?? 0) + 1)
    const [best, count] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
    return count * 2 > elements.length ? best : undefined
}

/** A team's weight on a stage: its own, times the boost when it's the stage's element. 0 when it's off. */
export function poolTeamWeight(team: PoolTeam, teamElement: number | undefined, stageElement: number | undefined, elementBoost: number): number {
    if (!team.enabled) return 0
    return stageElement !== undefined && teamElement === stageElement ? team.weight * elementBoost : team.weight
}

/**
 * Draws up to `count` different entries at random, each with a chance in proportion to its weight among those left
 * (weight 0 is never drawn). `random` returns [0, 1), like Math.random.
 */
export function weightedDraw<T>(entries: readonly { item: T, weight: number }[], count: number, random: () => number = Math.random): T[] {
    const left = entries.filter(e => e.weight > 0 && Number.isFinite(e.weight))
    const out: T[] = []
    while (out.length < count && left.length > 0) {
        const total = left.reduce((sum, e) => sum + e.weight, 0)
        let roll = random() * total
        let index = left.findIndex(e => (roll -= e.weight) < 0)
        if (index === -1) index = left.length - 1 // rounding at the very end
        out.push(left[index].item)
        left.splice(index, 1)
    }
    return out
}

/** The pool's draw for a room: up to two teams that are on, by weight, boosted when they match the stage's element. */
export function drawPoolTeams(teams: readonly PoolTeam[], lookup: UnitLookup, stageElement: number | undefined, elementBoost: number, random: () => number = Math.random, count = 2): PoolTeam[] {
    return weightedDraw(teams.map(team => ({ item: team, weight: poolTeamWeight(team, poolTeamElement(team, lookup), stageElement, elementBoost) })), count, random)
}

// --- pool files (dashboard: Export pool / Import teams) ---------------------------------------------------------------

/** The "format" of an exported pool file. */
export const POOL_FILE_FORMAT = "globalpoint-coop-pool"
export const POOL_FILE_VERSION = 1

/**
 * The teams in an imported file, and its element boost if it has one. Takes an exported pool file
 * ({ format, teams, elementBoost }), the starter file or anything else with a "teams" list, a bare list of teams, or a
 * single team (an object with "units"). Null when the file holds none of these.
 */
export function poolFileTeams(raw: unknown): { teams: unknown[], elementBoost?: number } | null {
    if (Array.isArray(raw)) return { teams: raw }
    if (raw === null || typeof raw !== "object") return null
    const r = raw as Record<string, unknown>
    if (Array.isArray(r.teams)) {
        const boost = Number(r.elementBoost)
        return { teams: r.teams, ...(r.elementBoost !== undefined && Number.isFinite(boost) ? { elementBoost: boost } : {}) }
    }
    if (Array.isArray(r.units)) return { teams: [r] }
    return null
}

/** Checks each imported team: the ones that pass, and why the others don't (by their place in the file, from 1). */
export function checkPoolTeams(raw: unknown[], lookup: UnitLookup, maxUncaps: Readonly<Record<number, number>>): { teams: PoolTeam[], refused: { number: number, message: string }[] } {
    const teams: PoolTeam[] = [], refused: { number: number, message: string }[] = []
    raw.forEach((team, index) => {
        const checked = normalizePoolTeam(team, lookup, maxUncaps, index)
        if (checked.ok) teams.push(checked.team)
        else refused.push({ number: index + 1, message: checked.message })
    })
    return { teams, refused }
}
