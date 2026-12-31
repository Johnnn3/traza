import { config } from "./config";

/**
 * Stops the process if a setting is missing or wrong. Next.js would otherwise
 * keep running and answer every visit with an error. The message names the
 * setting, never its value.
 */
export function checkSettings() {
  try {
    config();
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
