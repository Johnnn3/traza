import { createHash, randomBytes } from "node:crypto";

export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");
/** Letters and digits only. The sign-in standard allows nothing else in a nonce, and Phantom refuses to show a message that has more. */
export const randomNonce = () => randomBytes(20).toString("hex");
export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
