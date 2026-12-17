export type PromotionDecision =
  | { ok: true; tag: string; from: string }
  | { ok: false; code: "nothing_in_uat" | "already_in_prd"; message: string };

/**
 * Decides what a promotion request should do.
 * - No tag requested: promote what UAT runs now.
 * - Tag requested: promote exactly that tag (the caller checks the image exists).
 */
export function decidePromotion(input: { uatTag: string; prdTag: string; requestedTag?: string }): PromotionDecision {
  const tag = input.requestedTag ?? input.uatTag;
  if (!tag) {
    return { ok: false, code: "nothing_in_uat", message: "UAT has no image yet, so there is nothing to promote." };
  }
  if (tag === input.prdTag) {
    return { ok: false, code: "already_in_prd", message: `Prod already runs ${tag}.` };
  }
  return { ok: true, tag, from: input.prdTag };
}
