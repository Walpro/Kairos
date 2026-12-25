# Setting up Google Calendar API Credentials for Kairos

This guide will walk you through the process of obtaining the `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REFRESH_TOKEN` required for the Kairos agent to access your Google Calendar.

> [!IMPORTANT]
> This process is completely free. Google Cloud may ask you to set up a billing account for verification purposes, but accessing the Calendar API for personal use falls well within the free tier.

## Step 1: Create a Google Cloud Project

1. Go to the [Google Cloud Console](https://console.cloud.google.com/).
2. Log in with the Google account whose calendar you want Kairos to manage.
3. In the top navigation bar, click the project dropdown (it might say "Select a Project").
4. Click **New Project** in the top right of the modal.
5. Name your project something identifiable, like `Kairos-Agent`, and click **Create**.

## Step 2: Enable the Google Calendar API

1. In the left-hand sidebar, navigate to **APIs & Services** > **Library**.
2. In the search bar, type `Google Calendar API`.
3. Click on the **Google Calendar API** result.
4. Click the blue **Enable** button.

## Step 3: Configure the OAuth Consent Screen

Google requires you to define how your app will appear to users logging in. Since you are the only user, we will configure this for internal/testing use.

1. Navigate to **APIs & Services** > **OAuth consent screen** in the left sidebar.
2. Select **External** as the User Type and click **Create**.
3. **App information**:
   - **App name**: `Kairos`
   - **User support email**: Select your own email from the dropdown.
4. **App domain**: Leave all fields (Homepage, Privacy Policy, Terms of Service) completely blank.
5. **Developer contact information**: Enter your own email address.
6. Click **Save and Continue**.
7. **Scopes**: Scroll to the bottom and click **Save and Continue**. (The agent will request the required scopes manually).
8. **Test users** (CRITICAL):
   - Since this app will not be verified by Google, you can either keep it in **Testing** mode or **Publish** it.
   > [!WARNING]
   > **Avoiding weekly `invalid_grant` expirations:** Google automatically expires refresh tokens after **7 days** for apps left in **Testing** status. To keep your personal token valid long-term, open **OAuth consent screen** (or **Audience**) and click **Publish App** ("In production"). You do **not** need Google app verification for personal use—just click *Advanced → Go to Kairos (unsafe)* once during sign-in.
   - If you keep the app in **Testing** mode, add **your exact Google email address** under **+ Add Users** or you will hit `Error 403: access_denied`.
9. Review the summary and click **Back to Dashboard**.

## Step 4: Create the OAuth Client ID

Now we generate the actual keys.

1. Navigate to **APIs & Services** > **Credentials**.
2. Click **+ Create Credentials** at the top, and select **OAuth client ID**.
3. Under **Application type**, select **Desktop app**.
   > [!NOTE]
   > We choose "Desktop app" instead of "Web app" because Kairos runs as a local backend service without a public website to receive redirect callbacks.
4. Name it `Kairos Auth CLI` (or similar) and click **Create**.
5. A modal will pop up displaying your **Client ID** and **Client Secret**.

## Step 5: Generate the Refresh Token (Using Docker)

The Client ID and Secret identify the application, but we need a **Refresh Token** to prove that *you* have granted the application access to your data. 

To avoid installing Node.js on your host machine or dealing with Google OAuth Playground mismatch errors, we use a helper script that runs directly inside the Kairos Docker container.

1. Copy the **Client ID** and **Client Secret** from Google Cloud.
2. Open your `.env` file in the `kairos` project root and paste them:
   ```env
   GOOGLE_CLIENT_ID=your_client_id_here
   GOOGLE_CLIENT_SECRET=your_client_secret_here
   ```
3. Open a terminal and navigate to your `kairos` directory.
4. Run the helper script inside your running Docker container:
   ```bash
   docker compose exec -it kairos-agent npm run auth:google
   ```
   *(Tip: pass `-- --print-url` to just print the URL, or `-- --code "<redirected-url>"` to exchange non-interactively.)*
5. The terminal will output a Google login URL using the loopback redirect URI `http://localhost:3000/oauth2callback` (Google blocked the legacy `urn:ietf:wg:oauth:2.0:oob` flow). Open that URL in your browser.
6. Log in with your Google Account.
   - If you see "Google hasn't verified this app", click **Advanced**, then click **Go to Kairos (unsafe)**.
   - Click **Allow** to grant Kairos read/write Calendar access.
   > [!TIP]
   > **Why full read/write scope?** By default, security best practice (Least Privilege) dictates only using the `calendar.readonly` scope. However, since we want Kairos to act as a true autonomous assistant and *create/schedule* events for us, we provide it with the full read/write scope (`auth/calendar`).
7. Google will redirect you to a localhost URL that will fail to load (e.g. `http://localhost:3000/oauth2callback?code=...&scope=...`).
8. Copy the **entire URL** from your browser's address bar (or just the `code=` value), paste it back into your terminal prompt, and press **Enter**. The script extracts the code automatically and verifies access against your primary calendar.

## Step 6: Finalize .env Configuration & Reload Container

If successful, the terminal will print your `GOOGLE_REFRESH_TOKEN=...` line.

1. Update `GOOGLE_REFRESH_TOKEN` in your `.env` file.
2. **Recreate** the container so Docker reloads `.env` *(note: `docker compose restart` does **not** reload `.env` changes!)*:
   ```bash
   docker compose up -d kairos-agent
   ```
3. You can verify the agent and test suite by running:
   ```bash
   docker compose exec kairos-agent npm test
   ```
