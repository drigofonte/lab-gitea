import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { APP_ID_PATTERN, isValidDisplayName, mintAppId } from "../src/ids.js";
import { decidePromotion } from "../src/promote.js";
import { readTag, writeTag } from "../src/values.js";
import { createdRepoName, isValidSignature } from "../src/webhook.js";

describe("mintAppId", () => {
  it("produces app- plus six lowercase letters or digits", () => {
    for (let i = 0; i < 200; i++) expect(mintAppId()).toMatch(APP_ID_PATTERN);
  });
  it("uses the random source it is given", () => {
    expect(mintAppId(() => 0)).toBe("app-aaaaaa");
    expect(mintAppId((max) => max - 1)).toBe("app-999999");
  });
});

describe("isValidDisplayName", () => {
  it.each(["Expenses", "Team Rota 2", "my-app_v1.0", "abc"])("accepts %s", (n) => expect(isValidDisplayName(n)).toBe(true));
  it.each([
    ["too short", "ab"],
    ["a double quote, which would break the YAML", 'Bad "name"'],
    ["a dollar sign, which template expansion would read", "Cost $HOME"],
    ["a colon", "a: b"],
    ["a leading space", " Expenses"],
    ["a trailing space", "Expenses "],
    ["double spaces", "Team  Rota"],
    ["a newline", "Team\nRota"],
    ["more than 50 characters", "x".repeat(51)],
  ])("rejects %s", (_why, n) => expect(isValidDisplayName(n)).toBe(false));
});

describe("values file", () => {
  const file = `# header comment\napp:\n  id: app-abc123\nimage:\n  repository: host/apps/app-abc123\n  newTag: ""\n`;
  it("reads an empty tag as empty string", () => expect(readTag(file)).toBe(""));
  it("writes the tag and keeps comments and other keys", () => {
    const out = writeTag(file, "0123456789ab");
    expect(readTag(out)).toBe("0123456789ab");
    expect(out).toContain("# header comment");
    expect(out).toContain("repository: host/apps/app-abc123");
  });
  it("keeps an all-digit tag a string", () => {
    const out = writeTag(file, "123456789012");
    expect(out).toMatch(/newTag: "123456789012"/);
    expect(readTag(out)).toBe("123456789012");
  });
  it("refuses a file without an image section", () => expect(() => writeTag("app: {}\n", "x")).toThrow());
});

describe("decidePromotion", () => {
  it("promotes the UAT tag when none is requested", () =>
    expect(decidePromotion({ uatTag: "bbb", prdTag: "aaa" })).toEqual({ ok: true, tag: "bbb", from: "aaa" }));
  it("promotes the requested tag even when UAT has moved on", () =>
    expect(decidePromotion({ uatTag: "ccc", prdTag: "aaa", requestedTag: "bbb" })).toEqual({ ok: true, tag: "bbb", from: "aaa" }));
  it("refuses when UAT has nothing", () =>
    expect(decidePromotion({ uatTag: "", prdTag: "" })).toMatchObject({ ok: false, code: "nothing_in_uat" }));
  it("refuses when prod already has the tag", () =>
    expect(decidePromotion({ uatTag: "bbb", prdTag: "bbb" })).toMatchObject({ ok: false, code: "already_in_prd" }));
  it("refuses a requested tag prod already has", () =>
    expect(decidePromotion({ uatTag: "ccc", prdTag: "bbb", requestedTag: "bbb" })).toMatchObject({ ok: false, code: "already_in_prd" }));
});

describe("webhook", () => {
  const secret = "s3cret";
  const body = JSON.stringify({ action: "created", repository: { name: "app-abc123", owner: { username: "apps" } } });
  const sign = (b: string, s = secret) => createHmac("sha256", s).update(b).digest("hex");

  it("accepts a correct signature", () => expect(isValidSignature(body, sign(body), secret)).toBe(true));
  it("rejects a signature made with another secret", () => expect(isValidSignature(body, sign(body, "other"), secret)).toBe(false));
  it("rejects a signature for another body", () => expect(isValidSignature(body + " ", sign(body), secret)).toBe(false));
  it("rejects a missing signature", () => expect(isValidSignature(body, undefined, secret)).toBe(false));

  it("returns the repo name for a creation in our org", () =>
    expect(createdRepoName("repository", JSON.parse(body), "apps")).toBe("app-abc123"));
  it("ignores other events, actions and orgs", () => {
    expect(createdRepoName("push", JSON.parse(body), "apps")).toBeNull();
    expect(createdRepoName("repository", { action: "deleted", repository: { name: "x", owner: { username: "apps" } } }, "apps")).toBeNull();
    expect(createdRepoName("repository", JSON.parse(body), "platform")).toBeNull();
  });
});
