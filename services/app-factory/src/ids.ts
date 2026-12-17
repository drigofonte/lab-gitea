import { randomInt } from "node:crypto";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
export const APP_ID_PATTERN = /^app-[a-z0-9]{6}$/;

/** Mints an app ID such as `app-k3f9x2`. It is a valid repo, image and namespace name. */
export function mintAppId(random: (max: number) => number = randomInt): string {
  let suffix = "";
  for (let i = 0; i < 6; i++) suffix += ALPHABET[random(ALPHABET.length)];
  return `app-${suffix}`;
}

/**
 * Display names end up inside a double-quoted YAML string through Gitea's template
 * expansion, so only characters that are safe there are allowed.
 */
export const DISPLAY_NAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9 _.-]{1,48})[A-Za-z0-9.]$/;

export function isValidDisplayName(name: string): boolean {
  return DISPLAY_NAME_PATTERN.test(name) && !/ {2,}/.test(name);
}
