// Handles the insertion of mana into characters.

import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { buyEnhancementSync, enhancementSalesListSync, EQUIPMENT_ENHANCEMENT_SHOP_TYPE } from "../../nya/equipmentEnhancement";
import { getPlayerShopPurchasesSync, recordShopPurchaseSync } from "../../nya/shopPurchases";
import { deserializeClientDate } from "../../data/utils";
import { getAccountPlayers, getPlayerItemSync, getPlayerSync, getSession, updatePlayerItemSync, updatePlayerSync } from "../../data/wdfpData";
import { getBossCoinShopItemsSync, getEventShopItemsSync, getGenericShopItemsSync, getShopItemSync } from "../../lib/assets";
import { CharacterReward, CharacterShopItemReward, CurrencyReward, CurrencyShopItemReward, EquipmentItemReward, EquipmentItemShopItemReward, Reward, RewardType, ShopItemRewardType, ShopItems, ShopItemUserCostType, ShopType } from "../../lib/types";
import { generateDataHeaders, getServerDate, epochOf } from "../../utils";
import { givePlayerRewardsSync } from "../../lib/quest";
import { trackActiveMissionProgress } from "../../nya/activeMissionProgress";
import { withMissionRewards } from "../../nya/mission";
import { addPassPointSync, getPassPointPack, openPassIdSync } from "../../nya/passCard";
import { CN_INTERNAL_HEADER, inCnRequest, isCnRequest } from "../../lib/cnClient";
import { unpack } from "msgpackr";
import { addStaminaSync, currentPlayerStamina, realStaminaOn, staminaUserInfo } from "../../nya/stamina";
import { STAMINA_OVERFLOW_MAX, STAMINA_RECOVERY_BEADS, STAMINA_RECOVERY_VALUE } from "../../lib/stamina";
import { COUNTER_KINDS, CounterEvent } from "../../lib/mission";
import { CAMPAIGN_CLOSED, campaignAllowsSync, getCampaignLineupSync, openCampaignSync, setCampaignLineupSync } from "../../nya/shopCampaigns";

interface GetSalesListBody {
    equipment_enhancement_shop_category_ids: number[],
    boss_coin_shop_category_ids: number[],
    browse_treasure_flag: boolean,
    shop_types: ShopType[],
    event_list: {
        event_type: number,
        event_ids: number[]
    }[],
    viewer_id: number
}

interface BuyBody {
    shop_type: number,
    api_count: number,
    shop_item_id: number,
    number: number,
    viewer_id: number
}

const routes = async (fastify: FastifyInstance) => {
    fastify.post("/buy", async (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as BuyBody

        const viewerId = body.viewer_id
        const shopType = body.shop_type
        const rawPurchaseAmount = body.number
        const shopItemId = body.shop_item_id
        if (isNaN(viewerId) || isNaN(shopType) || isNaN(rawPurchaseAmount) || isNaN(shopItemId)) return reply.status(400).send({
            "error": "Bad Request",
            "message": "Invalid request body."
        })

        const purchaseAmount = Math.max(1, rawPurchaseAmount)

        const viewerIdSession = await getSession(viewerId.toString())
        if (!viewerIdSession) return reply.status(400).send({
            "error": "Bad Request",
            "message": "Invalid viewer id."
        })

        // get player
        const playerIds = await getAccountPlayers(viewerIdSession.accountId)
        const playerId = playerIds[0]
        const player = isNaN(playerId) ? null : getPlayerSync(playerId)

        if (player === null) return reply.status(500).send({
            "error": "Internal Server Error",
            "message": "No players bound to account."
        })

        // Augment Armament (shop type 10): raises the armament's augment level (src/nya/equipmentEnhancement.ts)
        if (shopType === EQUIPMENT_ENHANCEMENT_SHOP_TYPE) {
            const result = buyEnhancementSync(playerId, shopItemId, purchaseAmount)
            if (!result.ok) return reply.status(400).send({ "error": "Bad Request", "message": result.message })
            recordShopPurchaseSync(playerId, shopType, shopItemId, purchaseAmount)
            reply.header("content-type", "application/x-msgpack")
            return reply.status(200).send({ "data_headers": generateDataHeaders({ viewer_id: viewerId }), "data": result.data })
        }

        // CN pass point packs (special pack shop, type 3): paid beads for points in the open pass
        // ("The Way of Practice" level-up). The client asks for the pass again afterwards.
        const pointPack = shopType === ShopType.SPECIAL_PACK && isCnRequest(request.originalUrl) ? getPassPointPack(shopItemId) : null
        if (pointPack !== null) {
            const passId = openPassIdSync(getServerDate().getTime())
            if (passId === null) return reply.status(400).send({ "error": "Bad Request", "message": "No pass is open." })
            // paid beads only (the client's purchase dialog takes them from "Paid")
            const cost = pointPack.beads * purchaseAmount
            if (cost > player.vmoney) return reply.status(400).send({ "error": "Bad Request", "message": "Not enough paid beads." })
            updatePlayerSync({ id: playerId, vmoney: player.vmoney - cost })
            const point = addPassPointSync(playerId, passId, pointPack.points * purchaseAmount)
            recordShopPurchaseSync(playerId, shopType, shopItemId, purchaseAmount)
            console.log(`[pass] Player ${playerId}: bought ${purchaseAmount}x ${pointPack.name} for ${cost} beads; pass ${passId} now ${point} points.`)
            reply.header("content-type", "application/x-msgpack")
            return reply.status(200).send({
                "data_headers": generateDataHeaders({ viewer_id: viewerId }),
                "data": {
                    "user_info": { "free_vmoney": player.freeVmoney, "vmoney": player.vmoney - cost },
                    "item_list": {},
                    "mail_arrived": false
                }
            })
        }

        // get the shop item's data
        const shopItemData = getShopItemSync(shopType, shopItemId)
        if (shopItemData === null) return reply.status(400).send({
            "error": "Bad Request",
            "message": "Shop item with specified id does not exist."
        })
        // an item of an item-selection campaign's line-up: only with that line-up picked (src/nya/shopCampaigns.ts)
        if (!campaignAllowsSync(playerId, shopType, shopItemData)) return reply.status(400).send({
            "error": "Bad Request",
            "message": "This item belongs to a line-up the player didn't pick."
        })

        // keep track of various stats
        const itemList: Record<string, number> = {}
        let freeVmoney = player.freeVmoney
        let freeMana = player.freeMana
        let bondTokens = player.bondToken

        // verify user costs
        const userCost = shopItemData.userCost
        if (userCost !== undefined) {
            switch (userCost.type) {
                case ShopItemUserCostType.MANA:
                    freeMana -= (userCost.amount * purchaseAmount)
                    break;
                case ShopItemUserCostType.BEADS:
                    freeVmoney -= (userCost.amount * purchaseAmount)
                    break;
                case ShopItemUserCostType.AMITY_SCROLL:
                    bondTokens -= (userCost.amount * purchaseAmount)
            }

            if (0 > freeVmoney) return reply.status(400).send({
                "error": "Bad Request",
                "message": `Not enough beads to purchase shop item.`
            })
            if (0 > freeMana) return reply.status(400).send({
                "error": "Bad Request",
                "message": `Not enough mana to purchase shop item.`
            })
            if (0 > bondTokens) return reply.status(400).send({
                "error": "Bad Request",
                "message": `Not enough amity scrolls to purchase shop item.`
            })
        }

        // verify cost items
        {
            for (const cost of shopItemData.costs) {
                const itemId = cost.id
                const itemAmount = getPlayerItemSync(playerId, itemId) ?? 0
                const newItemAmount = itemAmount - (cost.amount * purchaseAmount)
                if (0 > newItemAmount) return reply.status(400).send({
                    "error": "Bad Request",
                    "message": `Not enough of item with id ${itemId} to purchase shop item.`
                })

                itemList[itemId] = newItemAmount
            }

            // deduct cost item
            for (const [itemId, newAmount] of Object.entries(itemList)) {
                updatePlayerItemSync(playerId, itemId, newAmount)
            }
        }

        // update player
        updatePlayerSync({
            id: playerId,
            freeMana: freeMana,
            freeVmoney: freeVmoney,
            bondToken: bondTokens
        })

        // build rewards array
        const rewards: Reward[] = []
        for (const reward of shopItemData.rewards) {
            switch (reward.type) {
                case ShopItemRewardType.ITEM: {
                    const shopReward = reward as EquipmentItemShopItemReward
                    rewards.push({
                        name: "",
                        type: RewardType.ITEM,
                        id: shopReward.id,
                        count: shopReward.count * purchaseAmount
                    } as EquipmentItemReward)
                    break;
                }
                case ShopItemRewardType.EXP: {
                    const shopReward = reward as CurrencyShopItemReward
                    rewards.push({
                        name: "",
                        type: RewardType.EXP,
                        count: shopReward.count * purchaseAmount
                    } as CurrencyReward)
                    break;
                }
                case ShopItemRewardType.MANA:{
                    const shopReward = reward as CurrencyShopItemReward
                    rewards.push({
                        name: "",
                        type: RewardType.MANA,
                        count: shopReward.count * purchaseAmount
                    } as CurrencyReward)
                    break;
                }
                case ShopItemRewardType.CHARACTER: {
                    const shopReward = reward as CharacterShopItemReward
                    for (let i = 0; i < purchaseAmount; i++) {
                        rewards.push({
                            name: "",
                            type: RewardType.CHARACTER,
                            id: shopReward.id
                        } as CharacterReward)
                    }
                    break;
                }
                case ShopItemRewardType.EQUIPMENT: {
                    const shopReward = reward as EquipmentItemShopItemReward
                    rewards.push({
                        name: "",
                        type: RewardType.EQUIPMENT,
                        id: shopReward.id,
                        count: shopReward.count * purchaseAmount
                    } as EquipmentItemReward)
                    break;
                }

            }
        }
        // give rewards
        const rewardResult = givePlayerRewardsSync(playerId, rewards)

        // active missions: items bought in the treasure shop
        const missionCounters: Record<number, number> = {}
        if (shopType === ShopType.TREASURE) missionCounters[45] = purchaseAmount
        // ...and equipment bought with boss coins
        if (shopType === ShopType.BOSS_COIN && shopItemData.rewards.some(reward => reward.type === ShopItemRewardType.EQUIPMENT)) {
            missionCounters[64] = purchaseAmount
        }
        const activeMissionList = Object.keys(missionCounters).length > 0
            ? trackActiveMissionProgress(playerId, { add: missionCounters })
            : []

        // Mission screen: mana spent at The Trove, and mana obtained from the shop
        const missionEvents: CounterEvent[] = []
        if (shopType === ShopType.TREASURE && userCost?.type === ShopItemUserCostType.MANA) {
            missionEvents.push({ kind: COUNTER_KINDS.TROVE_MANA_SPENT, amount: userCost.amount * purchaseAmount })
        }
        // "Spend N mana" (campaign missions): any mana paid in a shop
        if (userCost?.type === ShopItemUserCostType.MANA && userCost.amount * purchaseAmount > 0) {
            missionEvents.push({ kind: COUNTER_KINDS.MANA_SPENT, amount: userCost.amount * purchaseAmount })
        }
        for (const reward of shopItemData.rewards) {
            if (reward.type === ShopItemRewardType.MANA) {
                missionEvents.push({ kind: COUNTER_KINDS.TOTAL_MANA, amount: (reward as CurrencyShopItemReward).count * purchaseAmount })
            }
        }

        reply.header("content-type", "application/x-msgpack")
        recordShopPurchaseSync(playerId, shopType, shopItemId, purchaseAmount)

        return reply.status(200).send({
            "data_headers": generateDataHeaders({
                viewer_id: viewerId
            }),
            "data": withMissionRewards(playerId, {
                "user_info": {
                    "free_mana": freeMana + (rewardResult?.user_info.free_mana ?? 0),
                    "exp_pool": player.expPool + (rewardResult?.user_info.exp_pool ?? 0),
                    "exp_pooled_time": epochOf(player.expPooledTime),
                    "bond_token": bondTokens
                },
                "joined_character_id_list": rewardResult?.joined_character_id_list ?? [],
                "character_list": rewardResult?.character_list ?? [],
                "equipment_list": rewardResult?.equipment_list ?? [],
                "item_list": {
                    ...itemList,
                    ...(rewardResult?.items ?? {})
                },
                "mail_arrived": false,
                ...(activeMissionList.length > 0 ? { "active_mission_list": activeMissionList } : {})
            }, missionEvents)
        })
    })

    // Bulk exchange (Event Item and Boss Coin exchanges, the CN app's "Bulk Exchange" button):
    // { shop_type, buy_item_list: { "<shop item id>": count } }. Each item is bought by /buy in turn and
    // the replies are put together; the first refusal stops it (items before it stay bought, as /buy saved them).
    fastify.post("/bulk_buy", async (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as { viewer_id: number, shop_type: number, buy_item_list: Record<string, unknown> }
        const list = body?.buy_item_list
        if (!body?.viewer_id || isNaN(Number(body.shop_type)) || typeof list !== "object" || list === null || Array.isArray(list)) return reply.status(400).send({
            "error": "Bad Request",
            "message": "Invalid request body."
        })
        const entries = Object.entries(list).map(([id, count]) => [Number(id), Number(count)] as const)
        if (entries.length === 0 || entries.some(([id, count]) => !Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(count) || count <= 0)) return reply.status(400).send({
            "error": "Bad Request",
            "message": "Invalid bulk purchase items."
        })
        const merged: Record<string, any> = {
            "user_info": {}, "joined_character_id_list": [], "character_list": [], "equipment_list": [], "item_list": {}, "mail_arrived": false,
        }
        for (const [shopItemId, count] of entries) {
            const res = await fastify.inject({
                method: "POST",
                url: request.url.replace(/\/bulk_buy(\?.*)?$/, "/buy"),
                headers: { "content-type": "application/json", ...(inCnRequest() ? { [CN_INTERNAL_HEADER]: "1" } : {}) },
                payload: JSON.stringify({ viewer_id: body.viewer_id, shop_type: body.shop_type, shop_item_id: shopItemId, number: count }),
            })
            let data: any
            try { data = unpack(Buffer.from(res.body, "base64")) } catch { try { data = JSON.parse(res.body) } catch { data = res.body } }
            if (res.statusCode !== 200) return reply.status(res.statusCode).send(data)
            const part = data?.data ?? {}
            Object.assign(merged.user_info, part.user_info ?? {})
            Object.assign(merged.item_list, part.item_list ?? {})
            for (const key of ["joined_character_id_list", "character_list", "equipment_list"]) if (Array.isArray(part[key])) merged[key].push(...part[key])
            if (Array.isArray(part.active_mission_list)) merged.active_mission_list = [...(merged.active_mission_list ?? []), ...part.active_mission_list]
            if (part.mission_info) merged.mission_info = part.mission_info
        }
        console.log(`[shop] Player of viewer ${body.viewer_id}: bulk exchange in shop ${body.shop_type}: ${entries.map(([id, count]) => `${count}x ${id}`).join(", ")}.`)
        reply.header("content-type", "application/x-msgpack")
        return reply.status(200).send({
            "data_headers": generateDataHeaders({ viewer_id: body.viewer_id }),
            "data": merged
        })
    })

    // CN item-selection campaigns (src/nya/shopCampaigns.ts): the line-up the player picked (null before a pick) ...
    fastify.post("/get_campaign_lineup_id", async (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as { viewer_id: number, shop_type: number, campaign_id: number }
        const viewerId = Number(body?.viewer_id), shopType = Number(body?.shop_type), campaignId = Number(body?.campaign_id)
        if (isNaN(viewerId) || isNaN(shopType) || isNaN(campaignId)) return reply.status(400).send({ "error": "Bad Request", "message": "Invalid request body." })
        const session = await getSession(viewerId.toString())
        if (!session) return reply.status(400).send({ "error": "Bad Request", "message": "Invalid viewer id." })
        const playerId = (await getAccountPlayers(session.accountId))[0]
        const campaign = openCampaignSync(shopType, campaignId)
        reply.header("content-type", "application/x-msgpack")
        if (campaign === "closed") return reply.status(200).send({ "data_headers": generateDataHeaders({ viewer_id: viewerId, result_code: CAMPAIGN_CLOSED }), "data": {} })
        if (campaign === null) return reply.status(400).send({ "error": "Bad Request", "message": `No item-selection campaign ${campaignId} for shop type ${shopType}.` })
        return reply.status(200).send({
            "data_headers": generateDataHeaders({ viewer_id: viewerId }),
            "data": { "lineup_id": getCampaignLineupSync(playerId, shopType, campaignId) }
        })
    })

    // ... and the pick (once per campaign; the same pick again is fine)
    fastify.post("/set_campaign_lineup_id", async (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as { viewer_id: number, shop_type: number, campaign_id: number, lineup_id: number }
        const viewerId = Number(body?.viewer_id), shopType = Number(body?.shop_type), campaignId = Number(body?.campaign_id), lineupId = Number(body?.lineup_id)
        if (isNaN(viewerId) || isNaN(shopType) || isNaN(campaignId) || isNaN(lineupId)) return reply.status(400).send({ "error": "Bad Request", "message": "Invalid request body." })
        const session = await getSession(viewerId.toString())
        if (!session) return reply.status(400).send({ "error": "Bad Request", "message": "Invalid viewer id." })
        const playerId = (await getAccountPlayers(session.accountId))[0]
        const campaign = openCampaignSync(shopType, campaignId)
        reply.header("content-type", "application/x-msgpack")
        if (campaign === "closed") return reply.status(200).send({ "data_headers": generateDataHeaders({ viewer_id: viewerId, result_code: CAMPAIGN_CLOSED }), "data": {} })
        if (campaign === null || !campaign.lineups.includes(lineupId)) return reply.status(400).send({ "error": "Bad Request", "message": `Line-up ${lineupId} isn't part of campaign ${campaignId}.` })
        if (setCampaignLineupSync(playerId, shopType, campaignId, lineupId) === "taken") return reply.status(400).send({ "error": "Bad Request", "message": "A line-up was already picked for this campaign." })
        console.log(`[shop] Player ${playerId}: picked line-up ${lineupId} of campaign ${campaignId} (shop type ${shopType}).`)
        return reply.status(200).send({ "data_headers": generateDataHeaders({ viewer_id: viewerId }), "data": {} })
    })

    fastify.post("/get_sales_list", async (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as GetSalesListBody

        const viewerId = body.viewer_id
        const shopTypes = body.shop_types
        const bossCoinShopCategoryIds = body.boss_coin_shop_category_ids
        const eventList = body.event_list
        if (isNaN(viewerId) || shopTypes === undefined || bossCoinShopCategoryIds === undefined || eventList === undefined) return reply.status(400).send({
            "error": "Bad Request",
            "message": "Invalid request body."
        })

        const viewerIdSession = await getSession(viewerId.toString())
        if (!viewerIdSession) return reply.status(400).send({
            "error": "Bad Request",
            "message": "Invalid viewer id."
        })

        // get player
        const playerIds = await getAccountPlayers(viewerIdSession.accountId)
        const playerId = playerIds[0]

        if (isNaN(playerId)) return reply.status(500).send({
            "error": "Internal Server Error",
            "message": "No players bound to account."
        })

        let toParseShopItems: Record<number, ShopItems> = {}

        // shop types
        for (const type of shopTypes) {
            const items = getGenericShopItemsSync(type)
            const existing = toParseShopItems[type] ?? {}
            toParseShopItems[type] = items === null ? existing : { ...existing, ...items }
        }

        // event list
        for (const event of eventList) {
            const type = event.event_type
            for (const eventId of event.event_ids) {
                const items = getEventShopItemsSync(type, eventId)
                const existing = toParseShopItems[ShopType.EVENT_ITEM] ?? {}
                toParseShopItems[ShopType.EVENT_ITEM] = items === null ? existing : { ...existing, ...items }
            }
        }

        // boss coin shop category ids
        for (const category of bossCoinShopCategoryIds) {
            const items = getBossCoinShopItemsSync(category)
            const existing = toParseShopItems[ShopType.BOSS_COIN] ?? {}
            toParseShopItems[ShopType.BOSS_COIN] = items === null ? existing : { ...existing, ...items }
        }

        // parse shop items
        const salesList: Object[] = []

        const now: number = getServerDate().getTime()
        const bought = getPlayerShopPurchasesSync(playerId)
        for (const [shopType, items] of Object.entries(toParseShopItems)) {
            for (const [itemId, item] of Object.entries(items)) {
                const from = deserializeClientDate(item.availableFrom)
                const until = item.availableUntil === null ? null : deserializeClientDate(item.availableUntil)

                if ((now >= from.getTime()) && (until === null || (until.getTime() > now)) && campaignAllowsSync(playerId, Number(shopType), item)) {
                    const counts = bought.get(`${shopType}:${itemId}`) ?? { today: 0, month: 0, total: 0 }
                    salesList.push({
                        "shop_item_id": Number(itemId),
                        "stock_quantity": -1, // Change if you want a limited quantity of items. -1 = infinite.
                        "today_purchase_num": counts.today,
                        "this_month_purchase_num": counts.month,
                        "total_purchase_num": counts.total,
                        "group_info": {
                            "group_total_stock_quantity": -1,
                            "group_total_purchase_num": 0,
                            "multi_stage": false
                        },
                        "shop_type": Number(shopType)
                    })
                }
            }
        }

        reply.header("content-type", "application/x-msgpack")
        return reply.status(200).send({
            "data_headers": generateDataHeaders({
                viewer_id: viewerId
            }),
            "data": {
                "sales_list": (shopTypes as number[]).includes(EQUIPMENT_ENHANCEMENT_SHOP_TYPE)
                    ? [...salesList, ...enhancementSalesListSync(playerId, body.equipment_enhancement_shop_category_ids ?? [])]
                    : salesList
            }
        })
    })
}

/** Registered at the API prefix itself (the path isn't under /shop). */
export const howToGetRoutes = async (fastify: FastifyInstance) => {
    // the item details' "How to Get": open shop entries that give the item (the trove, general and star
    // grain shops; event and boss coin shops are listed by their own screens). Box summons aren't
    // looked through (box_gacha_id_list stays empty), so the item's own "how to get" text is shown.
    // 50 beads (free beads first) for 100 stamina, up to 999 (the stamina window's bead button; src/lib/stamina.ts)
    // (in this plugin, which has no /shop prefix: the game asks for shop/recover_stamina)
    fastify.post("/shop/recover_stamina", async (request: FastifyRequest, reply: FastifyReply) => {
        const body = request.body as { viewer_id: number }
        const viewerId = Number(body?.viewer_id)
        const viewerIdSession = isNaN(viewerId) ? null : await getSession(viewerId.toString())
        if (!viewerIdSession) return reply.status(400).send({ "error": "Bad Request", "message": "Invalid request body." })
        const playerId = (await getAccountPlayers(viewerIdSession.accountId))[0]
        const player = getPlayerSync(playerId)
        if (player === null) return reply.status(400).send({ "error": "Bad Request", "message": "No player." })
        reply.header("content-type", "application/x-msgpack")
        const real = realStaminaOn()
        const before = real ? currentPlayerStamina(player) : player.stamina
        // the game's "stamina is already at the maximum" (2102) and "not enough beads" refusals
        if (before >= STAMINA_OVERFLOW_MAX) return reply.status(200).send({ "data_headers": generateDataHeaders({ viewer_id: viewerId, result_code: 2102 }), "data": {} })
        if (player.freeVmoney + player.vmoney < STAMINA_RECOVERY_BEADS) return reply.status(400).send({ "error": "Bad Request", "message": "Not enough beads." })
        const fromFree = Math.min(player.freeVmoney, STAMINA_RECOVERY_BEADS)
        const freeVmoney = player.freeVmoney - fromFree, vmoney = player.vmoney - (STAMINA_RECOVERY_BEADS - fromFree)
        updatePlayerSync({ id: playerId, freeVmoney, vmoney })
        const after = real
            ? addStaminaSync(playerId, STAMINA_RECOVERY_VALUE)!
            : (() => {
                const stamina = Math.min(STAMINA_OVERFLOW_MAX, player.stamina + STAMINA_RECOVERY_VALUE), staminaHealTime = getServerDate()
                updatePlayerSync({ id: playerId, stamina, staminaHealTime })
                return { stamina, staminaHealTime }
            })()
        console.log(`[stamina] Player ${playerId}: ${STAMINA_RECOVERY_BEADS} beads for stamina ${before} -> ${after.stamina}.`)
        return reply.status(200).send({
            "data_headers": generateDataHeaders({ viewer_id: viewerId }),
            "data": {
                "user_info": { ...staminaUserInfo(after), "vmoney": vmoney, "free_vmoney": freeVmoney },
                "mail_arrived": false,
            }
        })
    })

    fastify.post("/how_to_get/get_list", async (request: FastifyRequest, reply: FastifyReply) => {
        // an item ({ item_id }) or, from an armament's page, an armament ({ equipment_id }: refused before, H400)
        const body = request.body as { viewer_id: number, item_id?: number, equipment_id?: number }
        const isEquipment = body?.item_id === undefined && body?.equipment_id !== undefined
        const viewerId = Number(body?.viewer_id), itemId = Number(isEquipment ? body?.equipment_id : body?.item_id)
        const rewardType = isEquipment ? ShopItemRewardType.EQUIPMENT : ShopItemRewardType.ITEM
        const viewerIdSession = isNaN(viewerId) ? null : await getSession(viewerId.toString())
        if (!viewerIdSession || isNaN(itemId)) return reply.status(400).send({
            "error": "Bad Request",
            "message": "Invalid request body."
        })
        const playerId = (await getAccountPlayers(viewerIdSession.accountId))[0]
        const bought = getPlayerShopPurchasesSync(playerId)
        const now = getServerDate().getTime()
        const salesList: Object[] = []
        for (const shopType of [ShopType.TREASURE, ShopType.GENERAL, ShopType.STAR_GRAIN]) {
            for (const [shopItemId, item] of Object.entries(getGenericShopItemsSync(shopType) ?? {})) {
                if (!(item.rewards as { type?: number, id?: number }[]).some(reward => (reward.type ?? 0) === rewardType && Number(reward.id) === itemId)) continue
                const until = item.availableUntil === null ? null : deserializeClientDate(item.availableUntil).getTime()
                if (now < deserializeClientDate(item.availableFrom).getTime() || (until !== null && until <= now)) continue
                const counts = bought.get(`${shopType}:${shopItemId}`) ?? { today: 0, month: 0, total: 0 }
                salesList.push({
                    "shop_item_id": Number(shopItemId),
                    "stock_quantity": -1,
                    "today_purchase_num": counts.today,
                    "this_month_purchase_num": counts.month,
                    "total_purchase_num": counts.total,
                    "shop_type": shopType,
                })
            }
        }
        reply.header("content-type", "application/x-msgpack")
        return reply.status(200).send({
            "data_headers": generateDataHeaders({ viewer_id: viewerId }),
            "data": {
                "box_gacha_id_list": [],
                "unselected_lineup_shop_sales_list": [],
                "shop_sales_list": salesList,
            }
        })
    })
}

export default routes;