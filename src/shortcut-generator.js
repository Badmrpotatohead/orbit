// ============================================================
// Orbit — iOS Shortcut Generator
// ============================================================
// Helpers for generating QR codes and Apple Shortcuts (.shortcut)
// plist files for the Mobile Setup page.
//
// Exports:
//   generateQRCode(url)                          — QR code data URL
//   generateShortcutFile(captureUrl, token)       — .shortcut plist Buffer

import QRCode from 'qrcode';

// ---------------------------------------------------------------------------
// QR code
// ---------------------------------------------------------------------------

/**
 * Generate a QR code data URL for the given URL.
 * @param {string} url
 * @returns {Promise<string>}  data:image/png;base64,... data URL
 */
export async function generateQRCode(url) {
  return QRCode.toDataURL(url, { width: 256, margin: 2, color: { dark: '#1b1c19', light: '#fbf9f4' } });
}

// ---------------------------------------------------------------------------
// Apple Shortcuts (.shortcut) plist generator
// ---------------------------------------------------------------------------

/**
 * Generate an Apple Shortcuts XML plist file that opens the Orbit capture page
 * in Safari. The file can be imported into the iOS Shortcuts app via AirDrop,
 * Files app, or a share link.
 *
 * When the shortcut is run, it opens `captureUrl` in the default browser,
 * where the user can pick a photo and upload it to Orbit.
 *
 * @param {string} captureUrl  — full URL of the /capture page (e.g. http://192.168.1.10:4853/capture)
 * @param {string} [token]     — optional upload token (used for display in instructions; not embedded in this shortcut)
 * @returns {Buffer}  UTF-8 encoded XML plist
 */
export function generateShortcutFile(captureUrl, token) {
  // Escape XML entities in the URL
  const safeUrl = captureUrl
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>WFWorkflowActions</key>
	<array>
		<dict>
			<key>WFWorkflowActionIdentifier</key>
			<string>is.workflow.actions.openurl</string>
			<key>WFWorkflowActionParameters</key>
			<dict>
				<key>WFInput</key>
				<dict>
					<key>Value</key>
					<dict>
						<key>string</key>
						<string>${safeUrl}</string>
					</dict>
					<key>WFSerializationType</key>
					<string>WFTextTokenString</string>
				</dict>
			</dict>
		</dict>
	</array>
	<key>WFWorkflowClientVersion</key>
	<string>1140.0.4</string>
	<key>WFWorkflowHasShortcutInputVariables</key>
	<false/>
	<key>WFWorkflowIcon</key>
	<dict>
		<key>WFWorkflowIconGlyphNumber</key>
		<integer>59624</integer>
		<key>WFWorkflowIconStartColor</key>
		<integer>4282601983</integer>
	</dict>
	<key>WFWorkflowImportQuestions</key>
	<array/>
	<key>WFWorkflowInputContentItemClasses</key>
	<array/>
	<key>WFWorkflowMinimumClientVersion</key>
	<integer>900</integer>
	<key>WFWorkflowMinimumClientVersionString</key>
	<string>900</string>
	<key>WFWorkflowName</key>
	<string>Open Orbit Capture</string>
	<key>WFWorkflowTypes</key>
	<array/>
</dict>
</plist>`;

  return Buffer.from(xml, 'utf8');
}
