// English text fixes for the event shops (CN master/shop/event_item_shop): rows whose English name and description
// belong to another item. The English copy of CN's tables takes global's text for rows with the same key
// (scripts/gen_cn_text.cjs), and some event shops use the same row keys in both games with a different line-up:
// A Not-So-Silent Night's first shop sells the tickets first in CN and the Sleighbell Buckler first on global, so in
// CN it showed "Sleighbell Buckler" on a row that gives a Summoning Ticket. Only the text was off: costs, rewards,
// stock and pictures are CN's. scripts/gen_cn_event_schedule.cjs puts the fixes in the table it ships (English only;
// in Chinese the rows get CN's own text, which is right).
//
// A row is fixed when CN's own Chinese name is the name of what the row gives and the English name isn't. Its new
// name and description are copied from another row of the table with the same Chinese text whose English is right
// (so tags like "[Daily Deal]" and amounts like "× 3" read as they do elsewhere); when there's none they're built
// from the item's own English name and description.
//
// Columns: 6 tag, 7 name, 11 description; 32 reward type (0 item, 1 EXP, 2 mana, 4 armament), 33 reward id, 34 count.
//
//   node scripts/gen_cn_event_shop_text.cjs [translated dir]   -> assets/cn_event_shop_text.json
//   (translated dir: the English tables, default CN_TRANSLATED_DIR or .cdn/cn_text)
const fs = require("fs")
const path = require("path")

const SHOP = "master/shop/event_item_shop.orderedmap"
const PREFIX = 6, NAME = 7, DESCRIPTION = 11, TYPE = 32, ID = 33
// item.orderedmap: name 2, description 5; equipment.orderedmap: name 1, description 7
const ITEM_NAME = 2, ITEM_DESCRIPTION = 5, EQ_NAME = 1, EQ_DESCRIPTION = 7

const NONE = v => v === undefined || v === "" || v === "(None)"
/** A name without its leading "[...]"/"【...】" tag or trailing "× 3". */
const base = name => (name ?? "").replace(/^\s*(\[[^\]]*\]|【[^】]*】)\s*/, "").replace(/\s*[×xX]\s*[\d,]+\s*$/, "").trim()
const tagOf = name => ((name ?? "").match(/^\s*(\[[^\]]*\]|【[^】]*】)/) ?? ["", ""])[1]
const amountOf = name => { const m = (name ?? "").match(/[×xX]\s*([\d,]+)\s*$/); return m ? ` × ${m[1]}` : "" }
const same = (a, b) => (a ?? "").trim() === (b ?? "").trim()

/** What a row gives, named in both languages ({ en, zh, enDescription }), or null. */
function rewardOf(fields, t) {
    const type = fields[TYPE], id = fields[ID]
    if (type === "0") {
        const e = t.itemEn.get(id), z = t.itemZh.get(id)
        return e && z ? { en: e[ITEM_NAME], zh: z[ITEM_NAME], enDescription: e[ITEM_DESCRIPTION] } : null
    }
    if (type === "4") {
        const e = t.eqEn.get(id), z = t.eqZh.get(id)
        return e && z ? { en: e[EQ_NAME], zh: z[EQ_NAME], enDescription: e[EQ_DESCRIPTION] } : null
    }
    if (type === "2") return { en: "Mana", zh: "玛纳", enDescription: null }
    if (type === "1") return { en: "EXP", zh: "经验值", enDescription: null }
    return null
}

/**
 * The rows to fix: Map(row key -> { 6: tag, 7: name, 11: description }).
 * t: { shopEn, shopZh, itemEn, itemZh, eqEn, eqZh }, each Map(row key -> CSV fields); English = the translated copy.
 */
function shopTextFixes(t) {
    const byText = new Map(), byName = new Map(), tags = new Map(), prefixes = new Map(), descriptions = new Map()
    const broken = []
    for (const [key, en] of t.shopEn) {
        const zh = t.shopZh.get(key)
        if (!zh || zh[TYPE] !== en[TYPE] || zh[ID] !== en[ID]) continue
        const reward = rewardOf(en, t)
        if (!reward) continue
        if (same(base(en[NAME]), reward.en)) {
            byText.set(zh[NAME] + "\u0000" + zh[DESCRIPTION], en)
            if (!byName.has(zh[NAME])) byName.set(zh[NAME], en)
            if (tagOf(zh[NAME]) && tagOf(en[NAME])) tags.set(tagOf(zh[NAME]), tagOf(en[NAME]))
            if (!NONE(zh[PREFIX]) && !NONE(en[PREFIX])) prefixes.set(zh[PREFIX], en[PREFIX])
            if (!descriptions.has(`${en[TYPE]}:${en[ID]}`)) descriptions.set(`${en[TYPE]}:${en[ID]}`, en[DESCRIPTION])
        } else if (same(base(zh[NAME]), reward.zh)) broken.push([key, en, zh, reward])
    }
    const fixes = new Map()
    for (const [key, en, zh, reward] of broken) {
        const model = byText.get(zh[NAME] + "\u0000" + zh[DESCRIPTION]) ?? byName.get(zh[NAME])
        const tag = tagOf(zh[NAME])
        const name = model?.[NAME] ?? (tag ? tags.get(tag) ?? "" : "") + reward.en + amountOf(zh[NAME])
        const description = model?.[DESCRIPTION] ?? descriptions.get(`${en[TYPE]}:${en[ID]}`) ?? reward.enDescription ?? en[DESCRIPTION]
        const prefix = NONE(zh[PREFIX]) ? zh[PREFIX] : prefixes.get(zh[PREFIX]) ?? en[PREFIX]
        fixes.set(key, { [PREFIX]: prefix, [NAME]: name, [DESCRIPTION]: description })
    }
    return fixes
}

/** Rows whose English name still isn't what they give, after the fixes: [key, name, reward's name, CN's name]. */
function mismatches(t, fixes = new Map()) {
    const out = []
    for (const [key, en] of t.shopEn) {
        const reward = rewardOf(en, t)
        const name = fixes.get(key)?.[NAME] ?? en[NAME]
        if (reward && !same(base(name), reward.en)) out.push([key, name, reward.en, t.shopZh.get(key)?.[NAME] ?? "-"])
    }
    return out
}

module.exports = { shopTextFixes, mismatches, base, SHOP }

if (require.main === module) (async () => {
    const R = require("./cdn_rows.cjs")
    const { readCnTable } = require("./cn_read.cjs")
    const { uploadPath } = require("./cdn_hash.cjs")
    const translated = process.argv[2] || process.env.CN_TRANSLATED_DIR || path.join(__dirname, "..", ".cdn", "cn_text")
    const english = file => {
        const p = path.join(translated, uploadPath(file))
        return new Map(R.leaves(R.decodeFile(fs.readFileSync(p))).map(x => [x.path.join("/"), R.splitCsv(x.leaf.text.replace(/\n$/, ""))]))
    }
    const chinese = async file => new Map(Object.entries(await readCnTable(file, { raw: true })).map(([k, v]) => [k, R.splitCsv(v.replace(/\n$/, ""))]))
    const t = {
        shopEn: english(SHOP), shopZh: await chinese(SHOP),
        itemEn: english("master/item/item.orderedmap"), itemZh: await chinese("master/item/item.orderedmap"),
        eqEn: english("master/item/equipment.orderedmap"), eqZh: await chinese("master/item/equipment.orderedmap"),
    }
    if (t.shopZh.size === 0) throw new Error("CN's event shop table isn't here (CN_CDN_DIR)")
    const fixes = shopTextFixes(t)
    const rows = Object.fromEntries([...fixes].sort(([a], [b]) => Number(a) - Number(b)))
    const out = path.join(__dirname, "..", "assets", "cn_event_shop_text.json")
    fs.writeFileSync(out, JSON.stringify({ _note: "Built by scripts/gen_cn_event_shop_text.cjs: English name (7), tag (6) and description (11) for event shop rows whose English copy belonged to another item.", table: SHOP, rows }, null, 1) + "\n")
    const left = mismatches(t, fixes)
    console.log(`${fixes.size} event shop row(s) fixed -> ${path.relative(process.cwd(), out)}`)
    if (left.length) console.log(`still not their item's name (CN's own text differs too): ${left.map(l => `${l[0]} "${l[1]}"`).join(", ")}`)
})().catch(e => { console.error(e); process.exit(1) })
