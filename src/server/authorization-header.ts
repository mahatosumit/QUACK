import { createHash, timingSafeEqual } from "node:crypto";

export function matchesAuthorization(header: string | undefined, token: string): boolean {
  if (!header || !token) return false;
  const basic = "Basic " + Buffer.from("quack:" + token).toString("base64");
  const expected = header.startsWith("Basic ") ? basic : "Bearer " + token;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header), digest(expected));
}
