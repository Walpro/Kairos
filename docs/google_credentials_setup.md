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
   - Since this app will not be verified by Google, it will remain in "Testing" mode.
   > [!WARNING]
   > If you do not add your email here, you will get an **Error 403: access_denied** stating "The app is currently being tested, and can only be accessed by developer-approved testers" when you try to log in.
   - Click **+ Add Users**.
   - Type in **your exact Google email address** and click **Add**.
   - Click **Save and Continue**.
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
   docker compose exec -it kairos-agent npx ts-node src/getGoogleToken.ts
   ```
5. The terminal will output a Google login URL. Click or copy-paste that URL into your web browser.
6. Log in with the Google Account you added to the "Test users" list.
   - You may see a warning screen saying "Google hasn’t verified this app". Click **Advanced**, then click **Go to Kairos (unsafe)**.
   - Click **Allow** to grant Kairos read/write Calendar access.
   > [!TIP]
   > **Why full read/write scope?** By default, security best practice (Least Privilege) dictates only using the `calendar.readonly` scope. However, since we want Kairos to act as a true autonomous assistant and *create/schedule* events for us, we provide it with the full read/write scope (`auth/calendar`).
7. Google will redirect you to a localhost URL that will likely fail to load (e.g. `http://127.0.0.1:3000/oauth2callback?code=...`).
8. Copy the entire URL from your browser's address bar, paste it back into your terminal prompt, and press **Enter**.

## Step 6: Finalize .env Configuration

If successful, the terminal will print your **Refresh Token**. 

1. Copy the Refresh Token.
2. Paste it into your `.env` file:
   ```env
   GOOGLE_REFRESH_TOKEN=your_refresh_token_here
   ```

You are done! The Kairos agent can now autonomously read and write to your Google Calendar. You can test the agent and verify calendar configuration by running:
```bash
docker compose exec kairos-agent npm test
```
