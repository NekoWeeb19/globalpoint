// A world story event's box summon: the event's own row names it (column 14), the box summon's row names its ticket
// (column 2), and its boxes (box.orderedmap, "summon/box") have dates of their own. The game counts a box as unlocked
// only inside its dates, and opening a box summon with none unlocked stops the game (C3425).
const DATE = /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g
const FAR = "2040"
const dates = text => (text.match(DATE) ?? []).filter(d => d < FAR).sort()
const firstLine = text => text.split("\n")[0]

// tables: { story, boxGacha, box, item }, each a decoded table. The box summon of one world story event, or null
function storyBox(tables, eventId, R) {
    const leaf = (tree, p) => R.leaves(tree).find(l => l.path.join("/") === p)?.leaf
    const event = leaf(tables.story, String(eventId))
    const id = event && R.splitCsv(firstLine(event.text))[14]
    const boxGacha = id && id !== "(None)" ? leaf(tables.boxGacha, id) : undefined
    if (!boxGacha) return null
    const ticketId = R.splitCsv(firstLine(boxGacha.text))[2]
    return { id, event, boxGacha, ticketId, ticket: leaf(tables.item, ticketId),
        boxes: R.leaves(tables.box).filter(l => l.path[0] === id).map(l => ({ p: l.path.join("/"), leaf: l.leaf })) }
}

// The box summon, its last boxes and its ticket stay until the event's exchange closes (the last date of its row), as in
// CN's own later events: put on CN's dates with JP's shorter length, the boxes of The Poppet Princess and Legacy of the
// Deep closed about a week before it, and the tickets of CN's first four story events expired with the event's quests.
// Returns what was extended.
function keepOpenUntilExchangeCloses(tables, eventId, R) {
    const s = storyBox(tables, eventId, R)
    const own = s ? dates(s.event.text) : []
    if (own.length < 2) return []
    const start = own[0], close = own[own.length - 1]
    const extend = leaves => {
        const ends = leaves.map(l => dates(l.text)).filter(d => d.length >= 2).map(d => d[d.length - 1])
        if (ends.length === 0) return false
        const last = ends.sort()[ends.length - 1]
        if (last >= close || last < start) return false // long enough, or not on the event's dates at all
        for (const l of leaves) R.setLeafText(l, l.text.replace(DATE, d => d === last ? close : d))
        return true
    }
    const done = []
    if (extend([s.boxGacha])) done.push("box summon")
    if (extend(s.boxes.map(b => b.leaf))) done.push("boxes")
    if (s.ticket && extend([s.ticket])) done.push("ticket")
    return done
}

module.exports = { storyBox, keepOpenUntilExchangeCloses }
