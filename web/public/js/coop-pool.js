// Co-op partner pool editor on the player page (section #coop-pool): COM partner teams kept in the save, made of any units
// and armaments. Each co-op room draws two of the teams that are on, at random by weight; a team of the stage's
// recommended element has its weight multiplied by the element boost. Saved with POST /api/server/save/coopPool
// (src/nya/coopPartnerPool.ts); unit and armament names come from /api/unit-editor/units and /armaments.
(function () {
    const section = document.getElementById("coop-pool")
    if (!section) return
    const playerId = Number(section.dataset.playerId)
    const $ = id => document.getElementById(id)
    const list = $("coopPoolTeams"), message = $("coopPoolMessage"), boostInput = $("coopPoolBoost"), stageSelect = $("coopPoolStage")
    const addButton = $("coopPoolAdd"), saveButton = $("coopPoolSave"), starterButton = $("coopPoolStarter")
    const exportLink = $("coopPoolExport"), importInput = $("coopPoolImport"), importChoice = $("coopPoolImportChoice")

    const ELEMENTS = ["Fire", "Water", "Thunder", "Wind", "Light", "Dark"]
    const MAX_UNCAP = { 1: 12, 2: 10, 3: 8, 4: 6, 5: 4 }
    const MAX_TEAMS = 50
    const t = text => (window.t ? window.t(text) : text)

    // unit and armament names (the game's own tables); without them, IDs can still be typed
    let units = new Map(), armaments = new Map()
    const unitLabel = u => `${u.name}${u.title ? " — " + u.title : ""} · ${u.rarity}★ ${u.element} (#${u.id})`
    // the armament list's rarity can be 0 (unknown): left out then
    const stars = a => a.rarity > 0 ? " · " + a.rarity + "★" : ""
    const armamentLabel = a => a.name + stars(a) + " (#" + a.id + ")"
    function fillDatalist(id, entries, label) {
        const datalist = $(id)
        datalist.replaceChildren(...[...entries.values()].map(x => Object.assign(document.createElement("option"), { value: label(x) })))
    }
    /** The id in a search box: a list entry ending in (#id), or a bare number; null when empty, NaN when unreadable. */
    const idOf = text => {
        const s = String(text ?? "").trim()
        if (s === "") return null
        const m = /\(#(\d+)\)\s*$/.exec(s) || /^#?(\d+)$/.exec(s)
        return m ? Number(m[1]) : NaN
    }

    const el = (tag, props = {}, ...children) => {
        const node = Object.assign(document.createElement(tag), props)
        for (const child of children) if (child !== null && child !== undefined) node.append(child)
        return node
    }
    const INPUT = "rounded-2xl border border-outline-variant bg-surface-container-low text-on-surface px-3 py-2"
    const SMALL_BUTTON = "text-sm border border-outline-variant text-on-surface h-[32px] px-[14px] rounded-full disabled:opacity-40"
    const select = (options, value) => {
        const s = el("select", { className: INPUT })
        for (const [v, text] of options) s.append(el("option", { value: String(v), textContent: text }))
        s.value = String(value)
        return s
    }
    const number = (value, min, max, width = "5rem") => {
        const input = el("input", { type: "number", min, max, step: 1, value, className: INPUT })
        input.style.width = width
        return input
    }
    const labelled = (text, control) => el("label", { className: "flex flex-col gap-1 text-sm text-on-surface-variant" }, text, control)

    // --- one slot's pickers -------------------------------------------------------------------------------------

    /** A unit slot: name search, uncap (shown as its level) and Mana Boards. */
    function unitPicker(unit, onChange) {
        const search = el("input", { type: "text", placeholder: t("Unit name or ID"), autocomplete: "off", className: INPUT })
        search.setAttribute("list", "coopPoolUnitNames")
        search.style.width = "100%"
        const uncap = el("select", { className: INPUT })
        const boards = select([[2, t("Boards 1+2")], [1, t("Board 1")], [0, t("No Mana Board")]], unit?.manaBoards ?? 2)
        const shown = el("span", { className: "text-xs text-on-surface-variant" })
        const extras = el("div", { className: "flex gap-1 flex-wrap" }, uncap, boards)
        function fillUncap(keep) {
            const data = units.get(idOf(search.value))
            const max = data ? MAX_UNCAP[data.rarity] ?? 0 : 12
            const base = data ? 30 + 10 * data.rarity : null
            uncap.replaceChildren(...Array.from({ length: max + 1 }, (_, i) =>
                el("option", { value: String(max - i), textContent: base === null ? `${t("Uncap")} ${max - i}` : `Lv ${base + 5 * (max - i)} (${t("uncap")} ${max - i})` })))
            uncap.value = String(keep !== undefined && keep <= max ? keep : max)
        }
        function refresh(keepUncap) {
            const id = idOf(search.value)
            const data = units.get(id)
            shown.textContent = id === null ? "" : Number.isNaN(id) ? t("Pick a unit from the list, or type its ID.") : data ? "" : units.size ? `${t("Unit")} #${id}` : ""
            // a typed ID of a listed unit shows its name
            if (data && document.activeElement !== search) search.value = unitLabel(data)
            extras.style.display = id === null || Number.isNaN(id) ? "none" : ""
            fillUncap(keepUncap)
        }
        if (unit) search.value = units.has(unit.id) ? unitLabel(units.get(unit.id)) : String(unit.id)
        refresh(unit?.uncap)
        search.addEventListener("change", () => { refresh(); onChange() })
        uncap.addEventListener("change", onChange)
        boards.addEventListener("change", onChange)
        return {
            node: el("div", { className: "flex flex-col gap-1" }, search, extras, shown),
            value: () => {
                const id = idOf(search.value)
                return id === null ? null : { id, uncap: Number(uncap.value), manaBoards: Number(boards.value) }
            },
            element: () => units.get(idOf(search.value))?.element,
            relabel: () => { const id = idOf(search.value); if (units.has(id)) search.value = unitLabel(units.get(id)); refresh(Number(uncap.value)) },
        }
    }

    /** An armament slot: name search, level (up to its max) and augment level. */
    function armamentPicker(armament, onChange) {
        const search = el("input", { type: "text", placeholder: t("Armament name or ID"), autocomplete: "off", className: INPUT })
        search.setAttribute("list", "coopPoolArmamentNames")
        search.style.width = "100%"
        const level = number(armament?.level ?? 5, 1, 10, "4.5rem")
        const augment = number(armament?.augment ?? 0, 0, 50, "4.5rem")
        const extras = el("div", { className: "flex gap-2 items-end flex-wrap" }, labelled(t("Level"), level), labelled(t("Augment"), augment))
        function refresh(fillMax) {
            const id = idOf(search.value)
            const data = armaments.get(id)
            extras.style.display = id === null || Number.isNaN(id) ? "none" : ""
            if (data && document.activeElement !== search) search.value = armamentLabel(data)
            if (data) { level.max = data.maxLevel; if (fillMax || Number(level.value) > data.maxLevel) level.value = data.maxLevel }
        }
        if (armament) search.value = armaments.has(armament.id) ? armamentLabel(armaments.get(armament.id)) : String(armament.id)
        refresh(false)
        search.addEventListener("change", () => { refresh(true); onChange() })
        return {
            node: el("div", { className: "flex flex-col gap-1" }, search, extras),
            value: () => {
                const id = idOf(search.value)
                return id === null ? null : { id, level: Number(level.value), augment: Number(augment.value) }
            },
            relabel: () => { const id = idOf(search.value); if (armaments.has(id)) search.value = armamentLabel(armaments.get(id)); refresh(false) },
        }
    }

    function soulPicker(soul, onChange) {
        const search = el("input", { type: "text", placeholder: t("Soul (armament) name or ID"), autocomplete: "off", className: INPUT })
        search.setAttribute("list", "coopPoolArmamentNames")
        search.style.width = "100%"
        if (soul) search.value = armaments.has(soul) ? armamentLabel(armaments.get(soul)) : String(soul)
        search.addEventListener("change", onChange)
        return {
            node: search,
            value: () => idOf(search.value),
            relabel: () => { const id = idOf(search.value); if (armaments.has(id)) search.value = armamentLabel(armaments.get(id)) },
        }
    }

    // --- teams ---------------------------------------------------------------------------------------------------

    let teams = [] // { node, value(), element(), chance, relabel() }
    /** The editor as last loaded or saved, to tell whether it has unsaved changes. */
    let savedSnapshot = ""
    const snapshot = () => JSON.stringify({ boost: Number(boostInput.value), teams: teams.map(team => team.value()) })
    const isDirty = () => savedSnapshot !== "" && snapshot() !== savedSnapshot

    // a bar at the bottom of the screen while there are unsaved changes, wherever the page is scrolled
    const barSave = el("button", { type: "button", className: "text-sm bg-primary text-on-primary h-[34px] px-[18px] rounded-full disabled:opacity-40", textContent: t("Save pool") })
    const barText = el("span", { className: "text-sm" })
    barText.style.whiteSpace = barSave.style.whiteSpace = "nowrap"
    const dirtyBar = el("div", { className: "flex gap-3 items-center bg-surface-container-high text-on-surface border border-outline-variant rounded-full px-4 py-2 shadow-lg" },
        barText, barSave)
    // bottom left, clear of the round button at the bottom right that scrolls the page up
    Object.assign(dirtyBar.style, { position: "fixed", bottom: "16px", left: "16px", zIndex: "50", display: "none" })
    document.body.appendChild(dirtyBar)
    let barNote = null // a moment's "Saved" or an error, shown in the bar
    function updateDirty() {
        dirtyBar.style.maxWidth = Math.max(200, window.innerWidth - 104) + "px"
        if (barNote) { barText.textContent = barNote; barSave.style.display = isDirty() ? "" : "none"; dirtyBar.style.display = ""; return }
        barText.textContent = t("Unsaved pool changes")
        barSave.style.display = ""
        dirtyBar.style.display = isDirty() ? "" : "none"
    }
    function noteInBar(text, ms) {
        barNote = text; updateDirty()
        if (ms) setTimeout(() => { if (barNote === text) { barNote = null; updateDirty() } }, ms)
    }
    section.addEventListener("input", () => updateDirty())
    section.addEventListener("change", () => updateDirty())
    window.addEventListener("beforeunload", event => { if (isDirty()) { event.preventDefault(); event.returnValue = "" } })

    /** A team's card: one summary line, and the full slots under Edit (open from the start for a new, empty team). */
    function teamCard(team, open = team === null) {
        const card = el("div", { className: "flex flex-col gap-3 p-4 border border-outline-variant bg-surface-container-low rounded-2xl w-full" })
        const name = el("input", { type: "text", maxLength: 40, value: team?.name ?? `Team ${teams.length + 1}`, className: INPUT })
        const weight = number(team?.weight ?? 10, 1, 100)
        const element = select([["auto", t("Auto (from its units)")], ["none", t("None")], ...ELEMENTS.map((e, i) => [i, t(e)])], team?.element ?? "auto")
        const enabled = el("input", { type: "checkbox", checked: team?.enabled !== false })
        const chance = el("span", { className: "text-sm text-on-surface-variant" })
        const who = el("p", { className: "text-sm text-on-surface-variant w-full" })
        const changed = () => { updateChances(); showWho() }
        for (const control of [weight, element, enabled]) control.addEventListener("change", changed)
        weight.addEventListener("input", changed)

        const mains = [0, 1, 2].map(i => unitPicker(team?.units?.[i] ?? null, changed))
        const unisons = [0, 1, 2].map(i => unitPicker(team?.unisonUnits?.[i] ?? null, changed))
        const arms = [0, 1, 2].map(i => armamentPicker(team?.armaments?.[i] ?? null, changed))
        const souls = [0, 1, 2].map(i => soulPicker(team?.souls?.[i] ?? null, changed))

        const entry = {
            node: card,
            chance,
            value: () => ({
                name: name.value, enabled: enabled.checked, weight: Number(weight.value),
                element: element.value === "auto" || element.value === "none" ? element.value : Number(element.value),
                units: mains.map(p => p.value()), unisonUnits: unisons.map(p => p.value()),
                armaments: arms.map(p => p.value()), souls: souls.map(p => p.value()),
            }),
            /** The element the team counts as (as the server works it out: more than half of its main units for Auto). */
            element: () => {
                if (element.value === "none") return undefined
                if (element.value !== "auto") return Number(element.value)
                const found = mains.map(p => p.element()).filter(Boolean).map(e => ELEMENTS.indexOf(e)).filter(i => i >= 0)
                for (const e of new Set(found)) if (found.filter(x => x === e).length * 2 > found.length) return e
                return undefined
            },
            relabel: () => { [...mains, ...unisons, ...arms, ...souls].forEach(p => p.relabel()); showWho() },
        }
        /** The units by name, on the folded card. */
        function showWho() {
            const nameOf = u => units.get(u.id)?.name ?? "#" + u.id
            const main = mains.map(p => p.value()).filter(u => u && !Number.isNaN(u.id)).map(nameOf)
            const unison = unisons.map(p => p.value()).filter(u => u && !Number.isNaN(u.id)).map(nameOf)
            who.textContent = (main.length ? main.join(", ") : t("No main unit yet")) + (unison.length ? " · " + t("Unison") + ": " + unison.join(", ") : "")
        }

        const move = by => {
            const index = teams.indexOf(entry), to = index + by
            if (to < 0 || to >= teams.length) return
            teams.splice(index, 1); teams.splice(to, 0, entry)
            render()
        }
        const buttons = el("div", { className: "flex gap-2 flex-wrap" },
            el("button", { type: "button", className: SMALL_BUTTON, textContent: "↑", title: t("Move up"), onclick: () => move(-1) }),
            el("button", { type: "button", className: SMALL_BUTTON, textContent: "↓", title: t("Move down"), onclick: () => move(1) }),
            el("button", { type: "button", className: SMALL_BUTTON, textContent: t("Duplicate"), onclick: () => {
                if (teams.length >= MAX_TEAMS) return
                const copy = entry.value(); copy.name = copy.name + " " + t("(copy)")
                teams.splice(teams.indexOf(entry) + 1, 0, teamCard(copy)); render()
            } }),
            el("button", { type: "button", className: SMALL_BUTTON, textContent: t("Delete"), onclick: () => {
                if (!confirm(`Delete the team "${name.value}"? (Nothing changes until you save the pool.)`)) return
                teams.splice(teams.indexOf(entry), 1); render()
            } }))

        const column = (title, picker) => el("div", { className: "flex flex-col gap-1 min-w-0" }, el("span", { className: "text-sm font-semibold text-on-surface", textContent: title }), picker.node)
        const slots = el("div", { className: "grid gap-3 w-full", style: "grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr))" },
            ...[0, 1, 2].map(i => el("div", { className: "flex flex-col gap-2 p-3 border border-outline-variant rounded-2xl" },
                el("span", { className: "text-on-surface font-semibold", textContent: `${t("Slot")} ${i + 1}` }),
                column(t("Main unit"), mains[i]), column(t("Unison unit"), unisons[i]),
                column(t("Armament"), arms[i]), column(t("Soul"), souls[i]))))

        // folded: on/off, the name and Edit on one line, then weight and chance, then the units; Edit opens the rest
        const title = el("span", { className: "text-on-surface font-semibold flex-1 min-w-0" })
        const showTitle = () => { title.textContent = name.value || t("(no name)") }
        name.addEventListener("input", showTitle)
        showTitle()
        const fields = el("div", { className: "flex gap-3 flex-wrap items-end" },
            labelled(t("Name"), name), labelled(t("Weight (1-100)"), weight), labelled(t("Element"), element))
        const body = el("div", { className: "flex flex-col gap-3 w-full" }, fields, buttons, slots)
        const toggle = el("button", { type: "button", className: SMALL_BUTTON })
        const setOpen = value => { open = value; body.style.display = open ? "" : "none"; toggle.textContent = open ? t("Done") : t("Edit") }
        toggle.addEventListener("click", () => setOpen(!open))
        setOpen(open)
        card.className = "flex flex-col gap-2 p-3 border border-outline-variant bg-surface-container-low rounded-2xl w-full"
        card.append(
            el("div", { className: "flex gap-3 items-center w-full" },
                el("label", { className: "flex gap-1 items-center text-sm text-on-surface", title: t("On") }, enabled, t("On")),
                title, toggle),
            chance, who, body)
        showWho()
        return entry
    }

    function render() {
        list.replaceChildren(...teams.map(team => team.node))
        if (teams.length === 0) list.append(el("p", { className: "text-on-surface-variant text-center", textContent: t("No teams yet: co-op partners come from your parties. Add a team to start a pool.") }))
        addButton.disabled = teams.length >= MAX_TEAMS
        updateChances()
        updateDirty()
    }

    /** For each team: the chance it is one of the two partners in a room, on a stage of the element picked above the list. */
    function updateChances() {
        const stage = stageSelect.value === "" ? undefined : Number(stageSelect.value)
        const boost = Math.max(1, Number(boostInput.value) || 1)
        const weights = teams.map(team => {
            const v = team.value()
            if (!v.enabled || !(v.weight >= 1)) return 0
            return stage !== undefined && team.element() === stage ? v.weight * boost : v.weight
        })
        const total = weights.reduce((a, b) => a + b, 0)
        const drawn = weights.filter(w => w > 0).length
        teams.forEach((team, i) => {
            const w = weights[i]
            if (w === 0) { team.chance.textContent = `${t("Weight")} ${team.value().weight} · ${t("Off: never drawn")}`; return }
            // first draw, or second after another team j was drawn first
            let p = w / total
            weights.forEach((wj, j) => { if (j !== i && wj > 0 && total > wj) p += (wj / total) * (w / (total - wj)) })
            const element = team.element()
            team.chance.textContent = `${t("Weight")} ${team.value().weight} · ${t("Chance per room")}: ${Math.round(Math.min(1, p) * 1000) / 10}%` +
                (drawn === 1 ? ` (${t("the other partner comes from your parties")})` : "") +
                (element === undefined ? "" : ` · ${t(ELEMENTS[element])}`)
        })
    }

    // --- loading and saving --------------------------------------------------------------------------------------

    async function load() {
        message.textContent = t("Loading...")
        try {
            const response = await fetch("/api/server/save/coopPool?playerId=" + playerId)
            const reply = await response.json()
            if (!response.ok) throw new Error(reply.message || response.statusText)
            boostInput.value = reply.elementBoost
            teams = reply.teams.map(team => teamCard(team))
            render()
            savedSnapshot = snapshot()
            updateDirty()
            // the latest co-op room's partners and where they came from (since the server started)
            const last = reply.lastRoom
            $("coopPoolLastRoom").replaceChildren(...(last ? [
                el("b", { textContent: t("Last co-op room") + ": " }),
                ...last.partners.map((p, i) => el("span", { textContent: (i ? ", " : "") + p.label + " (" + t(p.fromPool ? "from the pool" : "from your parties") + ")" })),
            ] : [el("span", { textContent: t("No co-op room since the server started.") })]))
            message.textContent = ""
        } catch (error) {
            message.textContent = "Error: " + error.message
        }
    }

    async function save() {
        saveButton.disabled = barSave.disabled = true
        message.textContent = t("Saving...")
        try {
            const body = { playerId, elementBoost: Number(boostInput.value), teams: teams.map(team => team.value()) }
            const bad = body.teams.flatMap(team => [...team.units, ...team.unisonUnits, ...team.armaments].filter(x => x && Number.isNaN(x.id)))
            if (bad.length || body.teams.some(team => team.souls.some(Number.isNaN))) throw new Error(t("A slot has a name that isn't in the list: pick it from the suggestions, or type its ID."))
            const response = await fetch("/api/server/save/coopPool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
            const reply = await response.json().catch(() => ({}))
            if (!response.ok) throw new Error(reply.message || response.statusText)
            savedSnapshot = snapshot()
            message.textContent = reply.message
            noteInBar(t("Pool saved."), 2500)
        } catch (error) {
            message.textContent = "Error: " + error.message
            if (isDirty()) noteInBar("Error: " + error.message, 8000)
        } finally {
            saveButton.disabled = barSave.disabled = false
        }
    }

    addButton.addEventListener("click", () => {
        if (teams.length >= MAX_TEAMS) return
        teams.push(teamCard(null)); render()
        teams[teams.length - 1].node.scrollIntoView({ behavior: "smooth", block: "center" })
    })
    // the ready-made teams (assets/coop_partner_pool_starter.json), added after the teams already in the editor
    starterButton.addEventListener("click", async () => {
        starterButton.disabled = true
        try {
            const response = await fetch("/api/server/save/coopPool/starter")
            const reply = await response.json()
            if (!response.ok) throw new Error(reply.message || response.statusText)
            const room = MAX_TEAMS - teams.length
            const adding = reply.teams.slice(0, Math.max(0, room))
            if (adding.length === 0) { message.textContent = t("The pool is full (50 teams): delete some teams first."); return }
            for (const team of adding) teams.push(teamCard(team))
            render()
            message.textContent = adding.length < reply.teams.length
                ? `Added ${adding.length} of the ${reply.teams.length} starter teams (the pool holds 50). Save the pool to use them.`
                : `Added ${adding.length} starter teams. Save the pool to use them.`
        } catch (error) {
            message.textContent = "Error: " + error.message
        } finally {
            starterButton.disabled = false
        }
    })
    saveButton.addEventListener("click", save)
    barSave.addEventListener("click", save)

    // Export pool: a plain download from the server (the phone companion saves those where the player picks)
    exportLink.href = "/api/server/save/coopPool/export?playerId=" + playerId
    exportLink.addEventListener("click", event => {
        if (savedSnapshot !== "" && snapshot() !== savedSnapshot
            && !confirm("The editor has changes that aren't saved. The file will have the pool as last saved. Export anyway?")) event.preventDefault()
    })

    // Import teams: the file is read here, checked by the server, then added to (or replaces) the editor's teams
    let imported = null // { teams, refused, elementBoost? }
    const hideImport = () => { importChoice.style.display = "none"; imported = null; importInput.value = "" }
    importInput.addEventListener("change", async () => {
        const file = importInput.files?.[0]
        if (!file) return
        message.textContent = t("Reading the file...")
        try {
            let data
            try { data = JSON.parse(await file.text()) } catch { throw new Error(t("This file isn't a team file (it isn't JSON).")) }
            const response = await fetch("/api/server/save/coopPool/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) })
            const reply = await response.json().catch(() => ({}))
            if (!response.ok) throw new Error(reply.message || response.statusText)
            imported = reply
            const room = MAX_TEAMS - teams.length
            // separate pieces, so the dashboard's Chinese can swap each one
            const n = reply.teams.length
            $("coopPoolImportSummary").replaceChildren(...[
                file.name + " — ",
                `${n} team${n === 1 ? "" : "s"} can be imported.`,
                reply.refused.length ? ` ${reply.refused.length} can't (below).` : "",
                n > room ? ` Only ${Math.max(room, 0)} fit when adding (the pool holds 50).` : "",
            ].filter(Boolean).map(piece => el("span", { textContent: piece })))
            $("coopPoolImportRefused").replaceChildren(...reply.refused.map(r => el("li", { textContent: `#${r.number} ${r.message}` })))
            $("coopPoolImportAdd").disabled = reply.teams.length === 0 || room <= 0
            $("coopPoolImportReplace").disabled = reply.teams.length === 0
            importChoice.style.display = ""
            message.textContent = ""
        } catch (error) {
            hideImport()
            message.textContent = "Error: " + error.message
        }
    })
    $("coopPoolImportAdd").addEventListener("click", () => {
        if (!imported) return
        const adding = imported.teams.slice(0, Math.max(0, MAX_TEAMS - teams.length))
        for (const team of adding) teams.push(teamCard(team))
        render(); hideImport()
        message.textContent = `Added ${adding.length} imported team${adding.length === 1 ? "" : "s"}. Save the pool to keep them.`
    })
    $("coopPoolImportReplace").addEventListener("click", () => {
        if (!imported) return
        if (teams.length && !confirm(`Replace the ${teams.length} team${teams.length === 1 ? "" : "s"} in the editor with the imported ones? (Nothing changes until you save the pool.)`)) return
        teams = imported.teams.slice(0, MAX_TEAMS).map(team => teamCard(team))
        if (imported.elementBoost !== undefined && imported.elementBoost >= 1 && imported.elementBoost <= 20) boostInput.value = imported.elementBoost
        render(); hideImport()
        message.textContent = `The editor now has the ${teams.length} imported team${teams.length === 1 ? "" : "s"}. Save the pool to keep them.`
    })
    $("coopPoolImportCancel").addEventListener("click", () => { hideImport(); message.textContent = "" })
    boostInput.addEventListener("input", updateChances)
    stageSelect.addEventListener("change", updateChances)

    // names first when they come quickly; the pool loads either way, and the names fill in when they arrive
    const names = Promise.all([
        fetch("/api/unit-editor/units").then(r => r.ok ? r.json() : []).catch(() => []),
        fetch("/api/unit-editor/armaments").then(r => r.ok ? r.json() : []).catch(() => []),
    ]).then(([unitList, armamentList]) => {
        units = new Map(unitList.map(u => [Number(u.id), { ...u, id: Number(u.id), rarity: Number(u.rarity) }]))
        armaments = new Map(armamentList.map(a => [Number(a.id), { ...a, id: Number(a.id), maxLevel: Number(a.maxLevel) || 1 }]))
        fillDatalist("coopPoolUnitNames", units, unitLabel)
        fillDatalist("coopPoolArmamentNames", armaments, armamentLabel)
    })
    Promise.race([names, new Promise(resolve => setTimeout(resolve, 1500))])
        .then(load)
        .then(() => names)
        .then(() => { teams.forEach(team => team.relabel()); updateChances() })
})()
