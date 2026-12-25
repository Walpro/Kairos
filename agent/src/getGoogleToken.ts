import { google } from 'googleapis';
import * as readline from 'readline';

// Using environment variables already passed to the docker container
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;

if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
  console.error("❌ ERROR: Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET in your .env!");
  process.exit(1);
}

const oauth2Client = new google.auth.OAuth2(
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  "urn:ietf:wg:oauth:2.0:oob" // Out-of-band flow for terminal
);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: 'offline', 
  scope: ['https://www.googleapis.com/auth/calendar'],
  prompt: 'consent' 
});

console.log("\n========================================================");
console.log("🔒 GOOGLE CALENDAR AUTHENTICATION");
console.log("========================================================\n");
console.log("1. Open this URL in your browser:\n");
console.log(authUrl, "\n");
console.log("2. Log in and grant permission to Kairos.");
console.log("3. Google will give you an Authorization Code.");
console.log("   (If it redirects you to a page that fails to load, copy the 'code=...' part from the URL.)\n");

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

rl.question('Paste the Authorization Code here: ', async (code) => {
  try {
    const { tokens } = await oauth2Client.getToken(code);
    console.log("\n✅ SUCCESS! Here is your Refresh Token:\n");
    console.log(`${tokens.refresh_token}\n`);
    console.log("Copy that value and paste it into your .env file as GOOGLE_REFRESH_TOKEN!");
  } catch (error: any) {
    console.error("\n❌ Error retrieving token:", error.message);
  } finally {
    rl.close();
  }
});
