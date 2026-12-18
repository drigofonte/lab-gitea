import { parseDocument } from "yaml";

/** What an environment is set to run. Empty tag means nothing is deployed. */
export interface Image {
  /** Human label: the commit the image was built from. */
  tag: string;
  /** sha256 digest of the image. This, not the tag, is what the pod runs. */
  digest: string;
}

const asString = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

/** Reads image.newTag and image.digest from a values file. */
export function readImage(valuesYaml: string): Image {
  const doc = parseDocument(valuesYaml);
  return { tag: asString(doc.getIn(["image", "newTag"])), digest: asString(doc.getIn(["image", "digest"])) };
}

/** Returns the values file with the image replaced; comments and layout are kept. */
export function writeImage(valuesYaml: string, image: Image): string {
  const doc = parseDocument(valuesYaml);
  if (!doc.hasIn(["image"])) throw new Error("values file has no `image` section");
  doc.setIn(["image", "newTag"], image.tag);
  doc.setIn(["image", "digest"], image.digest);
  return doc.toString();
}

export const sameImage = (a: Image, b: Image): boolean => a.tag === b.tag && a.digest === b.digest;
