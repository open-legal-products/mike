// njs handler for /auth/v1/verify on the public gateway listener
// (supabase/gateway.conf). Failed attempts to verify a mailed code back off:
// a few failures cost nothing, then every further failure doubles the wait
// before the next attempt, up to a cap. An attempt made during the wait is
// answered here with 429 and never reaches Auth, so it cannot test a code.
// Nobody is locked out for good: the wait always ends, a correct code clears
// it, and the record expires after a quiet period.
//
// State lives in an nginx shared dictionary (one for all worker processes).
// It is lost when the gateway container restarts.
//
// Keys:
//   client   the address nginx sees (after real_ip, if configured), an IPv6
//            address reduced to its /64. Every attempt has one.
//   target   a digest of the address a typed code is for. Only a POST that
//            names an email or phone has one. A mailed link (GET) carries a
//            hash, not an address, so it is never held back by guesses made
//            against its owner's address from elsewhere.
//
// Written for njs: no destructuring, spread, classes or optional chaining.
import crypto from "crypto";

const DEFAULTS = { free: 5, base: 30, cap: 300, quiet: 3600 };

// Longest time one attempt may hold the "one attempt at a time" marker if
// its request never settles. Longer than the upstream timeouts below it.
const IN_FLIGHT_MS = 20000;

// Every field Auth's POST /verify reads. The body is rebuilt from these, by
// exact name, so Auth cannot read an address out of a key this code did not
// see (Go matches JSON keys without regard to case).
const BODY_FIELDS = ["type", "token", "token_hash", "email", "phone", "redirect_to"];

const SKIPPED_REPLY_HEADERS = {
    "content-length": true,
    "transfer-encoding": true,
    connection: true,
    date: true,
    server: true,
    location: true,
    "access-control-allow-origin": true,
    "access-control-allow-credentials": true,
};

function setting(r, name, fallback) {
    const value = Number(r.variables["mike_verify_" + name]);
    return value > 0 ? value : fallback;
}

function settings(r) {
    const free = Math.floor(setting(r, "free_failures", DEFAULTS.free));
    const base = setting(r, "base_wait_seconds", DEFAULTS.base) * 1000;
    const cap = Math.max(base, setting(r, "max_wait_seconds", DEFAULTS.cap) * 1000);
    // A record that expired during its own wait would never back off further.
    const quiet = Math.max(cap * 2, setting(r, "quiet_seconds", DEFAULTS.quiet) * 1000);
    return { free: free, base: base, cap: cap, quiet: quiet };
}

/** Wait after the n-th failure in a row; 0 while failures are still free. */
function waitAfter(n, cfg) {
    if (n < cfg.free) return 0;
    const doublings = Math.min(n - cfg.free, 30);
    return Math.min(cfg.cap, cfg.base * Math.pow(2, doublings));
}

function clientKey(address) {
    const text = String(address || "unknown");
    if (text.indexOf(":") === -1 || text.indexOf(".") !== -1) return "c:" + text;
    // IPv6: one subscriber usually holds a whole /64.
    const halves = text.split("::");
    const head = halves[0] ? halves[0].split(":") : [];
    const tail = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
    const groups = head.slice();
    if (halves.length > 1) {
        for (let i = head.length + tail.length; i < 8; i += 1) groups.push("0");
    }
    for (let i = 0; i < tail.length; i += 1) groups.push(tail[i]);
    const prefix = [];
    for (let i = 0; i < 4; i += 1) prefix.push(parseInt(groups[i] || "0", 16).toString(16));
    return "c:" + prefix.join(":") + "::/64";
}

function targetKey(kind, value) {
    return "t:" + crypto.createHash("sha256").update(kind + ":" + value).digest("hex");
}

/**
 * The body to send to Auth and the target it names. `null` when the body is
 * not a JSON object: such a request is refused here rather than passed on in
 * a form this code could not read.
 */
function readBody(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        return null;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const body = {};
    for (let i = 0; i < BODY_FIELDS.length; i += 1) {
        const field = BODY_FIELDS[i];
        if (Object.prototype.hasOwnProperty.call(parsed, field)) body[field] = parsed[field];
    }
    const keys = [];
    // Auth lowercases the address before looking it up; send it that way so
    // the key and the lookup are the same string.
    if (typeof body.email === "string" && body.email !== "") {
        body.email = body.email.toLowerCase();
        keys.push(targetKey("email", body.email));
    }
    if (typeof body.phone === "string" && body.phone !== "") {
        keys.push(targetKey("phone", body.phone));
    }
    return { text: JSON.stringify(body), keys: keys };
}

/**
 * Decide whether an attempt may go to Auth, and charge it as a failure in
 * advance (a correct code refunds it). Charging first keeps a burst of
 * parallel requests from all passing on the same count: the counter is
 * atomic across workers, and past the free failures only one attempt per key
 * is in flight at a time.
 */
function admit(dict, keys, cfg, now) {
    let wait = 0;
    for (let i = 0; i < keys.length; i += 1) {
        const until = dict.get("u|" + keys[i]);
        if (until !== undefined && until > now) wait = Math.max(wait, until - now);
    }
    if (wait > 0) return { refused: true, retryAfter: Math.ceil(wait / 1000) };

    const taken = [];
    for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        // An expired count can linger until nginx evicts it, and incr would
        // carry on from it; get does see the expiry.
        if (dict.get("n|" + key) === undefined) dict.delete("n|" + key);
        // incr also restarts the entry's expiry, so the quiet period runs
        // from the latest attempt.
        const n = dict.incr("n|" + key, 1, 0, cfg.quiet);
        const entry = { key: key, n: n, locked: false, waited: false };
        taken.push(entry);
        if (n > cfg.free) {
            if (!dict.add("l|" + key, 1, IN_FLIGHT_MS)) {
                settle(dict, taken, "neutral", cfg);
                return { refused: true, retryAfter: 1 };
            }
            entry.locked = true;
        }
        const delay = waitAfter(n, cfg);
        if (delay > 0) {
            dict.set("u|" + key, now + delay, cfg.quiet);
            entry.waited = true;
        }
    }
    return { refused: false, taken: taken };
}

/**
 * Record how an admitted attempt ended. `success` clears the key, `failure`
 * keeps the charge, `neutral` (Auth did not test a code: its own limiter or
 * an error answered) gives the charge back.
 */
function settle(dict, taken, outcome, cfg) {
    for (let i = 0; i < taken.length; i += 1) {
        const entry = taken[i];
        if (outcome === "success") {
            dict.delete("n|" + entry.key);
            dict.delete("u|" + entry.key);
        } else if (outcome === "neutral") {
            if (dict.incr("n|" + entry.key, -1, 0, cfg.quiet) <= 0) dict.delete("n|" + entry.key);
            if (entry.waited) dict.delete("u|" + entry.key);
        }
        if (entry.locked) dict.delete("l|" + entry.key);
    }
}

function header(headers, name) {
    if (!headers) return "";
    const value = headers[name];
    if (value === undefined || value === null) return "";
    return String(Array.isArray(value) ? value[0] : value);
}

/** What Auth's answer says about the code that was sent. */
function classify(status, location) {
    if (status === 429 || status >= 500) return "neutral";
    if (status >= 300 && status < 400) {
        // A link Auth refuses is still a redirect; the reason rides in the
        // query string and fragment.
        if (!/[?&#]error(_code)?=/.test(location)) return "success";
        if (/[?&#]error=(server_error|temporarily_unavailable)(&|$)/.test(location)) return "neutral";
        return "failure";
    }
    if (status >= 200 && status < 300) return "success";
    return "failure";
}

function refuse(r, seconds) {
    r.headersOut["Retry-After"] = String(seconds);
    r.headersOut["Cache-Control"] = "no-store";
    if (r.method === "GET") {
        r.headersOut["Content-Type"] = "text/plain; charset=utf-8";
        r.return(429, "Too many attempts with a link or code that was not accepted. "
            + "Try again in " + seconds + " seconds, or request a new message.\n");
        return;
    }
    r.headersOut["Content-Type"] = "application/json";
    r.return(429, JSON.stringify({
        code: 429,
        error_code: "over_request_rate_limit",
        msg: "Too many failed verification attempts. Try again in " + seconds + " seconds.",
    }));
}

function relay(r, reply) {
    const headers = reply.headersOut || {};
    for (const name in headers) {
        if (!SKIPPED_REPLY_HEADERS[name.toLowerCase()]) r.headersOut[name] = headers[name];
    }
    const location = header(headers, "Location");
    if (reply.status >= 300 && reply.status < 400 && location) {
        r.return(reply.status, location);
        return;
    }
    r.return(reply.status, reply.responseBuffer || reply.responseText || "");
}

async function verify(r) {
    if (r.method !== "GET" && r.method !== "POST") {
        r.headersOut.Allow = "GET, POST, OPTIONS";
        r.return(405, "");
        return;
    }

    const keys = [clientKey(r.remoteAddress)];
    const upstream = { method: r.method, args: r.variables.args || "" };
    if (r.method === "POST") {
        const body = readBody(r.requestText || "");
        if (body === null) {
            r.headersOut["Content-Type"] = "application/json";
            r.return(400, JSON.stringify({
                code: 400,
                error_code: "bad_json",
                msg: "Could not read verification params",
            }));
            return;
        }
        upstream.body = body.text;
        for (let i = 0; i < body.keys.length; i += 1) keys.push(body.keys[i]);
    }

    const cfg = settings(r);
    const dict = ngx.shared.mike_verify;
    let admission = null;
    try {
        admission = admit(dict, keys, cfg, Date.now());
    } catch (error) {
        // The flat per-client limits in gateway.conf still apply.
        r.error("verify backoff: state unavailable, attempt passed without it");
    }
    if (admission && admission.refused) {
        r.warn("verify backoff: attempt refused, retry after " + admission.retryAfter + "s");
        refuse(r, admission.retryAfter);
        return;
    }

    let reply;
    try {
        reply = await r.subrequest("/_mike_auth_verify", upstream);
    } catch (error) {
        if (admission) settle(dict, admission.taken, "neutral", cfg);
        r.return(502, "");
        return;
    }
    if (admission) {
        try {
            const outcome = classify(reply.status, header(reply.headersOut, "Location"));
            settle(dict, admission.taken, outcome, cfg);
        } catch (error) {
            r.error("verify backoff: state unavailable, outcome not recorded");
        }
    }
    relay(r, reply);
}

export default { verify, admit, settle, classify, clientKey, readBody, waitAfter, settings };
