// CN's character election ("ワーフリキャラ総選挙", 2022-05-02 to 05-13): the game asks character_election/get_vote_status
// when the election screen opens and character_election/vote on a vote. Both were 404s that sent the game back to the
// title (found 2026-12-17 comparing the CN client's calls with this server's routes). As the CN fork does it: one vote
// per election, outside its dates the game's code 11003, and a vote counts for the election's event mission (kind 65,
// "vote 1 time"). The election's dates are CN's own table's (master/character_election/character_election, China time).

import getDatabase, { Database } from "../data"
import { getServerDate } from "../utils"

/** CN's elections: id -> when voting is open (UTC). */
const ELECTIONS: Record<number, { from: string, until: string }> = {
    1: { from: "2022-05-02T04:00:00Z", until: "2022-05-13T15:59:59Z" }, // chara_election_01
}

/** The game's result code for an election that isn't open. */
export const ELECTION_CLOSED = 11003

let tableReady = false
function db() {
    const database = getDatabase(Database.WDFP_DATA)
    if (!tableReady) {
        database.prepare(`CREATE TABLE IF NOT EXISTS players_character_election_votes (
            player_id INTEGER NOT NULL,
            election_id INTEGER NOT NULL,
            keyword_id INTEGER NOT NULL,
            PRIMARY KEY (player_id, election_id),
            FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
        )`).run()
        tableReady = true
    }
    return database
}

/** "open", "closed" (a known election outside its dates) or null (no such election). */
export function electionStateSync(electionId: number): "open" | "closed" | null {
    const election = ELECTIONS[electionId]
    if (!election) return null
    const now = getServerDate().getTime()
    return now >= Date.parse(election.from) && now <= Date.parse(election.until) ? "open" : "closed"
}

export function hasVotedSync(playerId: number, electionId: number): boolean {
    return db().prepare(`SELECT 1 FROM players_character_election_votes WHERE player_id = ? AND election_id = ?`).get(playerId, electionId) !== undefined
}

/** Records a vote; false when the player already voted in this election. */
export function voteSync(playerId: number, electionId: number, keywordId: number): boolean {
    if (hasVotedSync(playerId, electionId)) return false
    db().prepare(`INSERT INTO players_character_election_votes (player_id, election_id, keyword_id) VALUES (?, ?, ?)`).run(playerId, electionId, keywordId)
    return true
}
