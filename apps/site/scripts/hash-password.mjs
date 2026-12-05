// Makes the ANNOUNCE_PASSWORD_HASH secret for /announcement/edit from a
// password typed at the prompt (never an argument, so it stays out of the
// shell history), and prints only the hash:
//
//   node apps/site/scripts/hash-password.mjs
//
// The format is the one the Worker checks: pbkdf2-sha256$<iterations>$<salt>$<hash>,
// base64url, 100,000 iterations (the most Cloudflare Workers' PBKDF2 allows).

import { webcrypto as crypto } from "node:crypto";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";

const ITERATIONS = 100_000;
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");

function ask(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: stdin, output: stdout, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.startsWith(prompt)) rl.output.write(prompt);
    };
    rl.question(prompt, (answer) => {
      rl.close();
      stdout.write("\n");
      resolve(answer);
    });
  });
}

const password = await ask("password: ");
if ((await ask("again: ")) !== password) {
  console.error("the two do not match");
  process.exit(1);
}
if (password.length < 16) {
  console.error("use at least 16 characters: this page can tell every user anything");
  process.exit(1);
}
const salt = crypto.getRandomValues(new Uint8Array(16));
const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
const bits = await crypto.subtle.deriveBits(
  { name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS },
  key,
  256,
);
console.log(`pbkdf2-sha256$${ITERATIONS}$${b64url(salt)}$${b64url(bits)}`);
