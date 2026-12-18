import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { APP_ID_PATTERN, isValidDisplayName, mintAppId } from "../src/ids.js";
import { decidePromotion } from "../src/promote.js";
import { readImage, writeImage } from "../src/values.js";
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
  const file = `# header comment\napp:\n  id: app-abc123\nimage:\n  repository: host/apps/app-abc123\n  newTag: ""\n  digest: ""\n`;
  const image = { tag: "0123456789ab", digest: "sha256:aaaa" };

  it("reads an unset image as empty strings", () => expect(readImage(file)).toEqual({ tag: "", digest: "" }));
  it("reads a file from before digests existed", () =>
    expect(readImage('image:\n  newTag: "abc"\n')).toEqual({ tag: "abc", digest: "" }));
  it("writes tag and digest and keeps comments and other keys", () => {
    const out = writeImage(file, image);
    expect(readImage(out)).toEqual(image);
    expect(out).toContain("# header comment");
    expect(out).toContain("repository: host/apps/app-abc123");
  });
  it("keeps an all-digit tag a string", () => {
    const out = writeImage(file, { tag: "123456789012", digest: "sha256:aaaa" });
    expect(out).toMatch(/newTag: "123456789012"/);
    expect(readImage(out).tag).toBe("123456789012");
  });
  it("refuses a file without an image section", () => expect(() => writeImage("app: {}\n", image)).toThrow());
});

describe("decidePromotion", () => {
  const img = (tag: string) => ({ tag, digest: tag ? `sha256:${tag}` : "" });

  it("promotes UAT's image, digest included, when no tag is requested", () =>
    expect(decidePromotion({ uat: img("bbb"), prd: img("aaa") })).toEqual({ ok: true, image: img("bbb"), from: img("aaa") }));
  it("promotes UAT's image when the requested tag is the one UAT runs", () =>
    expect(decidePromotion({ uat: img("bbb"), prd: img("aaa"), requestedTag: "bbb" })).toMatchObject({ ok: true, image: img("bbb") }));
  it("promotes the image UAT ran earlier when an older tag is requested", () =>
    expect(decidePromotion({ uat: img("ccc"), prd: img("aaa"), requestedTag: "bbb", fromHistory: img("bbb") })).toMatchObject({
      ok: true,
      image: img("bbb"),
    }));
  it("refuses a tag UAT never ran", () =>
    expect(decidePromotion({ uat: img("ccc"), prd: img("aaa"), requestedTag: "zzz", fromHistory: null })).toMatchObject({
      ok: false,
      code: "never_in_uat",
    }));
  it("refuses when UAT has nothing", () =>
    expect(decidePromotion({ uat: img(""), prd: img("") })).toMatchObject({ ok: false, code: "nothing_in_uat" }));
  it("refuses when prod already runs that image", () =>
    expect(decidePromotion({ uat: img("bbb"), prd: img("bbb") })).toMatchObject({ ok: false, code: "already_in_prd" }));
  it("promotes when prod has the same tag but another digest", () =>
    expect(decidePromotion({ uat: img("bbb"), prd: { tag: "bbb", digest: "sha256:other" } })).toMatchObject({ ok: true }));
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
