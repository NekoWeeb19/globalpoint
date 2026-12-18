// Tests assets/cn_event_shop_text.json (scripts/gen_cn_event_shop_text.cjs): event shop rows given the English name and
// description of the item they sell, and the update builder shipping them. Offline; the rule itself on made-up rows.
//
//   node scripts/test_cn_event_shop_text.mjs
import fs from "fs"
import { createRequire } from "module"

const require = createRequire(import.meta.url)
let failures = 0
const check = (name, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`)
    if (!ok) failures++
}

// the rule, on rows laid out like event_item_shop (6 tag, 7 name, 11 description, 32-34 reward)
const ES = require("./gen_cn_event_shop_text.cjs")
const shopRow = (tag, name, description, type, id, count) => {
    const c = new Array(51).fill("(None)")
    c[6] = tag; c[7] = name; c[11] = description; c[32] = type; c[33] = id; c[34] = count
    return c
}
const t = {
    shopEn: new Map([
        ["1", shopRow("(None)", "Summoning Ticket", "Good for 1 pull", "0", "999003", "1")], // right: a model
        ["2", shopRow("(None)", "Sleighbell Buckler", "A shield", "0", "999003", "1")], // the bug
        ["3", shopRow("(None)", "EXP × 1", "Used to level up", "2", "", "1200")], // mana called EXP
        ["4", shopRow("[Daily Deal]", "[Daily Deal]Mars Element", "Fire jewel", "0", "4", "1")], // right
        ["5", shopRow("(None)", "Holly Gauntlet", "A gauntlet", "0", "4", "1")], // daily deal row, no model text
        ["6", shopRow("(None)", "Odd Name", "?", "0", "999003", "1")], // CN's own text is off too: left alone
    ]),
    shopZh: new Map([
        ["1", shopRow("(None)", "通用角色单抽扭蛋券", "单抽", "0", "999003", "1")],
        ["2", shopRow("(None)", "通用角色单抽扭蛋券", "单抽", "0", "999003", "1")],
        ["3", shopRow("(None)", "玛纳 × 1200", "玛纳", "2", "", "1200")],
        ["4", shopRow("【每日交换】", "【每日交换】火神元素", "火", "0", "4", "1")],
        ["5", shopRow("【每日交换】", "【每日交换】火神元素 × 2", "火2", "0", "4", "1")],
        ["6", shopRow("(None)", "别的东西", "?", "0", "999003", "1")],
    ]),
    itemEn: new Map([["999003", ["t", "999003", "Summoning Ticket", "", "", "Good for 1 pull"]], ["4", ["m", "4", "Mars Element", "", "", "Fire jewel"]]]),
    itemZh: new Map([["999003", ["t", "999003", "通用角色单抽扭蛋券"]], ["4", ["m", "4", "火神元素"]]]),
    eqEn: new Map(), eqZh: new Map(),
}
const fixes = ES.shopTextFixes(t)
check("a right row isn't touched", !fixes.has("1") && !fixes.has("4"))
check("a row named after another item gets its item's name and the model's description", fixes.get("2")?.[7] === "Summoning Ticket" && fixes.get("2")?.[11] === "Good for 1 pull", fixes.get("2"))
check("mana and EXP rows are named by their amount", fixes.get("3")?.[7] === "Mana × 1200", fixes.get("3"))
check("a tag and an amount are put back in English", fixes.get("5")?.[7] === "[Daily Deal]Mars Element × 2" && fixes.get("5")?.[6] === "[Daily Deal]", fixes.get("5"))
check("a row whose Chinese doesn't match its item either is left alone", !fixes.has("6"))
check("after the fixes only that row is off", JSON.stringify(ES.mismatches(t, fixes).map(m => m[0])) === JSON.stringify(["6"]), ES.mismatches(t, fixes))

// the generated file
const file = JSON.parse(fs.readFileSync(new URL("../assets/cn_event_shop_text.json", import.meta.url), "utf8"))
const rows = Object.entries(file.rows)
check("the file names the event shop table", file.table === "master/shop/event_item_shop.orderedmap")
check("a few hundred rows", rows.length > 200, rows.length)
check("each sets the tag, name and description", rows.every(([, c]) => Object.keys(c).sort().join() === "11,6,7"))
check("no Chinese left in a name", rows.every(([, c]) => !/[一-鿿]/.test(c[7])), rows.filter(([, c]) => /[一-鿿]/.test(c[7])).slice(0, 3))
const n = key => file.rows[key]?.[7]
check("A Not-So-Silent Night's tickets", n("310001") === "Summoning Ticket" && n("310002") === "10-Pull Summoning Ticket" && n("310003") === "Armament Ticket", [n("310001"), n("310002"), n("310003")])
check("... its Sleighbell Bucklers", ["310007", "310008", "310009", "310010", "310011"].every(k => n(k) === "Sleighbell Buckler"))
check("... its water elements in order", n("310013") === "Water Element" && n("310016") === "Neptune Element", [n("310013"), n("310016")])
check("... and its mana row", n("310052") === "Mana × 1200", n("310052"))
check("the right rows aren't in it (310029 Summoning Ticket)", !("310029" in file.rows))

// the builder ships them, and every install rebuilds once
const builder = fs.readFileSync(new URL("./gen_cn_event_schedule.cjs", import.meta.url), "utf8")
check("the update builder applies them", builder.includes("cn_event_shop_text.json") && builder.includes("if (file === eventShopTextTable)") && builder.includes("...(eventShopTextTable ? [eventShopTextTable] : [])"))
const fingerprint = fs.readFileSync(new URL("./schedule_fingerprint.cjs", import.meta.url), "utf8")
check("builder revision raised (installs rebuild their update once)", /const BUILDER_REVISION = (\d+)/.exec(fingerprint)?.[1] >= 56)

console.log(failures ? `\n${failures} event shop text test(s) failed.` : "\nAll event shop text tests passed.")
process.exit(failures ? 1 : 0)
