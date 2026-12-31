/**
 * Offline mode in the TypeScript core: each setting on a simulated outage,
 * the records, their chain, their signatures and their upload. Unreachable is
 * no answer, a timeout or a 5xx; a 4xx and a block never switch; nothing
 * offline ever yields a Receipt.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ASK_MESSAGE,
  ACCEPT_WINDOW_MS,
  STOPPED_MESSAGE,
  DECISION_UNAVAILABLE,
  DecisionUnavailable,
  Gate,
  NOT_REVIEWED,
  OFFLINE_SETTING_NAMES,
  UNREACHABLE_MESSAGE,
  acceptOffline,
  agentFolder,
  isUnreachable,
  keptMessage,
  offlineAgents,
  readConfig,
  reconnectedMessage,
  refusedMessage,
  verifyRecords,
  type FetchLike,
  type ToolCall,
} from "../src/index.js";
import { ACCEPTED_BY_LIMIT, clientInstance, clientName } from "../src/offline.js";
import { AGENT_DID, KEY_ID, RECEIPT_ID, connectedEnv, memoryLogger, p256KeyFile } from "./helpers.js";
import { keepOfflineSetting } from "./setup.js";

interface Seen {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
  answered: boolean;
}

/** A made-up Bindable that can go down. */
function bindable(options: { setting?: string; verdict?: string; refusesChain?: boolean } = {}) {
  const state = {
    down: false,
    reviewStatus: 200,
    uploadStatuses: [] as number[],
    /** The `code` a refused upload carries, as Bindable's refusals do. */
    uploadCode: "refused_here",
    seen: [] as Seen[],
  };
  const fetch: FetchLike = async (url, init) => {
    const body = init.body === undefined ? undefined : (JSON.parse(String(init.body)) as Record<string, unknown>);
    state.seen.push({ url, method: String(init.method), body, answered: !state.down });
    if (state.down) throw new TypeError("fetch failed");
    const respond = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
    // Where Gates asked before; an answer that says nothing.
    if (url.endsWith("/v1/service-status")) return respond(404, { code: "not_found" });
    if (url.endsWith("/health")) return new Response(null, { status: 200 });
    if (url.endsWith("/v1/account/offline-mode")) {
      return options.setting ? respond(200, { when_unreachable: options.setting }) : respond(404, { code: "not_found" });
    }
    if (url.endsWith("/v1/reviews")) {
      if (state.reviewStatus !== 200) return respond(state.reviewStatus, { code: "refused_here" });
      const verdict = options.verdict ?? "passed";
      return respond(200, { verdict, receipt: { receipt_id: RECEIPT_ID, verdict } });
    }
    if (url.endsWith("/report")) return respond(201, { trackpoint_id: "tp" });
    if (url.endsWith("/offline-records")) {
      // Bindable before chains had names takes no member it does not know.
      if (options.refusesChain && body && "chain" in body) return respond(400, { code: "request_invalid", field: "body.chain" });
      const status = state.uploadStatuses.shift() ?? 201;
      return respond(status, status < 300 ? {} : { code: state.uploadCode, message: "nothing was stored" });
    }
    throw new Error(`offline mode called ${url}`);
  };
  const count = (suffix: string) => state.seen.filter((s) => s.url.endsWith(suffix) && s.answered).length;
  return { fetch, state, count };
}

function gateWith(fetch: FetchLike, extra: Record<string, string> = {}) {
  const { lines, logger } = memoryLogger();
  const gate = new Gate(readConfig(connectedEnv(extra)), { gateVersion: "gate-test/0.1.0", fetch, logger });
  return { gate, lines };
}

const said = (lines: string[]) => lines.filter((l) => /^warn Bindable (is|refused) /.test(l)).map((l) => l.slice(5));

let n = 0;
function call(tool = "exec"): ToolCall {
  n += 1;
  return { tool, params: { command: "ls" }, callId: `call-${n}` };
}

const folder = () => agentFolder(AGENT_DID);
/** The one chain the test's Gate wrote: `gate-test/0.1.0` is the `gate-test` Gate. */
const chainPath = () => join(folder(), "records-gate-test.jsonl");
const records = (): Record<string, unknown>[] => {
  try {
    return readFileSync(chainPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};
const RECORD_FIELDS = new Set([
  "id", "previous_hash", "chain_hash", "agent_id", "tool", "params_digest", "result_digest", "failed", "duration_ms",
  "started_at", "finished_at", "offline_since", "allowed_by", "asked_at", "accepted_by", "agent_key_id", "signed_at", "agent_signature",
]);
const state = (): Record<string, unknown> => {
  try {
    return JSON.parse(readFileSync(join(folder(), "state.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
};
function probeIsDue(): void {
  const value = state();
  for (const name of ["next_probe_at", "next_upload_at"]) if (value[name]) value[name] = "2000-01-01T00:00:00.000Z";
  writeFileSync(join(folder(), "state.json"), JSON.stringify(value));
}

/** One call that runs, start to finish. */
/** The outage began this long ago: time passed with nobody at the machine. */
function outageBegan(secondsAgo: number): void {
  const path = join(folder(), "state.json");
  const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (!value.offline) throw new Error("only an outage has a start to move");
  value.offline_since = new Date(Date.now() - secondsAgo * 1000).toISOString();
  writeFileSync(path, JSON.stringify(value));
}

async function runs(gate: Gate, tool = "exec") {
  const c = call(tool);
  const decision = await gate.before(c);
  if (decision.outcome === "released") await gate.after(c, { result: { ok: true } });
  return decision;
}

describe("the words, exactly", () => {
  it("are the ones given", () => {
    expect(ASK_MESSAGE).toBe(
      "Bindable is unreachable. This agent's actions are not being reviewed. To continue anyway run: bindable-gate offline accept",
    );
    expect(UNREACHABLE_MESSAGE).toBe("Bindable is unreachable. This agent's actions are not being reviewed.");
    expect(NOT_REVIEWED).toBe("Not reviewed: ran while Bindable was unreachable");
    expect(reconnectedMessage(3)).toBe(
      "Bindable is reachable and your agent's actions are being reviewed again. 3 offline records sent to the Track.",
    );
    expect(STOPPED_MESSAGE).toBe(
      "Bindable is unreachable and nobody ran bindable-gate offline accept within 10 minutes, so this action was stopped. This agent stays stopped until Bindable is reachable again.",
    );
    expect(ACCEPT_WINDOW_MS).toBe(600_000);
    expect(reconnectedMessage(1)).toBe(
      "Bindable is reachable and your agent's actions are being reviewed again. 1 offline record sent to the Track.",
    );
    expect(keptMessage(1)).toMatch(/ 1 offline record is kept on this machine and will be sent to the Track later\.$/);
    expect(keptMessage(2)).toMatch(/ 2 offline records are kept on this machine and will be sent to the Track later\.$/);
    expect(OFFLINE_SETTING_NAMES).toEqual({
      automatic: "switch automatically",
      ask_first: "ask me first",
      stop: "stop the agent",
    });
  });
});

describe("what counts as unreachable", () => {
  it("no answer, a timeout or a 5xx, and nothing else", () => {
    expect(isUnreachable(new DecisionUnavailable("x", undefined, undefined, true))).toBe(true);
    expect(isUnreachable(undefined, true)).toBe(true);
    for (const status of [500, 502, 503, 504]) expect(isUnreachable(new DecisionUnavailable("x", status))).toBe(true);
    for (const status of [400, 401, 403, 404, 409, 422, 429]) expect(isUnreachable(new DecisionUnavailable("x", status))).toBe(false);
    expect(isUnreachable(new DecisionUnavailable("the review could not be read", 200))).toBe(false);
    expect(isUnreachable(new Error("anything else"))).toBe(false);
  });
});

describe("each setting on an outage", () => {
  it("with nothing kept, ask me first: blocked with the person's words", async () => {
    const b = bindable();
    b.state.down = true;
    const { gate, lines } = gateWith(b.fetch);
    expect(await gate.before(call())).toEqual({ outcome: "blocked", reason: ASK_MESSAGE, unavailable: true });
    expect(said(lines)).toEqual([ASK_MESSAGE]);
    expect(records()).toEqual([]);
  });

  it("ask me first, accepted within 10 minutes: runs", async () => {
    const b = bindable({ setting: "ask_first" });
    const { gate } = gateWith(b.fetch);
    await runs(gate, "warm_up");
    b.state.down = true;
    expect(await gate.before(call())).toEqual({ outcome: "blocked", reason: ASK_MESSAGE, unavailable: true });
    outageBegan(9 * 60 + 50);
    const accepted = await acceptOffline(AGENT_DID, { by: "person@this-machine" });
    expect(await runs(gate)).toEqual({ outcome: "released", offline: true });
    expect(records()).toMatchObject([{ allowed_by: "ask_first", asked_at: accepted.acceptedAt }]);
  });

  it("ask me first, nobody accepts in 10 minutes: the agent stops", async () => {
    const b = bindable({ setting: "ask_first" });
    const { gate, lines } = gateWith(b.fetch);
    await runs(gate, "warm_up");
    b.state.down = true;
    expect((await gate.before(call())).outcome).toBe("blocked");
    outageBegan(10 * 60);
    expect(await gate.before(call())).toEqual({ outcome: "blocked", reason: STOPPED_MESSAGE, unavailable: true });
    expect(said(lines).at(-1)).toBe(STOPPED_MESSAGE);
    expect(offlineAgents()[0]).toMatchObject({ waiting: true, stopped: true });
    await expect(acceptOffline(AGENT_DID, { by: "person@this-machine" })).rejects.toThrow(/nobody accepted within 10 minutes/);
    expect((await gate.before(call())).outcome).toBe("blocked");
    expect(records()).toEqual([]);
    b.state.down = false;
    probeIsDue();
    expect(await runs(gate, "reviewed_again")).toMatchObject({ outcome: "released" });
    expect(b.count("/v1/reviews")).toBe(2);
  });

  it("cuts who accepted to what Bindable takes", async () => {
    const b = bindable({ setting: "ask_first" });
    const { gate } = gateWith(b.fetch);
    await runs(gate, "warm_up");
    b.state.down = true;
    expect((await gate.before(call())).outcome).toBe("blocked");
    await acceptOffline(AGENT_DID, { by: `${"p".repeat(150)}@host` });
    await runs(gate);
    const [record] = records();
    expect(record!.accepted_by).toBe("p".repeat(100));
    expect(ACCEPTED_BY_LIMIT).toBe(100);
  });

  it("ask me first runs once accepted, and records who accepted and when", async () => {
    const b = bindable({ setting: "ask_first" });
    const { gate, lines } = gateWith(b.fetch);
    await runs(gate, "warm_up");
    b.state.down = true;
    expect((await gate.before(call())).outcome).toBe("blocked");
    const accepted = await acceptOffline(AGENT_DID, { by: "person@this-machine" });
    expect(await runs(gate)).toEqual({ outcome: "released", offline: true });
    const [record] = records();
    expect(record).toMatchObject({ allowed_by: "ask_first", asked_at: accepted.acceptedAt, accepted_by: "person@this-machine", tool: "exec" });
    expect(accepted.acceptedBy).toBe("person@this-machine");
    const kept = readFileSync(join(folder(), "accepts.jsonl"), "utf8").trim();
    expect(JSON.parse(kept)).toEqual({ agent_id: AGENT_DID, offline_since: record!.offline_since, accepted_at: accepted.acceptedAt, accepted_by: "person@this-machine" });
    expect(said(lines)).toEqual([ASK_MESSAGE, UNREACHABLE_MESSAGE]);
  });

  it("switch automatically runs and says so once", async () => {
    const b = bindable({ setting: "automatic" });
    const { gate, lines } = gateWith(b.fetch);
    await runs(gate, "warm_up");
    b.state.down = true;
    expect(await runs(gate, "one")).toEqual({ outcome: "released", offline: true });
    expect(await runs(gate, "two")).toEqual({ outcome: "released", offline: true });
    expect(said(lines)).toEqual([UNREACHABLE_MESSAGE]);
    expect(records().map((r) => r.tool)).toEqual(["one", "two"]);
    expect(records().every((r) => r.allowed_by === "automatic" && !("accepted_by" in r) && Object.keys(r).every((k) => RECORD_FIELDS.has(k)))).toBe(true);
    expect(JSON.stringify(records())).not.toContain("command");
  });

  it("stop the agent is the fail-closed answer, unchanged", async () => {
    keepOfflineSetting(AGENT_DID, "stop");
    const b = bindable();
    b.state.down = true;
    const { gate, lines } = gateWith(b.fetch);
    expect(await gate.before(call())).toEqual({ outcome: "blocked", reason: DECISION_UNAVAILABLE, unavailable: true });
    expect(said(lines)).toEqual([]);
    expect(state().offline).toBeUndefined();
  });

  it("a 5xx switches", async () => {
    for (const status of [500, 503]) {
      keepOfflineSetting(AGENT_DID, "automatic");
      const b = bindable();
      b.state.reviewStatus = status;
      const { gate } = gateWith(b.fetch);
      expect(await gate.before(call())).toEqual({ outcome: "released", offline: true });
    }
  });

  it("a 4xx never switches, whatever the setting", async () => {
    keepOfflineSetting(AGENT_DID, "automatic");
    for (const status of [400, 401, 403, 404, 409, 422]) {
      const b = bindable();
      b.state.reviewStatus = status;
      const { gate } = gateWith(b.fetch);
      expect(await gate.before(call())).toEqual({ outcome: "blocked", reason: DECISION_UNAVAILABLE, unavailable: true });
    }
    expect(records()).toEqual([]);
    expect(state().offline).toBeUndefined();
  });

  it("a block never switches", async () => {
    keepOfflineSetting(AGENT_DID, "automatic");
    const b = bindable({ verdict: "failed" });
    const { gate } = gateWith(b.fetch);
    expect((await gate.before(call())).outcome).toBe("blocked");
    expect(records()).toEqual([]);
  });

  it("a timeout switches", async () => {
    keepOfflineSetting(AGENT_DID, "automatic");
    const hang: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    const gate = new Gate(readConfig(connectedEnv()), { gateVersion: "gate-test/0.1.0", fetch: hang, deadlineMs: 200 });
    expect(await gate.before(call())).toEqual({ outcome: "released", offline: true });
  });
});

describe("the records", () => {
  async function offlineRun(count: number, extra: Record<string, string> = {}) {
    const b = bindable({ setting: "automatic" });
    const { gate } = gateWith(b.fetch, extra);
    await runs(gate, "warm_up");
    b.state.down = true;
    for (let i = 0; i < count; i += 1) await runs(gate, `action_${i}`);
    return b;
  }
  const path = chainPath;

  it("chain, and verify", async () => {
    await offlineRun(3);
    expect(verifyRecords(path())).toEqual({ ok: true, records: 3 });
    const chain = records();
    expect(chain[0]!.previous_hash).toBe("0".repeat(64));
    expect(chain.slice(1).map((r) => r.previous_hash)).toEqual(chain.slice(0, -1).map((r) => r.chain_hash));
  });

  for (const tamper of ["edit", "delete", "reorder", "receipt"] as const) {
    it(`detect tampering: ${tamper}`, async () => {
      await offlineRun(3);
      const lines = readFileSync(path(), "utf8").split("\n").filter(Boolean);
      if (tamper === "edit") lines[1] = JSON.stringify({ ...JSON.parse(lines[1]!), tool: "rm" });
      if (tamper === "delete") lines.splice(1, 1);
      if (tamper === "reorder") [lines[1], lines[2]] = [lines[2]!, lines[1]!];
      if (tamper === "receipt") lines[1] = JSON.stringify({ ...JSON.parse(lines[1]!), receipt_id: "made-up" });
      writeFileSync(path(), lines.join("\n") + "\n");
      expect(verifyRecords(path())).toMatchObject({ ok: false, brokenAt: 2 });
    });
  }

  it("signed with the agent key, verify with it, and not with another", async () => {
    const key = p256KeyFile();
    await offlineRun(2, { BINDABLE_AGENT_KEY_FILE: key.path, BINDABLE_AGENT_KEY_ID: KEY_ID });
    expect(records().every((r) => r.agent_key_id === KEY_ID && typeof r.agent_signature === "string")).toBe(true);
    expect(verifyRecords(path(), key.publicKey)).toEqual({ ok: true, records: 2 });
    expect(verifyRecords(path(), p256KeyFile().publicKey)).toMatchObject({ ok: false, reason: "agent_signature does not verify" });
  });

  it("yield no Receipt, and nothing is reviewed or reported offline", async () => {
    const b = await offlineRun(3);
    expect(b.count("/v1/reviews")).toBe(1);
    expect(b.count("/report")).toBe(1);
    for (const record of records()) {
      expect(record).not.toHaveProperty("receipt_id");
      expect(record).not.toHaveProperty("verdict");
    }
  });
});

describe("reconnecting", () => {
  it("sends the records, says so, and reviews again", async () => {
    const b = bindable({ setting: "automatic" });
    const { gate, lines } = gateWith(b.fetch);
    await runs(gate, "warm_up");
    b.state.down = true;
    await runs(gate, "one");
    await runs(gate, "two");
    b.state.down = false;
    probeIsDue();
    const back = await gate.before(call("three"));
    expect(back).toEqual({ outcome: "released", receiptId: RECEIPT_ID });
    expect(said(lines)).toEqual([UNREACHABLE_MESSAGE, reconnectedMessage(2)]);
    const upload = b.state.seen.find((s) => s.url.endsWith("/offline-records"))!;
    expect(upload.url).toContain(`/v1/agents/${AGENT_DID}/offline-records`);
    expect((upload.body!.records as unknown[]).length).toBe(2);
    expect(upload.body!.records).toEqual(records());
    expect(upload.body!.offline_period).toEqual({ started_at: records()[0]!.offline_since, ended_at: expect.any(String) });
    expect(state()).toMatchObject({ offline: false, sent: { "gate-test": 2 } });
  });

  it("keeps the records when the upload fails, and retries", async () => {
    const b = bindable({ setting: "automatic" });
    b.state.uploadStatuses = [503, 404];
    const { gate, lines } = gateWith(b.fetch);
    await runs(gate, "warm_up");
    b.state.down = true;
    await runs(gate, "one");
    b.state.down = false;
    probeIsDue();
    expect((await runs(gate, "two")).outcome).toBe("released");
    expect(said(lines).at(-1)).toBe(keptMessage(1));
    probeIsDue();
    await runs(gate, "three");
    probeIsDue();
    await runs(gate, "four");
    expect(said(lines).at(-1)).toBe(reconnectedMessage(1));
    expect(b.state.seen.filter((s) => s.url.endsWith("/offline-records"))).toHaveLength(3);
    expect(records()).toHaveLength(1);
    expect(state().sent).toEqual({ "gate-test": 1 });
  });
});

describe("a partial outage: Bindable answers, and reviews fail", () => {
  it("keeps the acceptance and the outage's start, and says nothing is back", async () => {
    const b = bindable({ setting: "ask_first" });
    b.state.reviewStatus = 503;
    const { gate, lines } = gateWith(b.fetch);
    await runs(gate, "asks");
    const since = state().offline_since;
    await acceptOffline(AGENT_DID, { by: "person@this-machine" });
    expect(await runs(gate, "one")).toEqual({ outcome: "released", offline: true });
    for (const tool of ["two", "three"]) {
      probeIsDue();
      expect(await runs(gate, tool)).toEqual({ outcome: "released", offline: true });
    }
    expect(b.count("/health")).toBe(2);
    expect(b.count("/v1/reviews")).toBe(3);
    expect(state()).toMatchObject({ offline: true, offline_since: since, accepted_by: "person@this-machine" });
    expect(new Set(records().map((r) => r.offline_since))).toEqual(new Set([since]));
    expect(said(lines).some((l) => l.includes("reviewed again"))).toBe(false);
    expect(b.count("/offline-records")).toBe(0);
    b.state.reviewStatus = 200;
    probeIsDue();
    expect(await runs(gate, "four")).toEqual({ outcome: "released", receiptId: RECEIPT_ID });
    expect(said(lines).at(-1)).toBe(reconnectedMessage(3));
  });

  it("does not restart the 10 minutes", async () => {
    const b = bindable({ setting: "ask_first" });
    b.state.reviewStatus = 503;
    const { gate } = gateWith(b.fetch);
    await runs(gate, "asks");
    outageBegan(601);
    probeIsDue();
    expect(await runs(gate, "late")).toMatchObject({ outcome: "blocked", reason: STOPPED_MESSAGE });
    await expect(acceptOffline(AGENT_DID)).rejects.toThrow("nobody accepted within 10 minutes");
  });

  it("ends when Bindable answers the review with a refusal, which never runs unreviewed", async () => {
    const b = bindable({ setting: "automatic" });
    await runs(gateWith(b.fetch).gate, "warm_up");
    b.state.reviewStatus = 503;
    const { gate } = gateWith(b.fetch);
    await runs(gate, "one");
    b.state.reviewStatus = 403;
    probeIsDue();
    expect((await runs(gate, "refused")).outcome).toBe("blocked");
    expect((await runs(gate, "refused_again")).outcome).toBe("blocked");
    expect(state().offline).toBe(false);
  });
});

describe("an upload Bindable refuses for good", () => {
  it("is told once, and the next outage's records are sent", async () => {
    const b = bindable({ setting: "automatic" });
    b.state.uploadStatuses = [422];
    b.state.uploadCode = "offline_times_out_of_order";
    const { gate, lines } = gateWith(b.fetch);
    await runs(gate, "warm_up");
    const outage = async (tool: string) => {
      b.state.down = true;
      await runs(gate, tool);
      b.state.down = false;
      probeIsDue();
      await runs(gate, `after_${tool}`);
    };
    await outage("one");
    expect(said(lines).slice(-2)).toEqual([reconnectedMessage(0), refusedMessage(1, ["offline_times_out_of_order"], folder())]);
    const told = lines.filter((l) => l.includes("refused")).length;
    await runs(gate, "quiet");
    expect(lines.filter((l) => l.includes("refused"))).toHaveLength(told);
    await outage("two");
    const uploads = b.state.seen.filter((s) => s.url.endsWith("/offline-records"));
    expect(uploads.map((u) => (u.body!.records as { tool: string }[]).map((r) => r.tool))).toEqual([["one"], ["two"]]);
    expect((uploads[1]!.body!.records as Record<string, unknown>[])[0]!.previous_hash).toBe("0".repeat(64));
    expect(said(lines).at(-1)).toBe(reconnectedMessage(1));
    expect(offlineAgents()).toMatchObject([{ records: 1, pending: 0, refused: 1 }]);
  });

  it("does not hold back records that were already waiting behind it", async () => {
    const key = p256KeyFile();
    const b = bindable({ setting: "automatic" });
    b.state.uploadStatuses = [503, 422];
    b.state.uploadCode = "offline_chain_broken";
    const { gate, lines } = gateWith(b.fetch, { BINDABLE_AGENT_KEY_FILE: key.path, BINDABLE_AGENT_KEY_ID: KEY_ID });
    await runs(gate, "warm_up");
    b.state.down = true;
    await runs(gate, "one");
    b.state.down = false;
    probeIsDue();
    await runs(gate, "between");
    b.state.down = true;
    await runs(gate, "two");
    const before = records()[1]!;
    b.state.down = false;
    probeIsDue();
    await runs(gate, "back");
    const sent = b.state.seen.filter((s) => s.url.endsWith("/offline-records")).at(-1)!.body!.records as Record<string, unknown>[];
    expect(sent.map((r) => r.tool)).toEqual(["two"]);
    expect(sent[0]!.previous_hash).toBe("0".repeat(64));
    for (const name of ["id", "params_digest", "result_digest", "started_at", "finished_at", "offline_since"]) expect(sent[0]![name]).toEqual(before[name]);
    expect(verifyRecords(chainPath(), key.publicKey)).toEqual({ ok: true, records: 1 });
    expect(said(lines).at(-2)).toBe(reconnectedMessage(1));
  });
});

describe("the chain's name", () => {
  const INSTANCE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const uploads = (b: ReturnType<typeof bindable>) =>
    b.state.seen.filter((s) => s.url.endsWith("/offline-records")).map((s) => s.body as Record<string, unknown>);
  async function outage(b: ReturnType<typeof bindable>, gate: Gate, tool: string) {
    b.state.down = true;
    await runs(gate, tool);
    b.state.down = false;
    probeIsDue();
    await runs(gate, `after_${tool}`);
  }

  it("is on every upload, the same for this Gate every time", async () => {
    const b = bindable({ setting: "automatic" });
    for (const tool of ["one", "two"]) {
      const { gate } = gateWith(b.fetch);
      await runs(gate, "warm_up");
      await outage(b, gate, tool);
    }
    const [first, second] = uploads(b);
    expect(first!.chain).toEqual({ client: "gate-test", instance: expect.stringMatching(INSTANCE) });
    expect(second!.chain).toEqual(first!.chain);
    for (const record of records()) expect(record).not.toHaveProperty("chain");
    expect(state().sent).toEqual({ "gate-test": 2 });
  });

  it("is left out for a Bindable that does not know it, which then takes the records as before", async () => {
    const b = bindable({ setting: "automatic", refusesChain: true });
    const { gate, lines } = gateWith(b.fetch);
    await runs(gate, "warm_up");
    await outage(b, gate, "one");
    const [named, unnamed] = uploads(b);
    expect(uploads(b)).toHaveLength(2);
    const { chain, ...rest } = named!;
    expect(chain).toBeDefined();
    expect(unnamed).toEqual(rest);
    expect(offlineAgents()).toMatchObject([{ records: 1, pending: 0, refused: 0 }]);
    expect(said(lines).at(-1)).toBe(reconnectedMessage(1));
  });

  it("refused for want of authority stops the records, keeps them and says why", async () => {
    const b = bindable({ setting: "automatic" });
    b.state.uploadStatuses = [403];
    b.state.uploadCode = "offline_chain_not_authorized";
    const { gate, lines } = gateWith(b.fetch);
    await runs(gate, "warm_up");
    await outage(b, gate, "one");
    probeIsDue();
    await runs(gate, "later");
    expect(uploads(b)).toHaveLength(1);
    expect(offlineAgents()).toMatchObject([{ records: 0, pending: 0, refused: 1 }]);
    expect(said(lines).at(-1)).toBe(refusedMessage(1, ["offline_chain_not_authorized"], folder()));
    expect(said(lines).at(-1)).toMatch(/authority for this agent was revoked: later records are refused too/);
  });

  it("is always one Bindable takes, and one instance however many ask at once", async () => {
    for (const [chain, name] of [["gate-openclaw", "gate-openclaw"], ["My Agent!", "my-agent-"], ["_x", "x"], ["", "gate"], ["a".repeat(80), "a".repeat(64)]] as const) {
      expect(clientName(chain)).toBe(name);
    }
    const root = process.env.BINDABLE_OFFLINE_DIR as string;
    const found = await Promise.all(Array.from({ length: 20 }, () => clientInstance(root, "gate-openclaw")));
    expect(new Set(found).size).toBe(1);
    expect(found[0]).toMatch(INSTANCE);
    expect(await clientInstance(root, "other")).not.toBe(found[0]);
    writeFileSync(join(root, "instances.json"), "not json");
    expect(await clientInstance(root, "gate-openclaw")).toMatch(INSTANCE);
  });
});

describe("accepting", () => {
  it("says so when nothing is waiting, and lists the agents", async () => {
    await expect(acceptOffline()).rejects.toThrow("there is nothing to accept");
    const b = bindable();
    b.state.down = true;
    const { gate } = gateWith(b.fetch);
    await gate.before(call());
    expect(offlineAgents()).toMatchObject([{ agentId: AGENT_DID, offline: true, setting: "ask_first", waiting: true }]);
  });
});
