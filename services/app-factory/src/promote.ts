import { sameImage, type Image } from "./values.js";

export type PromotionDecision =
  | { ok: true; image: Image; from: Image }
  | { ok: false; code: "nothing_in_uat" | "already_in_prd" | "never_in_uat"; message: string };

/**
 * Decides what a promotion request should do.
 * - No tag requested, or the tag UAT runs now: promote UAT's current image.
 * - Another tag requested: promote the image UAT ran under that tag (`fromHistory`,
 *   looked up by the caller in the history of the UAT values file). A tag UAT never
 *   ran cannot be promoted.
 * The digest always comes from what UAT ran, never from the registry, so an image
 * pushed over a tag later cannot reach prod.
 */
export function decidePromotion(input: {
  uat: Image;
  prd: Image;
  requestedTag?: string;
  fromHistory?: Image | null;
}): PromotionDecision {
  let image: Image;
  if (input.requestedTag && input.requestedTag !== input.uat.tag) {
    if (!input.fromHistory) {
      return { ok: false, code: "never_in_uat", message: `UAT never ran ${input.requestedTag}, so it cannot be promoted.` };
    }
    image = input.fromHistory;
  } else {
    if (!input.uat.tag) {
      return { ok: false, code: "nothing_in_uat", message: "UAT has no image yet, so there is nothing to promote." };
    }
    image = input.uat;
  }
  if (sameImage(image, input.prd)) {
    return { ok: false, code: "already_in_prd", message: `Prod already runs ${image.tag}.` };
  }
  return { ok: true, image, from: input.prd };
}
