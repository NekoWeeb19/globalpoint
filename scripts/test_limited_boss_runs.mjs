// Tests scripts/limited_boss_runs.cjs: the run of a limited Boss Battle boss in effect at a game date (on now, else
// the next, else the last), and that the shipped runs file covers the Queens' CN pick-ups (the Azure Queen was
// missing from the 2023-03-02 pick-up, a player's report 2026-12-21).
//
//   node scripts/test_limited_boss_runs.mjs
import { createRequire } from "module"
const require = createRequire(import.meta.url)
const L = require("./limited_boss_runs.cjs")

let failures = 0
const check = (name, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "  -> " + JSON.stringify(detail)}`)
    if (!ok) failures++
}
const at = iso => Date.parse(iso)
const runs = [["2023-03-02 12:00:00", "2023-03-16 11:59:59"], ["2023-04-13 12:00:00", "2023-04-27 11:59:59"]]

check("during a run: that run", L.runAt(runs, at("2023-03-03T04:23:00Z"))?.[0] === "2023-03-02 12:00:00")
check("between runs: the next one", L.runAt(runs, at("2023-03-20T00:00:00Z"))?.[0] === "2023-04-13 12:00:00")
check("before the first: the first", L.runAt(runs, at("2021-11-01T00:00:00Z"))?.[0] === "2023-03-02 12:00:00")
check("after the last: the last", L.runAt(runs, at("2026-01-01T00:00:00Z"))?.[0] === "2023-04-13 12:00:00")
check("China time: 12:00 CN is 04:00 UTC (03:59 UTC is before)", L.runAt(runs, at("2023-03-02T03:59:00Z"))?.[0] === "2023-03-02 12:00:00" && L.runAt(runs, at("2023-03-02T04:00:00Z"))?.[0] === "2023-03-02 12:00:00")
check("no runs: null", L.runAt([], Date.now()) === null)

const bosses = L.readRuns()
check("the Azure Queen (22) has her 6 CN pick-ups", (bosses["22"] ?? []).length === 6, bosses["22"])
check("her first is 2023-03-02", bosses["22"]?.[0]?.[0] === "2023-03-02 12:00:00", bosses["22"]?.[0])
check("the Crimson (31) and Emerald (34) Queens are listed", (bosses["31"] ?? []).length >= 5 && (bosses["34"] ?? []).length >= 4)
const s1 = L.runState(at("2023-03-03T04:23:00Z")), s2 = L.runState(at("2023-03-20T00:00:00Z"))
check("the state changes when a run ends (so the server rebuilds)", s1 !== s2 && s1.includes("22:2023-03-02") && s2.includes("22:2023-04-13"), [s1, s2])

console.log(failures ? `\n${failures} limited boss run test(s) failed.` : "\nAll limited boss run tests passed.")
process.exit(failures ? 1 : 0)
