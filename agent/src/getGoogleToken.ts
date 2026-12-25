import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import * as dotenv from 'dotenv';
import { google } from 'googleapis';
import { DEFAULT_GOOGLE_REDIRECT_URI, extractOAuthCode } from './google';

const envPath = path.resolve(__dirname, '../../.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else {
  dotenv.config();
}

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || DEFAULT_GOOGLE_REDIRECT_URI;

if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
  console.error('❌ ERROR: Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET in your environment/.env!');
  process.exit(1);
}

const oauth2Client = new google.auth.OAuth2(
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  REDIRECT_URI
);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: 'offline',
  scope: ['https://www.googleapis.com/auth/calendar'],
  prompt: 'consent',
});

async function exchangeAndVerify(rawInput: string): Promise<void> {
  const code = extractOAuthCode(rawInput);
  const { tokens } = await oauth2Client.getToken(code);

  if (!tokens.refresh_token) {
    console.warn(
      '\n⚠️ WARNING: Google did not return a refresh_token. Revoke previous access for Kairos at https://myaccount.google.com/permissions and run this again (prompt=consent must be approved).'
    );
    process.exitCode = 1;
    return;
  }

  oauth2Client.setCredentials({ refresh_token: tokens.refresh_token });
  const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
  const calList = await calendar.calendarList.get({ calendarId: 'primary' });

  console.log('\n✅ SUCCESS! Verified primary calendar:', calList.data.summary || 'primary');
  console.log('\nPut this line in your .env file:\n');
  console.log(`GOOGLE_REFRESH_TOKEN=${tokens.refresh_token}\n`);
  console.log('Then recreate the container so Docker reloads .env (restart does NOT reload .env):');
  console.log('  docker compose up -d kairos-agent\n');
}

function getArgValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return null;
  return process.argv[idx + 1] ?? '';
}

async function main(): Promise<void> {
  if (process.argv.includes('--print-url')) {
    console.log(authUrl);
    return;
  }

  const codeArg = getArgValue('--code');
  if (codeArg !== null) {
    try {
      await exchangeAndVerify(codeArg);
    } catch (error: any) {
      console.error('\n❌ Error retrieving/verifying token:', error?.message || String(error));
      process.exit(1);
    }
    return;
  }

  console.log('\n========================================================');
  console.log('🔒 GOOGLE CALENDAR AUTHENTICATION');
  console.log('========================================================\n');
  console.log('TIP: In Google Cloud Console -> OAuth consent screen, click');
  console.log('     "Publish App" (In production) so refresh tokens do NOT');
  console.log('     expire every 7 days with invalid_grant.\n');
  console.log(`Redirect URI: ${REDIRECT_URI}\n`);
  console.log('1. Open this URL in your browser:\n');
  console.log(authUrl, '\n');
  console.log('2. Sign in and grant Calendar permission to Kairos.');
  console.log('   (If you see "Google hasn\'t verified this app", click Advanced -> Go to Kairos.)');
  console.log('3. Your browser will redirect to http://localhost:3000/oauth2callback?code=...');
  console.log('   The page will fail to load — that is expected.');
  console.log('4. Copy the FULL URL from the browser address bar (or just the code= value).\n');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  rl.question('Paste the redirected URL (or Authorization Code) here: ', async (input) => {
    try {
      await exchangeAndVerify(input);
    } catch (error: any) {
      console.error('\n❌ Error retrieving/verifying token:', error?.message || String(error));
      process.exitCode = 1;
    } finally {
      rl.close();
    }
  });
}

main().catch((err) => {
  console.error('❌ Fatal error:', err?.message || String(err));
  process.exit(1);
});
