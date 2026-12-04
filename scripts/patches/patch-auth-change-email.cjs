const fs = require("fs");
const FILE = "backend/auth.js";
const dry = process.argv.includes("--dry-run");
const src = fs.readFileSync(FILE, "utf8");

if (src.includes("changeEmail:")) {
  console.error("STOP: changeEmail already configured; no changes made");
  process.exit(1);
}

const re = /^([ \t]*)emailVerification: \{ autoSignInAfterVerification: true \},[ \t]*$/m;
const count = (src.match(new RegExp(re.source, "gm")) || []).length;
if (count !== 1) {
  console.error("STOP: expected 1 emailVerification anchor, found " + count + "; no changes made");
  process.exit(1);
}
const indent = src.match(re)[1];

const block = String.raw`user: {
  changeEmail: { enabled: true }
},
emailVerification: {
  autoSignInAfterVerification: true,
  sendOnSignUp: false,
  sendOnSignIn: false,
  async sendVerificationEmail({ user, url }) {
    if (!env.BREVO_API_KEY || !env.BREVO_SENDER_EMAIL) {
      console.error("[email-verification] BREVO_API_KEY or BREVO_SENDER_EMAIL not set");
      throw new Error("Email service is not configured");
    }
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", "accept": "application/json" },
      body: JSON.stringify({
        sender: { name: "Nakubonye", email: env.BREVO_SENDER_EMAIL },
        to: [{ email: user.email }],
        subject: "Confirm your new Nakubonye email",
        textContent: "Confirm your new Nakubonye email address by opening this link:\n\n" + url + "\n\nIf you did not request this change, ignore this email. Your current email stays active.\n\nNakubonye"
      })
    });
    if (!r.ok) {
      console.error("[email-verification] Brevo error " + r.status + ": " + (await r.text()).slice(0, 200));
      throw new Error("Could not send verification email");
    }
  }
},`;

const indented = block.split("\n").map(l => (l ? indent + l : l)).join("\n");
const out = src.replace(re, () => indented);

if ((out.match(/changeEmail:/g) || []).length !== 1) {
  console.error("STOP: unexpected changeEmail count after replace; no changes made");
  process.exit(1);
}

if (dry) {
  console.log("DRY RUN OK: anchor found once. Would insert:\n");
  console.log(indented);
  console.log("\nNo files written.");
} else {
  fs.writeFileSync(FILE, out);
  console.log("Updated " + FILE);
}
