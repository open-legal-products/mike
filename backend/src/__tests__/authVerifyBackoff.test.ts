// The gateway's backoff on failed mailed-code attempts
// (supabase/verify_backoff.js, run by nginx's njs). The handler is plain
// JavaScript over two host objects, the request and a shared dictionary, so
// it runs here against stand-ins with the same contract.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type Reply = { status: number; headersOut: Record<string, string>; responseText?: string };
type Upstream = { method: string; args: string; body?: string };
type Sent = { status: number; body: string; headers: Record<string, string> };
type Request = {
  method: string;
  remoteAddress: string;
  requestText?: string;
  variables: Record<string, string | undefined>;
  headersOut: Record<string, string>;
  subrequest: (uri: string, options: Upstream) => Promise<Reply>;
  return: (status: number, body: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};
type Handler = {
  verify: (r: Request) => Promise<void>;
  classify: (status: number, location: string) => "success" | "failure" | "neutral";
  clientKey: (address: string) => string;
  readBody: (text: string) => { text: string; keys: string[] } | null;
};

/** njs `ngx.shared.<zone>` for a `type=number` zone with per-entry expiry. */
class SharedDict {
  private entries = new Map<string, { value: number; expires: number }>();
  private live(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expires <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
  get(key: string) {
    return this.live(key)?.value;
  }
  set(key: string, value: number, timeout: number) {
    this.entries.set(key, { value, expires: Date.now() + timeout });
  }
  add(key: string, value: number, timeout: number) {
    if (this.live(key)) return false;
    this.set(key, value, timeout);
    return true;
  }
  incr(key: string, delta: number, init: number, timeout: number) {
    // As njs 1.0.2 does it: an entry past its expiry that nginx has not yet
    // evicted is counted on from, not started again.
    const value = (this.entries.get(key)?.value ?? init) + delta;
    this.set(key, value, timeout);
    return value;
  }
  delete(key: string) {
    return this.entries.delete(key);
  }
  size() {
    return [...this.entries.keys()].filter((key) => this.live(key)).length;
  }
}

const WRONG_LINK: Reply = {
  status: 303,
  headersOut: {
    Location:
      "http://localhost:3000/auth/callback#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired",
  },
};
const RIGHT_LINK: Reply = {
  status: 303,
  headersOut: { Location: "http://localhost:3000/auth/callback?code=4f0c" },
};
const WRONG_CODE: Reply = {
  status: 403,
  headersOut: { "Content-Type": "application/json" },
  responseText: '{"code":403,"error_code":"otp_expired"}',
};
const RIGHT_CODE: Reply = {
  status: 200,
  headersOut: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  responseText: '{"access_token":"t"}',
};

let handler: Handler;
let dict: SharedDict;
/** Every attempt that reached Auth, in order. */
let reached: Upstream[];
let auth: (options: Upstream) => Reply | Promise<Reply>;

beforeAll(async () => {
  // A computed specifier: the file is nginx's, not part of the backend build.
  const file = path.resolve(__dirname, "../../../supabase/verify_backoff.js");
  handler = (await import(/* @vite-ignore */ pathToFileURL(file).href)).default as Handler;
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
  dict = new SharedDict();
  reached = [];
  auth = () => WRONG_LINK;
  vi.stubGlobal("ngx", { shared: { mike_verify: dict } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function attempt(input: {
  ip?: string;
  method?: string;
  args?: string;
  body?: unknown;
  variables?: Record<string, string>;
}): Promise<Sent> {
  let sent: Sent | undefined;
  const r: Request = {
    method: input.method ?? (input.body === undefined ? "GET" : "POST"),
    remoteAddress: input.ip ?? "203.0.113.7",
    requestText: input.body === undefined
      ? undefined
      : typeof input.body === "string" ? input.body : JSON.stringify(input.body),
    variables: { args: input.args ?? "token=aa&type=signup", ...input.variables },
    headersOut: {},
    subrequest: async (uri, options) => {
      expect(uri).toBe("/_mike_auth_verify");
      reached.push(options);
      return auth(options);
    },
    return: (status, body) => {
      sent = { status, body: String(body), headers: { ...r.headersOut } };
    },
    warn: () => {},
    error: () => {},
  };
  await handler.verify(r);
  if (!sent) throw new Error("the handler sent no response");
  return sent;
}

const seconds = (n: number) => vi.advanceTimersByTime(n * 1000);

describe("failed attempts from one client", () => {
  it("lets the first five through at once, then refuses without asking Auth", async () => {
    for (let i = 0; i < 5; i += 1) expect((await attempt({})).status).toBe(303);
    expect(reached).toHaveLength(5);

    const refused = await attempt({});
    expect(refused.status).toBe(429);
    expect(refused.headers["Retry-After"]).toBe("30");
    expect(refused.headers["Cache-Control"]).toBe("no-store");
    expect(reached).toHaveLength(5);
  });

  it("doubles the wait after each further failure, up to five minutes", async () => {
    for (let i = 0; i < 5; i += 1) await attempt({});
    const waits: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const refused = await attempt({});
      expect(refused.status).toBe(429);
      const wait = Number(refused.headers["Retry-After"]);
      waits.push(wait);
      // One second short of the wait is still refused, and is not a guess.
      seconds(wait - 1);
      const before = reached.length;
      expect((await attempt({})).headers["Retry-After"]).toBe("1");
      expect(reached).toHaveLength(before);
      seconds(1);
      expect((await attempt({})).status).toBe(303);
    }
    // The cap stays below the 10 minutes a mailed link lives, so a valid
    // link cannot expire while its owner waits out the longest wait.
    expect(waits).toEqual([30, 60, 120, 240, 300, 300, 300, 300]);
  });

  it("refusals do not lengthen the wait", async () => {
    for (let i = 0; i < 5; i += 1) await attempt({});
    for (let i = 0; i < 50; i += 1) expect((await attempt({})).status).toBe(429);
    seconds(30);
    expect((await attempt({})).status).toBe(303);
    expect((await attempt({})).headers["Retry-After"]).toBe("60");
  });

  it("refuses a correct code during the wait and accepts it afterwards", async () => {
    for (let i = 0; i < 5; i += 1) await attempt({});
    auth = () => RIGHT_LINK;
    expect((await attempt({})).status).toBe(429);
    expect(reached).toHaveLength(5);
    seconds(30);
    const accepted = await attempt({});
    expect(accepted.status).toBe(303);
    expect(accepted.body).toBe(RIGHT_LINK.headersOut.Location);
  });

  it("forgets the failures after a correct code", async () => {
    for (let i = 0; i < 7; i += 1) {
      await attempt({});
      seconds(300);
    }
    auth = () => RIGHT_LINK;
    await attempt({});
    expect(dict.size()).toBe(0);

    auth = () => WRONG_LINK;
    for (let i = 0; i < 5; i += 1) expect((await attempt({})).status).toBe(303);
    expect((await attempt({})).headers["Retry-After"]).toBe("30");
  });

  it("never delays a client whose attempts succeed", async () => {
    auth = () => RIGHT_LINK;
    for (let i = 0; i < 40; i += 1) expect((await attempt({})).status).toBe(303);
    expect(dict.size()).toBe(0);
  });

  it("forgets the failures after an hour without one", async () => {
    for (let i = 0; i < 10; i += 1) {
      await attempt({});
      seconds(300);
    }
    // One second short of the hour the record still stands.
    seconds(3600 - 300 - 1);
    await attempt({});
    expect((await attempt({})).headers["Retry-After"]).toBe("300");

    seconds(3600);
    expect(dict.size()).toBe(0);
    for (let i = 0; i < 5; i += 1) expect((await attempt({})).status).toBe(303);
    expect((await attempt({})).headers["Retry-After"]).toBe("30");
  });

  it("counts clients separately, and an IPv6 /64 as one client", async () => {
    for (let i = 0; i < 5; i += 1) await attempt({ ip: "198.51.100.1" });
    expect((await attempt({ ip: "198.51.100.1" })).status).toBe(429);
    expect((await attempt({ ip: "198.51.100.2" })).status).toBe(303);

    for (let i = 0; i < 5; i += 1) await attempt({ ip: `2001:db8:1:2::${i + 1}` });
    expect((await attempt({ ip: "2001:db8:1:2:ffff:ffff:ffff:ffff" })).status).toBe(429);
    expect((await attempt({ ip: "2001:db8:1:3::1" })).status).toBe(303);

    expect(handler.clientKey("2001:db8:1:2::1")).toBe(handler.clientKey("2001:0db8:0001:0002:aaaa::"));
    expect(handler.clientKey("::1")).toBe("c:0:0:0:0::/64");
    expect(handler.clientKey("::ffff:192.0.2.1")).not.toBe(handler.clientKey("::ffff:192.0.2.2"));
  });

  it("holds a burst that arrives together to the free failures", async () => {
    const pending: Array<(reply: Reply) => void> = [];
    auth = () => new Promise<Reply>((resolve) => pending.push(resolve));
    const burst = Array.from({ length: 40 }, () => attempt({}));
    await vi.advanceTimersByTimeAsync(0);
    expect(reached).toHaveLength(5);
    pending.forEach((resolve) => resolve(WRONG_LINK));
    const statuses = (await Promise.all(burst)).map((sent) => sent.status);
    expect(statuses.filter((status) => status === 303)).toHaveLength(5);
    expect(statuses.filter((status) => status === 429)).toHaveLength(35);
  });

  it("lets one attempt at a time through once the wait is over", async () => {
    for (let i = 0; i < 5; i += 1) await attempt({});
    seconds(30);
    const pending: Array<(reply: Reply) => void> = [];
    auth = () => new Promise<Reply>((resolve) => pending.push(resolve));
    const burst = Array.from({ length: 10 }, () => attempt({}));
    await vi.advanceTimersByTimeAsync(0);
    expect(reached).toHaveLength(6);
    pending.forEach((resolve) => resolve(WRONG_LINK));
    await Promise.all(burst);
    expect((await attempt({})).headers["Retry-After"]).toBe("60");
  });
});

describe("what counts as a failure", () => {
  it("reads Auth's answers", () => {
    expect(handler.classify(303, WRONG_LINK.headersOut.Location)).toBe("failure");
    expect(handler.classify(303, "http://app/auth/callback?error=access_denied&error_code=otp_expired")).toBe("failure");
    expect(handler.classify(303, RIGHT_LINK.headersOut.Location)).toBe("success");
    expect(handler.classify(303, "http://app/auth/callback#access_token=a&type=recovery")).toBe("success");
    expect(handler.classify(303, "http://app/auth/callback#message=Confirmation+link+accepted")).toBe("success");
    expect(handler.classify(303, "http://app/cb#error=server_error&error_code=unexpected_failure")).toBe("neutral");
    expect(handler.classify(200, "")).toBe("success");
    expect(handler.classify(403, "")).toBe("failure");
    expect(handler.classify(400, "")).toBe("failure");
    expect(handler.classify(429, "")).toBe("neutral");
    expect(handler.classify(502, "")).toBe("neutral");
  });

  it("does not charge an attempt Auth's own limiter or an outage answered", async () => {
    auth = () => ({ status: 429, headersOut: {} });
    for (let i = 0; i < 20; i += 1) expect((await attempt({})).status).toBe(429);
    auth = () => ({ status: 503, headersOut: {} });
    for (let i = 0; i < 20; i += 1) expect((await attempt({})).status).toBe(503);
    expect(reached).toHaveLength(40);
    expect(dict.size()).toBe(0);

    auth = () => WRONG_LINK;
    for (let i = 0; i < 5; i += 1) expect((await attempt({})).status).toBe(303);
  });

  it("gives the charge back when Auth cannot be reached", async () => {
    for (let i = 0; i < 5; i += 1) await attempt({});
    seconds(30);
    auth = () => Promise.reject(new Error("upstream"));
    expect((await attempt({})).status).toBe(502);
    auth = () => WRONG_LINK;
    expect((await attempt({})).status).toBe(303);
    expect((await attempt({})).headers["Retry-After"]).toBe("60");
  });
});

describe("a typed code names its address", () => {
  const typed = (email: string, token = "0000000000") => ({ type: "recovery", email, token });

  beforeEach(() => {
    auth = (options) => (JSON.parse(options.body!).token === "1234567890" ? RIGHT_CODE : WRONG_CODE);
  });

  it("backs off per address across clients, without holding back the mailed link", async () => {
    for (let i = 0; i < 5; i += 1) {
      expect((await attempt({ ip: `198.51.100.${i}`, body: typed("ada@example.com") })).status).toBe(403);
    }
    const refused = await attempt({ ip: "198.51.100.50", body: typed("Ada@Example.com") });
    expect(refused.status).toBe(429);
    expect(refused.headers["Retry-After"]).toBe("30");
    expect(JSON.parse(refused.body).error_code).toBe("over_request_rate_limit");
    expect(reached).toHaveLength(5);

    // Another address, and the owner opening the link, are not affected.
    expect((await attempt({ ip: "198.51.100.51", body: typed("grace@example.com") })).status).toBe(403);
    auth = () => RIGHT_LINK;
    expect((await attempt({ ip: "198.51.100.52" })).status).toBe(303);
  });

  it("accepts the right code once the wait is over and forgets the address's failures", async () => {
    for (let i = 0; i < 5; i += 1) await attempt({ ip: `198.51.100.${i}`, body: typed("ada@example.com") });
    seconds(30);
    const accepted = await attempt({ ip: "198.51.100.60", body: typed("ada@example.com", "1234567890") });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toBe(RIGHT_CODE.responseText);
    expect(accepted.headers["Content-Type"]).toBe("application/json");
    // nginx writes the CORS header itself; Auth's copy is dropped.
    expect(accepted.headers["Access-Control-Allow-Origin"]).toBeUndefined();

    for (let i = 0; i < 5; i += 1) {
      expect((await attempt({ ip: `198.51.100.${70 + i}`, body: typed("ada@example.com") })).status).toBe(403);
    }
  });

  it("sends Auth only the fields it read, under the names it read them by", async () => {
    await attempt({ body: '{"type":"recovery","Email":"ada@example.com","EMAIL":"x@example.com","token":"1","extra":1}' });
    expect(JSON.parse(reached[0].body!)).toEqual({ type: "recovery", token: "1" });

    await attempt({ ip: "198.51.100.9", body: typed("Ada@Example.com") });
    expect(JSON.parse(reached[1].body!).email).toBe("ada@example.com");
    expect(handler.readBody('{"email":"A@b.c"}')!.keys).toEqual(handler.readBody('{"email":"a@B.C"}')!.keys);
    expect(handler.readBody('{"email":"a@b.c"}')!.keys[0]).not.toContain("a@b.c");
    expect(handler.readBody('{"token_hash":"aa","type":"signup"}')!.keys).toEqual([]);
  });

  it("refuses a body it cannot read without passing it on", async () => {
    for (const body of ["email=ada@example.com", "[1]", "null", '"text"', ""]) {
      expect((await attempt({ method: "POST", body })).status).toBe(400);
    }
    expect(reached).toHaveLength(0);
  });

  it("answers only GET and POST", async () => {
    const sent = await attempt({ method: "PUT" });
    expect(sent.status).toBe(405);
    expect(reached).toHaveLength(0);
  });
});

describe("settings from gateway.conf", () => {
  it("uses the numbers the gateway sets", async () => {
    const variables = {
      mike_verify_free_failures: "2",
      mike_verify_base_wait_seconds: "5",
      mike_verify_max_wait_seconds: "20",
      mike_verify_quiet_seconds: "120",
    };
    const waits: number[] = [];
    await attempt({ variables });
    await attempt({ variables });
    for (let i = 0; i < 4; i += 1) {
      const wait = Number((await attempt({ variables })).headers["Retry-After"]);
      waits.push(wait);
      seconds(wait);
      await attempt({ variables });
    }
    expect(waits).toEqual([5, 10, 20, 20]);
  });

  it("keeps the record at least as long as two of the longest waits", async () => {
    const variables = { mike_verify_quiet_seconds: "10" };
    for (let i = 0; i < 10; i += 1) {
      await attempt({ variables });
      seconds(300);
    }
    expect((await attempt({ variables })).status).toBe(303);
    expect((await attempt({ variables })).headers["Retry-After"]).toBe("300");
  });

  it("passes the attempt on when the shared state is unavailable", async () => {
    vi.stubGlobal("ngx", { shared: {} });
    for (let i = 0; i < 8; i += 1) expect((await attempt({})).status).toBe(303);
  });
});
