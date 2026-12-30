// A fingerprint of the saved schedules (and the custom units) the CN game update is built from (.database/event_schedule.json
// and campaign_schedule.json). scripts/gen_cn_event_schedule.cjs stores the fingerprint it built from in
// .database/cn_schedule_built.json; the server compares it at start (src/nya/eventSchedule.ts) and rebuilds
// the update when the schedules changed without a dashboard edit (an imported save, a data pack, a copy from a PC).
const fs = require("fs")
const path = require("path")
const crypto = require("crypto")

// raised when scripts/gen_cn_event_schedule.cjs changes what it writes, so every install rebuilds its
// update once (2: permanent dungeons kept open; 3: one Launch Gala banner at a time; 4: blank announcements hidden; 6: column 26 change of revision 5 undone; 7: armament ticket deadlines end with their pull window; 8: own rates copies (tried, removed); 9: test, no ticket items (removed); 10: armament portals keep their rates loaded (freemium flag on); 11: launch units MB2 on later waves; 12: MB2 by JP waves; 13: home banners without a picture hidden; 14: world story banners on their events dates; 16: The Haunt from 2020-01; 17: unit banners without art dated 2011 unless scheduled; 18: every-element daily quests open with their event, 2001; 19: CN-only items of shared events' shops move with them; 20: early events' shops (CN 2021 dates) put on their events' dates; 21: broken English UI text templates fixed (U_f72d75); 22: shared events move CN's own rows, event parts on the other launch's dates lined up, wrong event names fixed; 23: the Black Clover collab's name in English; 24: CN events move the summon banners that opened with them, e.g. the Haruhi and Konosuba collab banners; 25: global-only items (Polar Bear Cookies, People's Choice Tickets 04-06) added to CN's item table; 26: The Haunt's 2020-01 to 2021-04 copies on keys under 1000 (keys 50001+ became event 51, C8601); 27: the Star Speck Exchange's English names and descriptions on the right products; 28: the stamina campaigns shipped are saved for real stamina (.database/cn_stamina_campaigns.json); 29: The Haunt copy months unlock floors 4-30 (column 12 named CN's floor key, so only Floors 1-3 showed); 30: art fixes shipped in every update (assets/cn_art_fixes: Vagner's sprites, guest units' icons); 31: the summon feature table in every update (a game whose table came from another server lacked banner 61's rows, C2032); 32: boss model names matching the boss table again (Modified Purger, Sticky King Polu: F0); 33: CN reruns with wrong summon art given their original's (71 with A Not-So-Silent Night, 70, 1547, 1518, 1526-1530, 25010); 34: two more story event names fixed (200024 New Year Celebration Quests, 200026 Mushroom Madness 8 Quests); 35: a login bonus day that gives a unit shows a reward-size icon (Mew (New Year), normal_ny20_jan day 5); 36: voice actors CN leaves blank ("--", "This unit has no voice lines") filled from global (assets/cn_voice_actors.json), unit text table in every update; 37: old unit and armament banners (2019-2022) take the general tickets instead of their own, assets/cn_general_ticket_banners.json); 38: CN's real calendar (assets/cn_calendar_dates.json, scripts/cn_calendar.cjs): CN's own dates from its 2021-10-26 launch, events CN never ran in 2020, The Haunt on CN's 2022-05-12, one Launch Gala); 39: CN's last permanent content kept open past the shutdown as the CN fork does (raid 7, the constant boss events, their missions and news), three cut summer stories shipped whole from global (assets/cn_story_fixes), 2022 pools for banners 9090 and 42, element pictures for armament banners 5000-5006, the two Japanese ability templates in English, rerun parts on the first run's dates put on the rerun's; 40: cells still in Japanese given English: global's (assets/cn_jp_text_fixes.json: the summer 2022 login bonus, Star Heroes banners, a few names) and our own for the JP-only Black Clover collab (assets/cn_jp_translations.json: stories, titles, items, missions, unit text); 41: campaign mission groups take their missions' window when CN's calendar moved only the missions (scripts/cn_campaign_windows.cjs: two Treasure Hunts, Black Clover), boss event 2's two regular missions on CN's run; 42: ways into the promo mission groups (scripts/cn_promo_entries.cjs): home carousel banners for Black Clover and Summer 2020 with English pictures (art fixes rule 5), CN's Z collab banner linked to its own group, the Events badge for four groups with no picture, no home icon under the carousels; 43: the colorless middle-cannon enemy shot CN's files lack, from global (art fixes rule 6: Black Clover's Black Dragon battle stopped loading with "Insufficient data"); 44: event box summons on the other launch's dates lined up with their events (Neon Skyline's box summon 1 on JP's 2020 dates, C3425); 45: their boxes too (box.orderedmap, still on JP's 2020 dates, so no box was unlocked: C3425 again); 46: each summon banner once, as CN ran it (CN's files hold JP's original and CN's own copy; the original takes the copy's cells, the copy is hidden: 260 pairs, e.g. 6 and 63 Holiday Festival); 47: the file names of the updates the 3-part OBB holds (assets/cn_obb_update_names.txt.gz): on a phone with the 1.0 data pack 315 unit banners counted as having no picture and were hidden, the Launch Gala too; 48: JP-only banners the fork hides under another number hidden too (15016, JP's freemium armament portal, open beside CN's in December 2021), the Z collab rerun on CN's 2023 run (30000 <- 1552); 49: the Halloween 2020 New Faces banner (45, 1513) shows its own units (CN's top picture there is a summer rerun's; rows from rerun 96); 50: Treasure Hunt "ending soon" login pop-ups on their hunts' dates (12 kept JP's: e.g. Treasure Hunt 14's came up on 2022-03-24 and led to an empty exchange); 51: Zombie Land Saga part 2 (banner 44) shown on phones (it had no summon page rows there and was hidden; rows from CN's copy 1512); 52: the Pu Lilie medal trade-in's first five line-ups on CN's Trial dates (2022-06-16 to 2023-09-07; they kept JP's 2020-21 dates, leaving the trade-in empty for almost two years), and every other event part still dated before CN's launch put on its CN-run event (Trial by Light's missions, the Lightcrest Serpent exchange, Shifting Tracks quest 2, help pages, home announcements, how-to-play intros) with the events' currencies usable until their exchanges close; 53: Boss Battle additions on CN's announced dates (Bilibili posts): The Descension's six Serpents from 2023-05-25 / 2023-07-06 (they opened in 2021 before any Serpent event), Tidal Kraken, Sec-5200Li, Nether Fox, Ignis Cryptkeeper, Aero Cavalry, Lightning Hollow and several Expert difficulties, with their coin exchanges; 54: Trials 2-5 (Light, Wind, Thunder, Fire) show global's rank rewards (title, Pu Lilie medals, beads, ★5 ingot), which the server pays, not CN's cut-down ingot-only list; 55: the server's CN shop data lists item-selection campaigns and each item's line-up (the Abyss Beast exchange's line-up pick, shop/get_campaign_lineup_id); 56: Step-up missions open on CN's 2022-09-29 (they showed from JP's 2020-11-27, and their Haunt mission opened The Haunt before 2022-05-12); 57: limited Boss Battle bosses (the Queens, Arch Guardian) open during each pick-up CN featured them in (assets/cn_limited_boss_runs.json; their rows held only CN's last run, so the Azure Queen was missing from the 2023-03-02 pick-up; 58: Boss Coin Exchange items open with the quests that drop their coin, and event shop rows named after the item they sell (pull requests 6 and 7); 59: a moved world story event takes its whole box summon and ticket along, also when the catalog doesn't link them (The Poppet Princess's box summon 2, C3425), and story events' boxes and tickets last until the exchange closes; 60: the Amity Scroll armaments go on sale on CN's dates, 2022-11-03 and 2023-03-09; 61: limited bosses open only in pick-ups that featured them: the second Jade Queen entry (36, 2023-07-21) is hidden and the Arch Guardian waits for 2023-10-19)
const BUILDER_REVISION = 61

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return null } }

/** Same order of keys everywhere, so formatting doesn't change the fingerprint. */
const stable = value => Array.isArray(value) ? value.map(stable)
    : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]))
    : value

/** The fingerprint of the schedules in a .database folder. Missing files count as empty schedules. */
function scheduleFingerprint(dataDir) {
    const events = readJson(path.join(dataDir, "event_schedule.json"))?.entries ?? []
    const campaigns = readJson(path.join(dataDir, "campaign_schedule.json")) ?? {}
    const yearly = ["yearlyLoginBonuses", "yearlyFreePulls", "yearlyRewardRuns", "yearlyStaminaRuns"]
        .map(key => [key, Array.isArray(campaigns[key]) ? [...campaigns[key]].map(String).sort() : []])
    // custom units (assets/custom_units, scripts/custom_units.cjs): a unit added or changed needs its rows shipped
    // (only counted when there are any, so installs without custom units keep their fingerprint)
    const CU = require("./custom_units.cjs")
    const custom = [CU.readCustomUnits().fingerprint, CU.readUnitChanges().fingerprint].filter(Boolean).join(",")
    // and the kit rows (assets/kit_dates.json): an edited row ships at the next start, not only when a date passes
    let kits = ""
    try { kits = crypto.createHash("sha1").update(fs.readFileSync(path.join(__dirname, "..", "assets", "kit_dates.json"))).digest("hex") } catch { }
    // and CN's calendar (assets/cn_calendar_dates.json): a new import ships at the next start
    let calendar = ""
    try { calendar = crypto.createHash("sha1").update(fs.readFileSync(path.join(__dirname, "..", "assets", "cn_calendar_dates.json"))).digest("hex") } catch { }
    // and the Japanese-cell English (assets/cn_jp_text_fixes.json, cn_jp_translations.json): new English ships at the next start
    let jpText = null
    try {
        const hash = crypto.createHash("sha1")
        for (const name of ["cn_jp_text_fixes.json", "cn_jp_translations.json"]) { const file = path.join(__dirname, "..", "assets", name); if (fs.existsSync(file)) hash.update(fs.readFileSync(file)) }
        jpText = hash.digest("hex")
    } catch { }
    // and the enemy strength (scripts/enemy_scaling.cjs; only when set, so other installs keep their fingerprint)
    const ES = require("./enemy_scaling.cjs"), enemy = ES.readEnemyScaling(dataDir)
    // and the summon rates (scripts/gacha_odds.cjs; only when changed)
    const GO = require("./gacha_odds.cjs"), rates = GO.readGachaRates(dataDir)
    // and the game's language (scripts/game_language.cjs; only when not English)
    const GL = require("./game_language.cjs"), language = GL.readGameLanguage(dataDir)
    // in Chinese, also whether CN's pictures are here (a Chinese art pack imported later ships them at the next start)
    const chineseArt = language === "zh" && GL.chineseArtReady(require("./cn_archives.cjs").cnDir())
    // and the Chinese community's fixes (assets/cn_zh_fixes.json): a new version ships at the next start
    const zhFixes = language === "zh" ? require("./cn_language.cjs").zhFixes().hash : ""
    return crypto.createHash("sha1").update(JSON.stringify(stable({ events, yearly, builder: BUILDER_REVISION, ...(custom ? { custom } : {}), ...(kits ? { kits } : {}), ...(calendar ? { calendar } : {}), ...(jpText ? { jpText } : {}), ...(ES.isDefault(enemy) ? {} : { enemy }), ...(GO.isDefault(rates) ? {} : { rates }), ...(language === GL.DEFAULT_LANGUAGE ? {} : { language, ...(chineseArt ? { chineseArt } : {}), ...(zhFixes ? { zhFixes } : {}) }) }))).digest("hex")
}

/** What the current CN update was built from, or null (an update built before this was recorded). */
function readBuilt(dataDir) {
    return readJson(path.join(dataDir, "cn_schedule_built.json"))
}

module.exports = { scheduleFingerprint, readBuilt }
