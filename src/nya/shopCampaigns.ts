// CN item-selection campaigns (the Abyss Beast exchange in the Kaleidoscope Necropolis): while one runs, the player
// picks a line-up once (the armament set the exchange offers). The game asks shop/get_campaign_lineup_id when the
// exchange opens and shop/set_campaign_lineup_id when a line-up is picked; without these routes the exchange sent
// the game back to the title screen (a player's report, 2026-12-17). Items with a line-up (cn_shops.json
// eventItem ... lineup) are listed and sold only with that line-up picked; the campaign's other items always.

import getDatabase, { Database } from "../data"
import { getShopCampaignSync, ShopCampaign } from "../lib/assets"
import { ShopItem } from "../lib/types"
import { deserializeClientDate } from "../data/utils"
import { getServerDate } from "../utils"

/** The game's result code for a campaign outside its period. */
export const CAMPAIGN_CLOSED = 1652

let tableReady = false
function db() {
    const database = getDatabase(Database.WDFP_DATA)
    if (!tableReady) {
        database.prepare(`CREATE TABLE IF NOT EXISTS players_shop_campaign_lineups (
            player_id INTEGER NOT NULL,
            shop_type INTEGER NOT NULL,
            campaign_id INTEGER NOT NULL,
            lineup_id INTEGER NOT NULL,
            PRIMARY KEY (player_id, shop_type, campaign_id),
            FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
        )`).run()
        tableReady = true
    }
    return database
}

/** The campaign if it's open at the server's date; "closed" when it exists but isn't; null when unknown. */
export function openCampaignSync(shopType: number, campaignId: number): ShopCampaign | "closed" | null {
    const campaign = getShopCampaignSync(shopType, campaignId)
    if (campaign === null) return null
    const now = getServerDate().getTime()
    return now >= deserializeClientDate(campaign.from).getTime() && now <= deserializeClientDate(campaign.until).getTime() ? campaign : "closed"
}

/** The line-up the player picked for a campaign, or null. */
export function getCampaignLineupSync(playerId: number, shopType: number, campaignId: number): number | null {
    const row = db().prepare(`SELECT lineup_id FROM players_shop_campaign_lineups WHERE player_id = ? AND shop_type = ? AND campaign_id = ?`)
        .get(playerId, shopType, campaignId) as { lineup_id: number } | undefined
    return row?.lineup_id ?? null
}

/** Saves the player's pick: "ok" (also for the same pick again) or "taken" (another line-up was picked already). */
export function setCampaignLineupSync(playerId: number, shopType: number, campaignId: number, lineupId: number): "ok" | "taken" {
    const current = getCampaignLineupSync(playerId, shopType, campaignId)
    if (current !== null) return current === lineupId ? "ok" : "taken"
    db().prepare(`INSERT INTO players_shop_campaign_lineups (player_id, shop_type, campaign_id, lineup_id) VALUES (?, ?, ?, ?)`)
        .run(playerId, shopType, campaignId, lineupId)
    return "ok"
}

/** Whether a shop item may be listed and sold to the player: items of a line-up only once that line-up is picked. */
export function campaignAllowsSync(playerId: number, shopType: number, item: ShopItem): boolean {
    if (item.campaign === undefined || item.lineup === undefined) return true
    return getCampaignLineupSync(playerId, shopType, item.campaign) === item.lineup
}
