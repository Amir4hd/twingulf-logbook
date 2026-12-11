#!/usr/bin/env node
/* Run this ONLY on your own computer, never by Claude, never on a shared machine. It turns your Master
   Recovery Password into the one value that gets stored in Cloudflare (a salted hash) -- the password
   itself never leaves this script, is never printed, logged, or saved to a file.

   Use it twice:
     1. The FIRST time you set a Master Recovery Password:
          node generate-recovery-hash.js
        Choose a password, type it twice, and this prints one line starting "pbkdf2-sha256$...".
        Copy that whole line and set it as a Cloudflare secret (see RECOVERY.md, "Master Recovery
        Password" section, for the exact command). That's the only place it needs to go.
     2. To CHANGE or RESET it later: run this again with a new password, and set the new line as the
        Cloudflare secret the same way -- it simply overwrites the old one, no code change needed.

   Requires only Node.js (no npm install) -- uses Node's built-in crypto module. */
'use strict';
const crypto = require('crypto');
const readline = require('readline');

const ITERATIONS = 100000; // the maximum PBKDF2 iteration count Cloudflare Workers' WebCrypto will run
// (confirmed by testing: 210000 was refused there with "iteration counts above 100000 are not
// supported"). This is still a real, substantial iteration count -- do not raise it, the server
// (functions/api/restore.js) would then fail to verify any password hashed with a higher number.
const KEYLEN = 32;
const DIGEST = 'sha256';

/* One shared readline interface for both prompts. While a prompt is "masked", its own keystrokes are
   hidden from the terminal (asterisks shown instead) by intercepting what readline would otherwise echo. */
function askRaw(rl, prompt, cb) {
  const isTTY = process.stdin.isTTY;
  if (isTTY) {
    rl._writeToOutput = function (s) {
      if (s === prompt || s === '\r\n' || s === '\n') { rl.output.write(s); return; }
      rl.output.write('\x1b[2K\x1b[200D' + prompt + '*'.repeat(rl.line.length));
    };
  }
  rl.question(prompt, (answer) => {
    if (isTTY) rl._writeToOutput = undefined;
    cb(answer);
  });
}

/* Chained callbacks, not async/await, on purpose: with piped (non-interactive) input, readline can emit
   the 'line' event for an already-buffered second answer before an awaited Promise's continuation gets a
   chance to re-arm a listener for it, silently losing that answer. Calling the next question() synchronously
   inside the previous one's callback (as below) avoids that race regardless of how the input arrives. */
function main() {
  console.log('Master Recovery Password -- generates a salted hash for Cloudflare. The password itself is never shown, saved, or logged.\n');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  askRaw(rl, 'New Master Recovery Password: ', (pw1) => {
    if (pw1.length < 12) {
      rl.close();
      console.error('Please choose at least 12 characters -- this password alone (with your admin password) can restore or roll back production.');
      process.exit(1);
    }
    askRaw(rl, 'Type it again to confirm: ', (pw2) => {
      rl.close();
      if (pw1 !== pw2) {
        console.error('The two entries did not match. Nothing was generated -- run this again.');
        process.exit(1);
      }
      const salt = crypto.randomBytes(16);
      const hash = crypto.pbkdf2Sync(pw1, salt, ITERATIONS, KEYLEN, DIGEST);
      const line = 'pbkdf2-sha256$' + ITERATIONS + '$' + salt.toString('base64') + '$' + hash.toString('base64');
      console.log('\nThis is your RESTORE_MASTER_HASH value -- copy the whole line below (it is not secret-looking,\nbut treat it as sensitive: anyone with it and enough computing time could try to brute-force your\npassword offline). See RECOVERY.md for the exact Cloudflare command to set it.\n');
      console.log(line);
      console.log('\nThe password you typed was not saved anywhere -- if you forget it, you will need to run this again with a new one.');
    });
  });
}
main();
