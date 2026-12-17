import { parseDocument } from "yaml";

/** Reads image.newTag from a values file. Empty string means nothing is deployed. */
export function readTag(valuesYaml: string): string {
  const tag = parseDocument(valuesYaml).getIn(["image", "newTag"]);
  return typeof tag === "string" ? tag : tag == null ? "" : String(tag);
}

/** Returns the values file with image.newTag replaced; comments and layout are kept. */
export function writeTag(valuesYaml: string, tag: string): string {
  const doc = parseDocument(valuesYaml);
  if (!doc.hasIn(["image"])) throw new Error("values file has no `image` section");
  doc.setIn(["image", "newTag"], tag);
  return doc.toString();
}
