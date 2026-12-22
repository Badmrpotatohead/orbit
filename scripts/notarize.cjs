'use strict';

const { notarize } = require('@electron/notarize');

/**
 * electron-builder afterSign hook — notarizes the Mac .app when Apple credentials
 * are present in the environment, skips gracefully when they are not.
 *
 * Credential sets (one complete set required):
 *   App Store Connect API key (preferred):
 *     APPLE_API_KEY       — path to the .p8 private key file
 *     APPLE_API_KEY_ID    — key ID (e.g. "ABC1234567")
 *     APPLE_API_ISSUER    — issuer UUID
 *
 *   Apple ID (legacy):
 *     APPLE_ID                    — developer Apple ID email
 *     APPLE_APP_SPECIFIC_PASSWORD — app-specific password
 *     APPLE_TEAM_ID               — team ID (e.g. "ABCDE12345")
 *
 * Signing is handled separately by electron-builder: it signs when a Developer ID
 * certificate is available via keychain or CSC_LINK + CSC_KEY_PASSWORD env vars.
 */
exports.default = async function notarizeApp(context) {
    if (context.electronPlatformName !== 'darwin') {
        return;
    }

    const {
        APPLE_API_KEY,
        APPLE_API_KEY_ID,
        APPLE_API_ISSUER,
        APPLE_ID,
        APPLE_APP_SPECIFIC_PASSWORD,
        APPLE_TEAM_ID,
    } = process.env;

    const hasApiKey = APPLE_API_KEY && APPLE_API_KEY_ID && APPLE_API_ISSUER;
    const hasAppleId = APPLE_ID && APPLE_APP_SPECIFIC_PASSWORD && APPLE_TEAM_ID;

    if (!hasApiKey && !hasAppleId) {
        console.warn(
            '[notarize] Skipping notarization — no Apple credentials in env.\n' +
            '  To notarize, set one of:\n' +
            '    API key:  APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER\n' +
            '    Apple ID: APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID'
        );
        return;
    }

    const appPath = `${context.appOutDir}/${context.packager.appInfo.productFilename}.app`;
    console.log(`[notarize] Notarizing ${appPath} …`);

    try {
        if (hasApiKey) {
            await notarize({
                tool: 'notarytool',
                appPath,
                appleApiKey: APPLE_API_KEY,
                appleApiKeyId: APPLE_API_KEY_ID,
                appleApiIssuer: APPLE_API_ISSUER,
            });
        } else {
            await notarize({
                tool: 'notarytool',
                appPath,
                appleId: APPLE_ID,
                appleIdPassword: APPLE_APP_SPECIFIC_PASSWORD,
                teamId: APPLE_TEAM_ID,
            });
        }
        console.log('[notarize] Notarization complete.');
    } catch (err) {
        // Creds were present but notarization failed — fail loudly.
        console.error('[notarize] Notarization FAILED:', err.message || err);
        throw err;
    }
};
