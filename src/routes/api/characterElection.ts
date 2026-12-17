// character_election/get_vote_status and character_election/vote (src/nya/characterElection.ts).

import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { getAccountPlayers, getSession } from "../../data/wdfpData"
import { generateDataHeaders } from "../../utils"
import { ELECTION_CLOSED, electionStateSync, hasVotedSync, voteSync } from "../../nya/characterElection"
import { withMissionRewards } from "../../nya/mission"
import { COUNTER_KINDS } from "../../lib/mission"

interface ElectionBody { viewer_id: number, election_id: number, keyword_id?: number }

async function playerOf(body: ElectionBody, reply: FastifyReply): Promise<{ viewerId: number, playerId: number } | null> {
    const viewerId = Number(body?.viewer_id)
    if (isNaN(viewerId) || isNaN(Number(body?.election_id))) { reply.status(400).send({ "error": "Bad Request", "message": "Invalid request body." }); return null }
    const session = await getSession(viewerId.toString())
    if (!session) { reply.status(400).send({ "error": "Bad Request", "message": "Invalid viewer id." }); return null }
    const playerId = (await getAccountPlayers(session.accountId))[0]
    if (isNaN(playerId)) { reply.status(500).send({ "error": "Internal Server Error", "message": "No players bound to account." }); return null }
    return { viewerId, playerId }
}

const send = (reply: FastifyReply, viewerId: number, data: object, resultCode?: number) => {
    reply.header("content-type", "application/x-msgpack")
    return reply.status(200).send({ "data_headers": generateDataHeaders({ viewer_id: viewerId, ...(resultCode !== undefined ? { result_code: resultCode } : {}) }), "data": data })
}

const routes = async (fastify: FastifyInstance) => {
    fastify.post("/get_vote_status", async (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as ElectionBody
        const who = await playerOf(body, reply)
        if (!who) return reply
        const state = electionStateSync(Number(body.election_id))
        if (state === null) return reply.status(400).send({ "error": "Bad Request", "message": "Unknown character election." })
        if (state === "closed") return send(reply, who.viewerId, {}, ELECTION_CLOSED)
        return send(reply, who.viewerId, { "is_voted": hasVotedSync(who.playerId, Number(body.election_id)) })
    })

    fastify.post("/vote", async (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as ElectionBody
        const who = await playerOf(body, reply)
        if (!who) return reply
        const electionId = Number(body.election_id), keywordId = Number(body.keyword_id)
        if (!Number.isSafeInteger(keywordId) || keywordId <= 0) return reply.status(400).send({ "error": "Bad Request", "message": "Invalid character election vote." })
        const state = electionStateSync(electionId)
        if (state === null) return reply.status(400).send({ "error": "Bad Request", "message": "Unknown character election." })
        if (state === "closed") return send(reply, who.viewerId, {}, ELECTION_CLOSED)
        if (!voteSync(who.playerId, electionId, keywordId)) return reply.status(400).send({ "error": "Bad Request", "message": "Already voted in this election." })
        console.log(`[election] Player ${who.playerId}: voted (keyword ${keywordId}) in election ${electionId}.`)
        return send(reply, who.viewerId, withMissionRewards(who.playerId, {}, [{ kind: COUNTER_KINDS.ELECTION_VOTE, amount: 1 }]))
    })
}

export default routes
