/**
 * Prompt Peek
 * Lets you read exactly what SillyTavern sends to the AI: every message, every setting.
 *
 *  - Captures the request your browser sends to SillyTavern's generate endpoints
 *    (chat completion, text completion, Kobold, NovelAI, Horde).
 *  - Hides passwords / API keys before anything is stored.
 *  - Keeps the last few requests in MEMORY only (nothing is written to disk).
 *  - Runs health checks: empty messages, unresolved {{macros}}, role order, missing names,
 *    server errors, and a watch list of words that must be present.
 *
 * Note: this is what the BROWSER sends to the SillyTavern server. The server can still
 * reformat it for some providers before forwarding it (see the terminal for that).
 */
import { extension_settings, getContext } from "../../../extensions.js";
import * as ST from "../../../../script.js";

const extensionName = "prompt-peek";
const DEFAULTS = { enabled: true, max: 10, watch: "" };

/* ================================================================== */
/* Pure helpers (no page access, easy to test)                         */
/* ================================================================== */

const MASK = "••••••••";
const GEN_URL = /\/api\/(?:backends\/[^/?#]+\/generate|novelai\/generate|horde\/generate-text)(?:[?#]|$)/;
const SECRET_KEY = /(^|[_-])(password|passwd|pwd|secret|authorization|auth|bearer|cookie|api_?key|apikey|access_?token|refresh_?token)($|[_-])|_key$/i;
const SECRET_NAMES = new Set(["custom_include_headers"]);
const ENDPOINT_LABELS = {
    "chat-completions": "Chat Completion",
    "text-completions": "Text Completion",
    kobold: "KoboldAI",
    novelai: "NovelAI",
    horde: "Horde",
};

const isSecretKey = k => SECRET_NAMES.has(k) || SECRET_KEY.test(k);

function tidyString(s) {
    if (s.length > 300 && /^data:[^;,]+;base64,/.test(s)) {
        const head = s.slice(0, s.indexOf(",") + 1);
        return `${head}… (${s.length.toLocaleString("en-US")} characters of image/file data)`;
    }
    return s;
}

// Hides secrets and shortens giant base64 blobs. Returns a new object.
function sanitize(value, key) {
    if (key && isSecretKey(key) && (typeof value === "string" ? value !== "" : value && typeof value === "object")) {
        return MASK;
    }
    if (Array.isArray(value)) return value.map(v => sanitize(v, ""));
    if (value && typeof value === "object") {
        const out = {};
        for (const k of Object.keys(value)) out[k] = sanitize(value[k], k);
        return out;
    }
    if (typeof value === "string") return tidyString(value);
    return value;
}

function contentToText(content) {
    if (content === null || content === undefined) return "";
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content.map(part => {
            if (typeof part === "string") return part;
            if (part && part.type === "text") return String(part.text ?? "");
            if (part && (part.type === "image_url" || part.type === "image")) return "[image]";
            return `[${part && part.type ? part.type : "part"}]`;
        }).join("\n");
    }
    try { return JSON.stringify(content); } catch (e) { return String(content); }
}

function endpointKey(url) {
    const m = /\/api\/(?:backends\/([^/?#]+)\/generate|(novelai)\/generate|(horde)\/generate-text)/.exec(url);
    return m ? (m[1] || m[2] || m[3]) : "unknown";
}

// Turns a request body into something easy to show
function summarizeBody(url, body) {
    const clean = sanitize(body, "");
    const key = endpointKey(url);
    let messages = null;
    let prompt = null;
    const params = {};

    if (Array.isArray(clean.messages)) {
        messages = clean.messages.map(m => ({
            role: String((m && m.role) || "?"),
            name: m && m.name ? String(m.name) : "",
            text: contentToText(m && m.content),
        }));
        // Claude-style top-level system prompt
        if (clean.system) {
            messages.unshift({ role: "system", name: "(top-level system)", text: contentToText(clean.system) });
        }
    }
    if (typeof clean.prompt === "string") prompt = clean.prompt;
    else if (Array.isArray(clean.prompt)) prompt = clean.prompt.map(String).join("\n");
    else if (typeof clean.input === "string") prompt = clean.input;

    for (const k of Object.keys(clean)) {
        if (k === "messages" && messages) continue;
        if (k === "system" && messages) continue;
        if ((k === "prompt" || k === "input") && prompt !== null) continue;
        params[k] = clean[k];
    }

    const text = messages ? messages.map(m => m.text).join("\n") : (prompt || "");
    const model = clean.model || clean.model_name || "";
    const source = clean.chat_completion_source || clean.api_type || clean.type || "";
    return {
        clean,
        endpoint: key,
        endpointLabel: ENDPOINT_LABELS[key] || key,
        messages,
        prompt,
        params,
        model: String(model || ""),
        source: String(source || ""),
        stream: !!clean.stream,
        chars: text.length,
        tokens: Math.round(text.length / 3.8),
    };
}

const MACRO = /\{\{[^{}\n]{1,60}\}\}/g;

// Health checks. ctx = { name1, name2, chatLen, watch: [strings] }
function analyze(rec, ctx) {
    const out = [];
    const add = (level, text) => out.push({ level, text });
    ctx = ctx || {};
    const msgs = rec.messages;
    const fullText = msgs ? msgs.map(m => m.text).join("\n") : (rec.prompt || "");

    if (rec.status && rec.status >= 400) {
        add("bad", `The server answered with an error (${rec.status}).${rec.errorText ? " See the Raw tab for its reply." : ""}`);
    } else if (rec.status) {
        add("ok", `The server accepted the request (${rec.status}${rec.ms ? `, first reply after ${Math.round(rec.ms)} ms` : ""}).`);
    } else if (rec.error) {
        add(rec.error === "aborted" ? "info" : "bad", rec.error === "aborted" ? "The request was cancelled before it finished." : `The request failed: ${rec.error}`);
    } else {
        add("info", "Waiting for the server to answer…");
    }

    if (!msgs && !rec.prompt) {
        add("bad", "Couldn't find any messages or prompt text in this request.");
        return out;
    }

    if (msgs) {
        const counts = {};
        msgs.forEach(m => { counts[m.role] = (counts[m.role] || 0) + 1; });
        const summary = Object.keys(counts).map(r => `${counts[r]} ${r}`).join(", ");
        add("info", `${msgs.length} message${msgs.length === 1 ? "" : "s"} sent: ${summary}.`);

        if (!counts.system) add("warn", "There is no system message, so the AI gets no instructions or character card from a system role.");

        const empty = msgs.map((m, i) => (m.text.trim() === "" ? i + 1 : 0)).filter(Boolean);
        if (empty.length) add("warn", `Empty message${empty.length === 1 ? "" : "s"}: #${empty.slice(0, 8).join(", #")}${empty.length > 8 ? "…" : ""}. Some providers reject these.`);

        const dupes = [];
        for (let i = 1; i < msgs.length; i++) {
            if (msgs[i].text.trim() !== "" && msgs[i].text === msgs[i - 1].text && msgs[i].role === msgs[i - 1].role) dupes.push(i + 1);
        }
        if (dupes.length) add("warn", `Identical message repeated back-to-back at #${dupes.slice(0, 8).join(", #")}.`);

        const last = msgs[msgs.length - 1];
        if (last.role === "assistant") add("info", "The last message is from the assistant (a prefill). Some providers don't allow that.");
        else if (last.role === "system") add("warn", "The request ends with a system message. Some providers need the last message to be from the user.");

        let runs = 0;
        for (let i = 1; i < msgs.length; i++) {
            if (msgs[i].role === msgs[i - 1].role && msgs[i].role !== "system") runs++;
        }
        if (runs) add("info", `${runs} place${runs === 1 ? "" : "s"} where the same role appears twice in a row (providers may merge these).`);

        if (Number.isFinite(ctx.chatLen) && ctx.chatLen > 0) {
            const chatMsgs = (counts.user || 0) + (counts.assistant || 0);
            if (chatMsgs < ctx.chatLen) {
                add("info", `This chat has ${ctx.chatLen} visible messages; ${chatMsgs} user/assistant messages are in the request. Older ones are usually cut to fit your context size.`);
            } else {
                add("ok", `All ${ctx.chatLen} visible chat messages fit in the request.`);
            }
        }
    } else {
        add("info", `A single text prompt was sent (${rec.prompt.length.toLocaleString("en-US")} characters).`);
        if (rec.prompt.trim() === "") add("bad", "The prompt is empty.");
    }

    const macros = Array.from(new Set((fullText.match(MACRO) || []))).slice(0, 6);
    if (macros.length) add("warn", `Possible unresolved macros left in the text: ${macros.join(", ")}. These should normally be replaced before sending.`);
    else add("ok", "No unresolved {{macros}} found.");

    if (ctx.name2) {
        if (fullText.toLowerCase().includes(String(ctx.name2).toLowerCase())) add("ok", `The character name “${ctx.name2}” appears in the request.`);
        else add("warn", `The character name “${ctx.name2}” doesn't appear anywhere in the request.`);
    }
    if (ctx.name1) {
        if (fullText.toLowerCase().includes(String(ctx.name1).toLowerCase())) add("ok", `Your persona name “${ctx.name1}” appears in the request.`);
        else add("info", `Your persona name “${ctx.name1}” doesn't appear in the request.`);
    }

    (ctx.watch || []).forEach(w => {
        const needle = w.toLowerCase();
        if (msgs) {
            const hits = msgs.map((m, i) => (m.text.toLowerCase().includes(needle) ? `#${i + 1} (${m.role})` : "")).filter(Boolean);
            if (hits.length) add("ok", `Watching “${w}”: found in ${hits.slice(0, 6).join(", ")}${hits.length > 6 ? "…" : ""}.`);
            else add("bad", `Watching “${w}”: NOT found anywhere in the request.`);
        } else if (fullText.toLowerCase().includes(needle)) {
            add("ok", `Watching “${w}”: found in the prompt.`);
        } else {
            add("bad", `Watching “${w}”: NOT found anywhere in the request.`);
        }
    });

    return out;
}

function formatMessagesForCopy(rec) {
    if (rec.messages) {
        return rec.messages.map((m, i) => `[${i + 1}] ${m.role.toUpperCase()}${m.name ? ` (${m.name})` : ""}\n${m.text}`).join("\n\n");
    }
    return rec.prompt || "";
}

function splitWatch(str) {
    return String(str || "").split(",").map(s => s.trim()).filter(Boolean);
}

/* ================================================================== */
/* Settings + state                                                    */
/* ================================================================== */

function settings() {
    const s = (extension_settings[extensionName] = extension_settings[extensionName] || {});
    if (typeof s.enabled !== "boolean") s.enabled = DEFAULTS.enabled;
    if (!Number.isFinite(Number(s.max))) s.max = DEFAULTS.max;
    s.max = Math.min(50, Math.max(1, Math.round(Number(s.max))));
    if (typeof s.watch !== "string") s.watch = DEFAULTS.watch;
    return s;
}

const save = () => { try { ST.saveSettingsDebounced(); } catch (e) { /* ignore */ } };

function toast(type, msg) {
    try { toastr[type](msg, "Prompt Peek"); } catch (e) { /* ignore */ }
}

const pp = {
    recs: [],           // newest first, in memory only
    seq: 0,
    sel: null,          // id of the open request
    tab: "checks",
    search: "",
    lastType: "normal",
    renderQueued: false,
};

/* ================================================================== */
/* Capturing: a transparent tap on fetch()                             */
/* ================================================================== */

function currentCtx() {
    try {
        const c = getContext();
        return {
            name1: c.name1,
            name2: c.name2,
            chatLen: Array.isArray(c.chat) ? c.chat.filter(m => !m.is_system).length : undefined,
            watch: splitWatch(settings().watch),
        };
    } catch (e) {
        return { watch: splitWatch(settings().watch) };
    }
}

function onBegin(input, init) {
    const s = settings();
    if (!s.enabled) return null;
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (!GEN_URL.test(url)) return null;
    const method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
    if (method !== "POST") return null;
    const raw = init && init.body;
    if (typeof raw !== "string") return null;

    let body;
    try { body = JSON.parse(raw); } catch (e) { return null; }
    if (!body || typeof body !== "object") return null;

    const info = summarizeBody(url, body);
    const rec = {
        id: ++pp.seq,
        time: Date.now(),
        url,
        type: pp.lastType || "normal",
        bytes: raw.length,
        status: 0,
        ok: null,
        ms: 0,
        error: "",
        errorText: "",
        ...info,
        body: info.clean,
    };
    delete rec.clean;
    rec.ctx = currentCtx();   // the state at the moment it was sent
    rec.checks = analyze(rec, rec.ctx);

    pp.recs.unshift(rec);
    while (pp.recs.length > s.max) pp.recs.pop();
    if (pp.sel === null) pp.sel = rec.id;
    scheduleRender();
    return rec;
}

function refreshChecks(rec) {
    rec.checks = analyze(rec, rec.ctx || currentCtx());
    scheduleRender();
}

function onDone(rec, res, ms) {
    rec.status = res.status;
    rec.ok = res.ok;
    rec.ms = ms;
    refreshChecks(rec);
    if (!res.ok) {
        // Only failed replies are read, so streaming answers are never touched
        res.clone().text().then(t => {
            rec.errorText = String(t || "").slice(0, 2000);
            refreshChecks(rec);
        }).catch(() => { /* ignore */ });
    }
}

function onFail(rec, err) {
    rec.error = err && err.name === "AbortError" ? "aborted" : String((err && err.message) || err);
    refreshChecks(rec);
}

// Wraps fetch without changing what it returns
function installFetchTap(win, handler) {
    if (win.__promptPeekTap) {
        win.__promptPeekTap.handler = handler;
        return;
    }
    const original = win.fetch.bind(win);
    const tap = { handler };
    win.__promptPeekTap = tap;

    win.fetch = function (input, init) {
        let rec = null;
        try { rec = tap.handler.begin(input, init); } catch (e) { console.warn(`[${extensionName}] capture failed:`, e); }
        const started = Date.now();
        const promise = original(input, init);
        if (rec) {
            promise.then(
                res => { try { tap.handler.done(rec, res, Date.now() - started); } catch (e) { /* ignore */ } },
                err => { try { tap.handler.fail(rec, err); } catch (e) { /* ignore */ } }
            );
        }
        return promise;
    };
}

// Installed straight away so the very first generation is caught too
try {
    installFetchTap(window, { begin: onBegin, done: onDone, fail: onFail });
} catch (error) {
    console.error(`[${extensionName}] Couldn't install the capture:`, error);
}

/* ================================================================== */
/* Interface                                                           */
/* ================================================================== */

const fmtTime = ts => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const fmtNum = n => Number(n).toLocaleString("en-US");
const LEVEL_ICON = { ok: "fa-circle-check", info: "fa-circle-info", warn: "fa-triangle-exclamation", bad: "fa-circle-xmark" };

function getRec(id) { return pp.recs.find(r => r.id === id); }

async function copyText(text) {
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch (e) { /* fall through */ }
    try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.cssText = "position:fixed;top:0;opacity:0";
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return ok;
    } catch (e) {
        return false;
    }
}

async function copyWithToast(text, label) {
    const ok = await copyText(text);
    toast(ok ? "success" : "error", ok ? `Copied ${label}` : "Couldn't copy. Your browser blocked clipboard access.");
}

function downloadJson(rec) {
    const payload = JSON.stringify({ captured: new Date(rec.time).toISOString(), endpoint: rec.url, type: rec.type, status: rec.status, request: rec.body }, null, 2);
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `prompt-peek-${rec.id}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function appendHighlighted(el, text, term) {
    if (!term) {
        el.textContent = text;
        return 0;
    }
    const lower = text.toLowerCase();
    const t = term.toLowerCase();
    let i = 0;
    let count = 0;
    let pos;
    while ((pos = lower.indexOf(t, i)) !== -1) {
        el.appendChild(document.createTextNode(text.slice(i, pos)));
        const mark = document.createElement("mark");
        mark.textContent = text.slice(pos, pos + t.length);
        el.appendChild(mark);
        i = pos + t.length;
        count++;
    }
    el.appendChild(document.createTextNode(text.slice(i)));
    return count;
}

function buildUI() {
    const html = `
    <div id="pp_overlay" class="pp-overlay">
        <div class="pp-panel" id="pp_panel">
            <div class="pp-head">
                <div class="pp-head-left">
                    <button type="button" class="pp-btn pp-icon pp-back" id="pp_back" title="Back"><i class="fa-solid fa-arrow-left"></i></button>
                    <h2>Prompt Peek</h2>
                    <span class="pp-state" id="pp_state"><i class="fa-solid fa-circle"></i> <span>Capturing</span></span>
                </div>
                <div class="pp-head-right">
                    <button type="button" class="pp-btn" id="pp_toggle"><i class="fa-solid fa-pause"></i><span>Pause</span></button>
                    <button type="button" class="pp-btn" id="pp_clear"><i class="fa-solid fa-trash"></i><span>Clear</span></button>
                    <button type="button" class="pp-btn pp-icon" id="pp_close" title="Close"><i class="fa-solid fa-xmark"></i></button>
                </div>
            </div>
            <div class="pp-body">
                <aside class="pp-list-col"><div class="pp-list" id="pp_list"></div></aside>
                <section class="pp-detail-col" id="pp_detail"></section>
            </div>
        </div>
    </div>`;
    $("body").append(html);

    // Keep taps inside from reaching SillyTavern's "click outside closes the panel" handlers
    $("#pp_overlay").on("click mousedown mouseup pointerdown pointerup", e => e.stopPropagation());
}

/* ---------- Request list ---------- */

function renderList() {
    const list = $("#pp_list").empty();
    if (!pp.recs.length) {
        list.append($("<div class='pp-empty'>").html(
            "Nothing captured yet.<br>Send a message to the AI, then come back here."
        ));
        return;
    }
    pp.recs.forEach(rec => {
        const bad = rec.checks.filter(c => c.level === "bad").length;
        const warn = rec.checks.filter(c => c.level === "warn").length;
        const item = $("<div class='pp-item'>").attr("data-id", rec.id).toggleClass("pp-on", rec.id === pp.sel);

        const top = $("<div class='pp-item-top'>").append(
            $("<span class='pp-item-title'>").text(`${rec.endpointLabel} · ${rec.type}`),
            $("<span class='pp-item-time'>").text(fmtTime(rec.time))
        );
        const meta = [];
        if (rec.model) meta.push(rec.model);
        if (rec.messages) meta.push(`${rec.messages.length} messages`);
        meta.push(`≈${fmtNum(rec.tokens)} tokens`);
        const sub = $("<div class='pp-item-sub'>").text(meta.join(" · "));

        const badges = $("<div class='pp-badges'>");
        if (rec.status) badges.append($("<span class='pp-badge'>").toggleClass("pp-b-bad", !rec.ok).toggleClass("pp-b-ok", !!rec.ok).text(rec.status));
        else if (rec.error === "aborted") badges.append("<span class='pp-badge'>cancelled</span>");
        else if (rec.error) badges.append("<span class='pp-badge pp-b-bad'>failed</span>");
        else badges.append("<span class='pp-badge'>waiting…</span>");
        if (bad) badges.append($("<span class='pp-badge pp-b-bad'>").text(`${bad} problem${bad === 1 ? "" : "s"}`));
        if (warn) badges.append($("<span class='pp-badge pp-b-warn'>").text(`${warn} warning${warn === 1 ? "" : "s"}`));
        if (!bad && !warn && rec.status && rec.ok) badges.append("<span class='pp-badge pp-b-ok'>looks fine</span>");

        item.append(top, sub, badges);
        list.append(item);
    });
}

/* ---------- Detail ---------- */

function renderDetail() {
    const box = $("#pp_detail").empty();
    const rec = getRec(pp.sel);
    if (!rec) {
        box.append($("<div class='pp-empty pp-empty-big'>").text("Select a request on the left to read it."));
        return;
    }

    const metaBits = [`${fmtTime(rec.time)}`, rec.source ? `${rec.source}` : "", rec.model, rec.stream ? "streaming" : "", `${fmtNum(rec.bytes)} bytes`].filter(Boolean);
    box.append(
        $("<div class='pp-detail-head'>").append(
            $("<div class='pp-detail-title'>").text(`${rec.endpointLabel} · ${rec.type}`),
            $("<div class='pp-detail-sub'>").text(metaBits.join(" · "))
        )
    );

    const chips = $("<div class='pp-chips'>");
    chips.append($("<span class='pp-chip'>").text(`≈${fmtNum(rec.tokens)} tokens`));
    chips.append($("<span class='pp-chip'>").text(`${fmtNum(rec.chars)} characters`));
    if (rec.messages) chips.append($("<span class='pp-chip'>").text(`${rec.messages.length} messages`));
    box.append(chips);

    const tabs = $("<div class='pp-tabs'>");
    [["checks", "Checks"], ["messages", rec.messages ? "Messages" : "Prompt"], ["settings", "Settings"], ["raw", "Raw"]].forEach(([key, label]) => {
        tabs.append($("<button type='button' class='pp-tab'>").attr("data-tab", key).toggleClass("pp-on", pp.tab === key).text(label));
    });
    box.append(tabs);
    box.append("<div class='pp-tab-body' id='pp_tab_body'></div>");
    renderTab(rec);
}

function renderTab(rec) {
    const body = $("#pp_tab_body").empty();
    if (pp.tab === "checks") renderChecks(body, rec);
    else if (pp.tab === "messages") renderMessages(body, rec);
    else if (pp.tab === "settings") renderSettings(body, rec);
    else renderRaw(body, rec);
}

function renderChecks(body, rec) {
    const list = $("<div class='pp-checks'>");
    rec.checks.forEach(c => {
        list.append(
            $("<div class='pp-check'>").addClass(`pp-l-${c.level}`).append(
                $("<i class='fa-solid'>").addClass(LEVEL_ICON[c.level]),
                $("<span>").text(c.text)
            )
        );
    });
    body.append(list);
    if (rec.errorText) {
        body.append($("<div class='pp-label'>").text("Server reply"), $("<pre class='pp-pre'>").text(rec.errorText));
    }
    if (!splitWatch(settings().watch).length) {
        body.append($("<div class='pp-hint'>").text("Tip: add words to the Watch list in Extensions → Prompt Peek, and each request will tell you whether they were sent."));
    }
}

function renderMessages(body, rec) {
    const bar = $("<div class='pp-toolbar'>");
    const search = $("<input type='text' class='pp-input' placeholder='Search this request' autocomplete='off'>").val(pp.search);
    bar.append(
        $("<div class='pp-searchbox'>").append("<i class='fa-solid fa-magnifying-glass'></i>", search),
        $("<button type='button' class='pp-btn pp-sm' id='pp_copy_all'><i class='fa-solid fa-copy'></i><span>Copy all</span></button>")
    );
    const cards = $("<div class='pp-cards' id='pp_cards'></div>");
    const count = $("<div class='pp-hint' id='pp_search_count'></div>");
    body.append(bar, count, cards);

    search.on("input", function () {
        pp.search = String($(this).val() || "");
        fillCards(rec);
    });
    fillCards(rec);
}

function fillCards(rec) {
    const cards = $("#pp_cards").empty();
    const term = pp.search.trim();
    const items = rec.messages
        ? rec.messages.map((m, i) => ({ idx: i + 1, role: m.role, name: m.name, text: m.text }))
        : [{ idx: 1, role: "prompt", name: "", text: rec.prompt || "" }];

    let shown = 0;
    let hits = 0;
    items.forEach(m => {
        if (term && !m.text.toLowerCase().includes(term.toLowerCase())) return;
        shown++;
        const card = $("<div class='pp-msg'>");
        const roleClass = ["system", "user", "assistant"].includes(m.role) ? m.role : "other";
        const head = $("<div class='pp-msg-head'>").append(
            $("<span class='pp-idx'>").text(`#${m.idx}`),
            $("<span class='pp-role'>").addClass(`pp-role-${roleClass}`).text(m.role),
            m.name ? $("<span class='pp-msg-name'>").text(m.name) : "",
            $("<span class='pp-msg-size'>").text(`${fmtNum(m.text.length)} chars · ≈${fmtNum(Math.round(m.text.length / 3.8))} tok`),
            $("<button type='button' class='pp-btn pp-sm pp-icon pp-copy-one' title='Copy this message'><i class='fa-solid fa-copy'></i></button>").data("text", m.text)
        );
        const pre = $("<pre class='pp-msg-text'>");
        hits += appendHighlighted(pre[0], m.text || "(empty)", term);
        const long = m.text.length > 700 || m.text.split("\n").length > 10;
        if (long && !term) card.addClass("pp-clamped");
        card.append(head, pre);
        if (long && !term) card.append("<button type='button' class='pp-more'>Show more</button>");
        cards.append(card);
    });

    if (!shown) cards.append($("<div class='pp-empty'>").text(term ? "No message contains that text." : "Nothing to show."));
    $("#pp_search_count").text(term ? `${hits} match${hits === 1 ? "" : "es"} in ${shown} message${shown === 1 ? "" : "s"}` : "");
}

function renderSettings(body, rec) {
    const keys = Object.keys(rec.params);
    if (!keys.length) {
        body.append($("<div class='pp-empty'>").text("No extra settings were sent."));
        return;
    }
    const table = $("<div class='pp-kv'>");
    keys.forEach(k => {
        const v = rec.params[k];
        const text = v !== null && typeof v === "object" ? JSON.stringify(v) : String(v);
        table.append(
            $("<div class='pp-kv-row'>").append(
                $("<div class='pp-kv-key'>").text(k),
                $("<div class='pp-kv-val'>").text(text.length > 500 ? `${text.slice(0, 500)}…` : text).attr("title", text.slice(0, 1000))
            )
        );
    });
    body.append($("<div class='pp-hint'>").text("Passwords and API keys are hidden."), table);
}

function renderRaw(body, rec) {
    const json = JSON.stringify(rec.body, null, 2);
    const bar = $("<div class='pp-toolbar'>").append(
        $("<button type='button' class='pp-btn pp-sm' id='pp_copy_raw'><i class='fa-solid fa-copy'></i><span>Copy JSON</span></button>"),
        $("<button type='button' class='pp-btn pp-sm' id='pp_download'><i class='fa-solid fa-download'></i><span>Download</span></button>")
    );
    const limit = 250000;
    body.append(bar);
    if (json.length > limit) body.append($("<div class='pp-hint'>").text(`Showing the first ${fmtNum(limit)} of ${fmtNum(json.length)} characters. Copy or Download has everything.`));
    body.append($("<pre class='pp-pre'>").text(json.length > limit ? json.slice(0, limit) : json));
}

function renderState() {
    const on = settings().enabled;
    $("#pp_state").toggleClass("pp-paused", !on).find("span").text(on ? "Capturing" : "Paused");
    $("#pp_toggle").find("i").attr("class", `fa-solid ${on ? "fa-pause" : "fa-play"}`).end().find("span").text(on ? "Pause" : "Resume");
    $("#pp_enabled").prop("checked", on);
    $(".pp-menu-count").text(pp.recs.length ? ` (${pp.recs.length})` : "");
}

function renderAll() {
    renderState();
    renderList();
    renderDetail();
}

function scheduleRender() {
    renderMenuCount();
    if (!$("#pp_overlay").hasClass("pp-open") || pp.renderQueued) return;
    pp.renderQueued = true;
    requestAnimationFrame(() => {
        pp.renderQueued = false;
        const scroll = $("#pp_list").scrollTop();
        const tabScroll = $("#pp_tab_body").scrollTop();
        renderList();
        // don't rebuild the open request while someone is reading or searching it
        const rec = getRec(pp.sel);
        if (rec && pp.tab === "checks") renderTab(rec);
        $("#pp_list").scrollTop(scroll);
        $("#pp_tab_body").scrollTop(tabScroll);
    });
}

function renderMenuCount() {
    $(".pp-menu-count").text(pp.recs.length ? ` (${pp.recs.length})` : "");
}

function openPeek() {
    if (pp.sel === null && pp.recs.length) pp.sel = pp.recs[0].id;
    $("#pp_overlay").addClass("pp-open");
    $("#pp_panel").removeClass("pp-detail-open");
    renderAll();
}

function closePeek() {
    $("#pp_overlay").removeClass("pp-open");
}

function bindUI() {
    $("#pp_close").on("click", closePeek);
    $("#pp_back").on("click", () => $("#pp_panel").removeClass("pp-detail-open"));
    $("#pp_clear").on("click", () => {
        pp.recs = [];
        pp.sel = null;
        renderAll();
        renderMenuCount();
        $("#pp_panel").removeClass("pp-detail-open");
    });
    $("#pp_toggle").on("click", () => {
        settings().enabled = !settings().enabled;
        save();
        renderState();
        toast("info", settings().enabled ? "Capturing again" : "Paused. New requests won't be recorded.");
    });

    $("#pp_list").on("click", ".pp-item", function () {
        pp.sel = Number($(this).attr("data-id"));
        pp.search = "";
        pp.tab = "checks";
        renderList();
        renderDetail();
        $("#pp_panel").addClass("pp-detail-open");
    });

    $("#pp_detail").on("click", ".pp-tab", function () {
        pp.tab = String($(this).attr("data-tab"));
        $(".pp-tab").removeClass("pp-on");
        $(this).addClass("pp-on");
        const rec = getRec(pp.sel);
        if (rec) renderTab(rec);
    });
    $("#pp_detail").on("click", "#pp_copy_all", () => {
        const rec = getRec(pp.sel);
        if (rec) copyWithToast(formatMessagesForCopy(rec), "all messages");
    });
    $("#pp_detail").on("click", ".pp-copy-one", function () {
        copyWithToast(String($(this).data("text") || ""), "message");
    });
    $("#pp_detail").on("click", "#pp_copy_raw", () => {
        const rec = getRec(pp.sel);
        if (rec) copyWithToast(JSON.stringify(rec.body, null, 2), "JSON");
    });
    $("#pp_detail").on("click", "#pp_download", () => {
        const rec = getRec(pp.sel);
        if (rec) downloadJson(rec);
    });
    $("#pp_detail").on("click", ".pp-more", function () {
        const card = $(this).closest(".pp-msg");
        const open = card.toggleClass("pp-clamped").hasClass("pp-clamped");
        $(this).text(open ? "Show more" : "Show less");
    });

    $(document).on("keydown", e => {
        if (e.key !== "Escape" || !$("#pp_overlay").hasClass("pp-open")) return;
        if ($("#pp_panel").hasClass("pp-detail-open")) $("#pp_panel").removeClass("pp-detail-open");
        else closePeek();
    });
}

/* ---------- Entry points: ☰ menu item + settings drawer ---------- */

function addMenuItem() {
    if ($("#option_prompt_peek").length) return;
    const item = $(
        `<a id="option_prompt_peek">
            <i class="fa-lg fa-solid fa-magnifying-glass-chart"></i>
            <span>Prompt Peek<span class="pp-menu-count"></span></span>
        </a>`
    );
    const anchor = $("#option_impersonate");
    if (anchor.length) anchor.after(item);
    else $("#options .options-content, #options").first().append(item);

    item.on("click", () => {
        openPeek();
        setTimeout(() => { if ($("#options").is(":visible")) $("#options_button").trigger("click"); }, 350);
    });
}

const SETTINGS_HTML = `
<div class="prompt-peek-settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>Prompt Peek</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div>
                <input id="pp_enabled" type="checkbox" />
                <label for="pp_enabled"><b>Capture what's sent to the AI</b></label>
                <p><small>Open it from the ☰ menu → Prompt Peek. Requests are kept in memory only and are gone when you refresh the page. Passwords and API keys are hidden.</small></p>
            </div>
            <div>
                <label for="pp_max"><b>Keep the last</b></label>
                <input id="pp_max" type="number" min="1" max="50" class="text_pole" style="width:80px;display:inline-block" />
                <span>requests</span>
            </div>
            <div style="margin-top:10px">
                <label for="pp_watch"><b>Watch list</b></label>
                <input id="pp_watch" type="text" class="text_pole" placeholder="words that must be in the prompt, comma separated" />
                <p><small>Every request is checked for these words, for example a character name or a lorebook keyword.</small></p>
            </div>
            <div id="pp_open_btn" class="menu_button">Open Prompt Peek</div>
        </div>
    </div>
</div>`;

function bindSettings() {
    $("#extensions_settings2").append(SETTINGS_HTML);
    const s = settings();
    $("#pp_enabled").prop("checked", s.enabled).on("input", function () {
        settings().enabled = Boolean($(this).prop("checked"));
        save();
        renderState();
    });
    $("#pp_max").val(s.max).on("change", function () {
        settings().max = Number($(this).val());
        $(this).val(settings().max);
        while (pp.recs.length > settings().max) pp.recs.pop();
        save();
        scheduleRender();
    });
    $("#pp_watch").val(s.watch).on("input", function () {
        settings().watch = String($(this).val() || "");
        save();
    });
    $("#pp_open_btn").on("click", openPeek);
}

jQuery(async () => {
    try {
        settings();
        buildUI();
        bindUI();
        addMenuItem();
        try { bindSettings(); } catch (e) { console.warn(`[${extensionName}] settings panel failed:`, e); }

        // Label each request with what triggered it (normal, regenerate, swipe, quiet, ...)
        try {
            ST.eventSource.on(ST.event_types.GENERATION_STARTED, (type, params, dryRun) => {
                if (!dryRun) pp.lastType = type || "normal";
            });
        } catch (e) { /* labels are optional */ }

        renderMenuCount();
        console.log(`[${extensionName}] ✅ Loaded`);
    } catch (error) {
        console.error(`[${extensionName}] ❌ Failed to load:`, error);
    }
});
