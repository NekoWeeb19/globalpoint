// Which run of each limited Boss Battle boss (assets/cn_limited_boss_runs.json) is open at a game date: the run that's
// on, else the next one, else the last. The CN update builder (scripts/gen_cn_event_schedule.cjs) gives the boss's
// quests that run's dates, and the server (src/nya/eventSchedule.ts checkCnClockDependents) rebuilds the update when
// the run in effect changes, so a Queen is in the Boss Battle list only during the pick-ups that featured her in CN.
const fs = require("fs")
const path = require("path")

const FILE = path.join(__dirname, "..", "assets", "cn_limited_boss_runs.json")

/** { boss id: [[from, until], ...] } in CN time, or {} without the file. */
function readRuns() {
    try { return JSON.parse(fs.readFileSync(FILE, "utf8")).bosses ?? {} } catch { return {} }
}

/** The dates of a boss CN never ran (an empty list of runs): long over, so it's never listed. */
const NEVER = ["2011-01-01 12:00:00", "2011-01-02 11:59:59"]

/** CN time ("YYYY-MM-DD hh:mm:ss", UTC+8) to ms. */
const cnMs = text => Date.parse(String(text).replace(" ", "T") + "+08:00")

/** The run in effect at nowMs: on now, else the next, else the last. */
function runAt(runs, nowMs) {
    if (!runs || runs.length === 0) return null
    const on = runs.find(([from, until]) => cnMs(from) <= nowMs && nowMs <= cnMs(until))
    if (on) return on
    return runs.find(([from]) => cnMs(from) > nowMs) ?? runs[runs.length - 1]
}

/** A string naming the run in effect for every limited boss (stored with the update; a change rebuilds it). */
function runState(nowMs, bosses = readRuns()) {
    return Object.keys(bosses).sort((a, b) => Number(a) - Number(b)).map(boss => `${boss}:${runAt(bosses[boss], nowMs)?.[0] ?? "-"}`).join(",")
}

module.exports = { NEVER, readRuns, runAt, runState, cnMs }
